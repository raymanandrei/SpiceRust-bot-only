// SIMUN orchestrator: lifecycle LOBBY -> AUCTION -> PLAYING -> FINISHED, event routing,
// per-tick decision pipeline, reconnect/reset handling. One instance per team key.
import { Api } from './net/http.mjs';
import { SseClient } from './net/sse.mjs';
import { World } from './state/world.mjs';
import { gameParams, reservationPrice, minSupplierPrice, estimateT } from './model/econ.mjs';
import { Inference } from './model/infer.mjs';
import { Bidder } from './auction/bidder.mjs';
import { Supply } from './play/supply.mjs';
import { Pricing } from './play/pricing.mjs';
import { Shadow } from './verify/shadow.mjs';
import { Invariants } from './verify/invariants.mjs';
import { selfTest } from './verify/selftest.mjs';
import { validateConfig, ROOT } from './config.mjs';
import { spawn } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { join } from 'node:path';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export class Bot {
  constructor(cfg, log) {
    this.cfg = cfg; this.log = log;
    this.params = gameParams(cfg);
    this.api = new Api({ url: cfg.server.url, apiKey: cfg.server.apiKey, timeoutMs: cfg.server.requestTimeoutMs, log });
    this.api.onCode = (code, status, body) => this.onServerCode(code, status, body);
    this.world = new World();
    this.newGameModules();
    this.stopped = false; this.busy = false; this.rerun = null; this.pendingTick = null;
    this.finished = false; this.gamesPlayed = 0; this.result = null;
    this.learned = { margin: null, theta: null }; // survives a reset
  }

  newGameModules() {
    this.infer = new Inference(this); this.bidder = new Bidder(this); this.supply = new Supply(this);
    this.pricing = new Pricing(this); this.shadow = new Shadow(this); this.inv = new Invariants(this);
    if (this.learned?.margin != null) this.bidder.margin = this.learned.margin;
  }

  get R() { return this._R ?? reservationPrice(this.world.suppliers.values(), this.params.k); }
  get cMin() { return minSupplierPrice(this.world.suppliers.values()); }
  get cEff() { return this.cMin * 1.06; }

  // ---------------- startup ----------------
  async start() {
    const errs = validateConfig(this.cfg);
    if (errs.length) throw new Error('V0 config: ' + errs.join('; '));
    const fails = selfTest();
    if (fails.length) throw new Error('V0 self-test failed: ' + fails.join('; '));
    this.log.info('v0.ok', { msg: 'config valid, econ self-test passed', T: this.params.T, dpc: this.params.dpc, k: this.params.k });
    // identify (marks the team active in LOBBY)
    for (let i = 0; ; i++) {
      const me = await this.api.get('/teams/me');
      if (me.ok) { this.world.me = me.body.teamName; this.world.balance = me.body.balance; break; }
      if (me.status === 401) throw new Error('V0: API key rejected (401)');
      if (i > 20) throw new Error('V0: /teams/me unreachable');
      await sleep(1000);
    }
    this.log.info('identified', { team: this.world.me });
    // optional display name on the projected leaderboard (LOBBY only; 409 in other phases is harmless)
    if (this.cfg.server.displayName) {
      const r = await this.api.put('/teams/me', { displayName: this.cfg.server.displayName }, { expected: [400, 409] });
      this.log.info('display.name', { name: this.cfg.server.displayName, status: r.status, code: r.code });
    }
    this.bidder.rtt = await this.api.measureRtt(10);
    this.log.info('rtt', this.bidder.rtt);
    await this.refreshState({ full: true });
    this.sse = new SseClient({ url: this.cfg.server.url, apiKey: this.cfg.server.apiKey, log: this.log, watchdogMs: this.cfg.verify.streamWatchdogMs,
      onEvent: (e, d, at) => this.onEvent(e, d, at),
      onOpen: () => { this.refreshState({ full: false, leaderboard: true }).catch(() => {}); },
      onDrop: () => this.log.warn('sse.drop', {}) });
    this.sse.start();
    this.phaseTimer = setInterval(() => this.phaseWatch().catch(e => this.log.error('phase.watch', { err: String(e) })), 1000);
  }

  stop() { this.stopped = true; clearTimeout(this._staleTimer); this.sse?.stop(); clearInterval(this.phaseTimer); clearInterval(this.playPoll); for (const t of this.bidder.timers.values()) clearTimeout(t); }

  async refreshState({ full = false, leaderboard = true, gameState = true } = {}) {
    const w = this.world;
    if (gameState || full) {
      const gs = await this.api.get('/game/state');
      if (gs.ok) {
        const prevKey = w.mapKey;
        w.applyGameState(gs.body);
        this.notePhase(gs.body.phase, 'state');
        if (full || prevKey !== w.mapKey || [...w.stores.values()].some(s => s.shelfCapacity == null)) {
          await Promise.all([...w.stores.keys()].map(async id => { const d = await this.api.get(`/stores/${id}`); if (d.ok) w.applyStoreDetail(d.body); }));
        }
      }
    }
    if (full || !w.suppliers.size) { const s = await this.api.get('/suppliers'); if (s.ok) w.applySuppliers(s.body); }
    if (leaderboard) { const lb = await this.api.get('/leaderboard'); if (lb.ok) w.applyLeaderboard(lb.body); }
  }

  // ---------------- events ----------------
  onEvent(event, data, at) {
    const w = this.world;
    switch (event) {
      case 'tick': {
        const prevTick = w.tick;
        if (data.tick < prevTick && data.phase === 'PLAYING') { this.log.alert('reset.detected', { prevTick, tick: data.tick }); this.onReset(); }
        w.applyTick(data);
        this.notePhase(data.phase, 'tick');
        if (data.phase === 'PLAYING' && data.tick > 0 && this.playingReady) { this.pendingTick = data.tick; clearTimeout(this.tickFallback); this.tickFallback = setTimeout(() => this.kickTick(), 250); }
        break;
      }
      case 'zone-stats': w.applyZoneStats(data); break;
      case 'market': w.applyMarket(data); break;
      case 'contracts': w.applyContracts(data); if (this.pendingTick != null) { clearTimeout(this.tickFallback); this.kickTick(); } break;
      case 'auction': if (data.status === 'OPEN') this.notePhase('AUCTION', 'auction'); this.bidder.onAuction(data, at); this.inv.checkAuction(); break;
      case 'heartbeat': break;
      default: this.log.debug('sse.unknown', { event });
    }
  }

  async phaseWatch() {
    if (this.stopped) return;
    const gs = await this.api.get('/game/state');
    if (!gs.ok) return;
    const w = this.world;
    w.applyGameState(gs.body);
    this.notePhase(gs.body.phase, 'watch');
    if (gs.body.phase === 'AUCTION' && [...w.stores.values()].some(s => s.shelfCapacity == null)) await this.refreshState({ full: true });
  }

  /** Single owner of phase transitions (LOBBY -> AUCTION -> PLAYING -> FINISHED, and new game after FINISHED). */
  notePhase(ph, source) {
    const w = this.world;
    if (!ph || ph === w.phase) return;
    const from = w.phase;
    if ((ph === 'LOBBY' || ph === 'AUCTION') && (this.finished || from === 'PLAYING')) { this.log.alert('new.game', { phase: ph, source }); this.onReset(); }
    w.phase = ph;
    this.log.info('phase', { from, to: ph, tick: w.tick, source });
    if (ph === 'PLAYING') this.onPlayingStart().catch(e => this.log.error('playing.start', { err: String(e?.stack ?? e) }));
    if (ph === 'FINISHED' && !this.finished) {
      if (from === 'UNKNOWN') {
        // (re)started into a game that is already over: we did not play it in this process, so no `finished`
        // result and no auto report (they would show up as an empty extra round). Only the final standings.
        this.finished = true;
        this.log.info('finished.seen', { tick: w.tick });
        this.refreshState({ leaderboard: true, gameState: false }).then(() => this.log.info('leaderboard.final', { teams: this.lbSnapshot() })).catch(() => {});
      } else this.onFinished();
    }
  }

  watchForPlaying() {
    if (this.playPoll || this.world.phase === 'PLAYING') return;
    const started = Date.now();
    this.playPoll = setInterval(async () => {
      if (this.pollBusy) return; this.pollBusy = true;
      try {
        const gs = await this.api.get('/game/state', { timeoutMs: 1000 });
        if (gs.ok && gs.body.phase === 'PLAYING') { clearInterval(this.playPoll); this.playPoll = null; this.world.applyGameState(gs.body); this.notePhase('PLAYING', 'poll'); }
        if (Date.now() - started > 15000) { clearInterval(this.playPoll); this.playPoll = null; }
      } finally { this.pollBusy = false; }
    }, this.cfg.auction.playingPollMs);
  }

  onReset() {
    clearInterval(this.playPoll); this.playPoll = null;
    for (const t of this.bidder.timers.values()) clearTimeout(t);
    this.learned.margin = this.bidder.margin;
    this.log.rotate?.(`-game${this.gamesPlayed + 1}`);
    const me = this.world.me; this.world.reset(); this.world.me = me;
    this.log.info('identified', { team: me, carried: true }); // each round's log names the team (watch, report, pitch)
    this.finished = false; this.playingStarted = false; this.playingReady = false; this.pendingTick = null; this._R = undefined;
    this.newGameModules();
    this.refreshState({ full: true }).catch(() => {});
  }

  async onPlayingStart() {
    if (this.playingStarted) return; this.playingStarted = true;
    this.log.info('playing.start', { tick: this.world.tick, stores: this.world.myStoreIds() });
    await this.refreshState({ full: false, leaderboard: true });
    const my = this.world.myStoreIds();
    if (!my.length) { this.log.alert('dnq', { msg: 'PLAYING with no store - DNQ this round' }); this.playingReady = true; return; }
    await this.supply.probeDurationCap(my[0]);
    this.playingReady = true;
    this.pendingTick = this.world.tick; // tick 0 decision: contracts now so deliveries start at tick 2
    this.kickTick();
  }

  onDurationCap(n) {
    const p = this.params; const frac = p.durFrac;
    const consistent = Math.max(1, Math.min(p.T, Math.floor(p.T * frac))) === n;
    if (!consistent) {
      if (this.cfg.game.playingTicksConfirmed) {
        // organizers confirmed T: the duration fraction must differ -> keep T, learn the fraction
        p.durFrac = n / p.T;
        this.log.alert('durFrac.inconsistent', { T: p.T, durationCap: n, durFrac: p.durFrac, msg: 'T confirmed by organizers; contract-duration fraction differs from config' });
      } else {
        const tEst = estimateT(n, frac) ?? Math.floor((n + 1) / frac - 1e-9);
        this.log.alert('T.inconsistent', { configT: p.T, durationCap: n, estimatedT: tEst, msg: 'contract cap disagrees with configured playingTicks; using estimate. Ask organizers and set game.playingTicksConfirmed' });
        p.T = tEst;
      }
    } else this.log.info('T.confirmed', { T: p.T, durationCap: n });
  }

  applyCalibration(cal) {
    this.log.alert('calibration.apply', { from: { dpc: this.params.dpc, R: this.R }, to: cal });
    this.params.dpc = cal.dpc; if (cal.distinct >= 2) this._R = cal.R;
    this.pricing.plans.clear();
  }

  kickTick() {
    if (this.pendingTick == null) return;
    const t = this.pendingTick; this.pendingTick = null;
    if (this.busy) { this.rerun = t; return; }
    this.busy = true;
    this.runTick(t).catch(e => this.log.error('tick.error', { tick: t, err: String(e?.stack ?? e) }))
      .finally(() => { this.busy = false; if (this.rerun != null) { this.pendingTick = this.rerun; this.rerun = null; this.kickTick(); } });
  }

  // ---------------- per-tick pipeline ----------------
  async runTick(t) {
    const w = this.world;
    if (w.phase !== 'PLAYING' || this.finished) return;
    const t0 = performance.now();
    if (t > this.params.T) { const nT = t + (this.supply.dCap ?? 5); this.log.alert('T.exceeded', { tick: t, oldT: this.params.T, newT: nT }); this.params.T = nT; }
    const v1 = this.shadow.observe(t);                       // V1 (compare prediction made at t-1)
    if (t % 10 === 5) {                                      // P1.7 proactive calibration of dpc (map may differ)
      const cal = this.infer.calibrate();
      if (cal && cal.n >= 10 && cal.dpc > 0.3 && cal.dpc < 5 && Math.abs(cal.dpc - this.params.dpc) / this.params.dpc > 0.04) this.applyCalibration(cal);
    }
    const supP = this.api.get('/suppliers');                 // spare capacity, fetched in parallel
    const plan = await this.pricing.decide(t);               // prices for t+1 (+ planning prices)
    const sup = await supP; if (sup.ok) w.applySuppliers(sup.body);
    await this.supply.act(t, plan);                          // contracts for t+2..
    await this.inv.checkPlaying(t);                          // V2
    // V1 prediction only if no newer tick arrived meanwhile (otherwise the state is already t+1)
    if (w.tick === t) this.shadow.predict(t + 1); else { this.shadow.pred = null; this.staleTicks = (this.staleTicks ?? 0) + 1; }
    const my = w.myStoreIds();
    this.log.info('tick', { t, ms: Math.round(performance.now() - t0), cash: w.balance, score: w.score, rank: this.rank(),
      stores: my.map(sid => ({ sid, stock: w.market.get(sid)?.stock ?? 0, rating: +(w.stores.get(sid)?.rating ?? 0).toFixed(3), price: w.prices.get(sid), bias: +(this.supply.bias.get(sid) ?? 1).toFixed(2) })),
      v1: v1 ? { emaRev: v1.emaRev, units: v1.unitsErr } : null, safe: this.shadow.safeMode });
    // every team's score, for post-game analysis and the pitch (no extra request: uses the cached leaderboard)
    if (t % (this.cfg.log.leaderboardEveryTicks ?? 10) === 0) this.log.info('leaderboard', { t, teams: this.lbSnapshot() });
  }

  lbSnapshot() {
    return [...this.world.leaderboard.values()].sort((a, b) => b.score - a.score)
      .map(e => ({ team: e.teamName, score: Math.round(e.score ?? 0), cash: Math.round(e.balance ?? 0), cls: e.classificationStatus ?? null }));
  }

  // GAME_RESET / WRONG_PHASE: our view of the phase is stale -> re-read state (debounced).
  // NOT_PARTICIPANT / TEAM_CLASSIFIED (403): nothing the bot can fix -> one loud alert per game for the operator.
  onServerCode(code, status, body) {
    if (code === 'GAME_RESET' || code === 'WRONG_PHASE') {
      if (this._staleTimer) return;
      this.log.warn('state.stale', { code });
      this._staleTimer = setTimeout(() => { this._staleTimer = null; this.refreshState({ full: true }).catch(() => {}); }, 200);
    } else if (status === 403 && (code === 'NOT_PARTICIPANT' || code === 'TEAM_CLASSIFIED')) {
      const key = code + ':' + (this.gamesPlayed ?? 0);
      if (this._forbidden === key) return; this._forbidden = key;
      this.log.alert('team.forbidden', { code, msg: (body && body.error) || '', action: 'team is not on this game roster or is classified (DNQ/DNS/DSQ) - tell the organizers NOW' });
    }
  }

  rank() {
    const lb = [...this.world.leaderboard.values()].sort((a, b) => b.score - a.score);
    return lb.findIndex(e => e.teamName === this.world.me) + 1;
  }

  onFinished() {
    this.finished = true; this.gamesPlayed++;
    const lb = [...this.world.leaderboard.values()].sort((a, b) => b.score - a.score);
    this.result = { rank: this.rank(), of: lb.length, score: this.world.score, myStores: this.world.myStoreIds().length,
      bidder: this.bidder.stats, supply: { submitted: this.supply.submitted, cancelled: this.supply.cancelled, overflowEvents: this.supply.overflowEvents },
      invariants: this.inv.violations, staleTicks: this.staleTicks ?? 0, v1: { ...this.shadow.ema, checked: this.shadow.checked, safeMode: this.shadow.safeMode }, api: this.api.stats };
    this.log.info('finished', this.result);
    // final standings of every team, re-read from the server (best effort, logging only)
    const logPath = this.log.path;
    this.refreshState({ leaderboard: true, gameState: false })
      .then(() => this.log.info('leaderboard.final', { teams: this.lbSnapshot() }))
      .catch(() => this.log.info('leaderboard.final', { teams: this.lbSnapshot(), stale: true }))
      .then(() => this.autoReport(logPath));
  }

  // V4 report + round-notes template written automatically next to the round's log (separate process: a report
  // problem can never affect the bot). Output: <log>.report.txt, <log>.report.json, <log>.notes.md (competition dir only).
  async autoReport(logPath) {
    if (this.cfg.log.autoReport === false || !logPath) return;
    try {
      await this.log.flush();
      const base = logPath.replace(/\.jsonl$/, '');
      const args = [join(ROOT, 'tools', 'report.mjs'), logPath];
      if (this.cfg.log.dir === 'runs') args.push('--notes');
      const out = openSync(base + '.report.txt', 'w');
      // detached: on Windows a non-detached child lives in the parent's kill-on-close job, so a parent that exits
      // right after the round (tournament, supervisor restart) would kill the report half-way (empty report.txt)
      const p = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', out, out], windowsHide: true, detached: true });
      p.on('close', (code) => { try { closeSync(out); } catch {} this.log.info('report.auto', { path: base + '.report.txt', code }); });
      p.on('error', (e) => { try { closeSync(out); } catch {} this.log.warn('report.auto.fail', { err: String(e) }); });
    } catch (e) { this.log.warn('report.auto.fail', { err: String(e) }); }
  }
}
