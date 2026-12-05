// AUCTION brain: G-bid on public cash, sealed last-moment snipe, free deadline probe,
// anti-DNQ must-win rule, clock offset by min-filter, PLAYING detection by polling.
import { storeValue, reserveFor } from './value.mjs';
import { reservationPrice, minSupplierPrice } from '../model/econ.mjs';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export class Bidder {
  constructor(bot) {
    this.bot = bot; this.cfg = bot.cfg.auction; this.log = bot.log; this.world = bot.world; this.api = bot.api;
    this.offsetSamples = []; this.theta = null;
    this.margin = this.cfg.initialMarginMs;
    this.rtt = { min: 80, med: 120 };
    this.timers = new Map(); this.planned = new Set();
    this.lastBidSentAt = 0;
    this.lateJumps = 0; this.observedRounds = 0;
    this.history = []; // closed round summaries
    this.activity = new Map(); // rival -> index of the last round in which it led
    this.stats = { gBids: 0, snipes: 0, snipeOnTime: 0, snipeLate: 0, probes: 0, probeOnTime: 0, probeLate: 0, wins: 0, paid: 0, mustWin: 0 };
  }

  get maxStores() { return this.world.settings?.maxStoresPerTeam ?? 2; }
  get roundMs() { return (this.world.settings?.roundDurationSeconds ?? 10) * 1000; }
  get parallelMode() { let open = 0; for (const r of this.world.rounds.values()) if (r.status === 'OPEN') open++; return open > 1; }

  ctx() {
    const w = this.world; const p = this.bot.params;
    const R = reservationPrice(w.suppliers.values(), p.k); const cMin = minSupplierPrice(w.suppliers.values());
    return { world: w, p, R, cMin, cEff: cMin * 1.06, Trem: p.T, maxStores: this.maxStores, haircut: this.cfg.valueHaircut };
  }

  // ---------- clock ----------
  sampleOffset(ev, recvLocal) {
    const openServer = ev.endsAtEpochMs - this.roundMs;
    const s = recvLocal - openServer;
    this.offsetSamples.push(s);
    if (this.offsetSamples.length > 40) this.offsetSamples.shift();
    this.theta = Math.min(...this.offsetSamples);
  }
  // local time at which a request must be sent to arrive at server time `serverMs`
  localSendTime(serverMs) { return serverMs + (this.theta ?? 0) - this.rtt.min - this.margin; }

  // ---------- events ----------
  onAuction(ev, recvLocal) {
    const w = this.world;
    let r = w.rounds.get(ev.roundId);
    const isNew = !r;
    if (!r) { r = { roundId: ev.roundId, firstSeen: recvLocal, storeId: null, changes: [] }; w.rounds.set(ev.roundId, r); }
    const prevHigh = r.high ?? 0;
    Object.assign(r, { status: ev.status, high: ev.currentHighBid, leader: ev.currentLeader, endsAt: ev.endsAtEpochMs, storeName: ev.storeName, zoneNames: ev.zoneNames, shelf: ev.shelfCapacity, winOutcome: ev.winOutcome });
    if (!r.storeId) r.storeId = w.resolveStoreId(ev.storeName, ev.zoneNames);
    if (ev.currentHighBid !== prevHigh) r.changes.push({ at: recvLocal, high: ev.currentHighBid, leader: ev.currentLeader });
    if (ev.currentLeader && ev.currentLeader !== w.me) this.activity.set(ev.currentLeader, this.history.length);
    if (ev.status === 'OPEN') {
      if (isNew) {
        this.sampleOffset(ev, recvLocal);
        this.log.info('auction.open', { roundId: ev.roundId, store: ev.storeName, endsIn: ev.endsAtEpochMs - (recvLocal - (this.theta ?? 0)), high: ev.currentHighBid });
      }
      if (!this.planned.has(ev.roundId)) { this.planned.add(ev.roundId); this.plan(r).catch(e => this.log.error('auction.plan', { err: String(e?.stack ?? e) })); }
    } else if (ev.status === 'CLOSED') {
      this.onClosed(r).catch(e => this.log.error('auction.closed', { err: String(e?.stack ?? e) }));
    }
  }

  async onClosed(r) {
    for (const k of [...this.timers.keys()]) if (k.startsWith(r.roundId + ':')) { clearTimeout(this.timers.get(k)); this.timers.delete(k); }
    if (r.storeId) this.world.auctioned.add(r.storeId);
    // late-jump statistic: was the final high set in the last 1.2 s?
    const last = r.changes[r.changes.length - 1];
    this.observedRounds++;
    if (last && r.endsAt && (r.endsAt - (last.at - (this.theta ?? 0))) < 1200) this.lateJumps++;
    await this.bot.refreshState({ leaderboard: true });
    const st = r.storeId ? this.world.stores.get(r.storeId) : null;
    const winner = st?.owner ?? null;
    const won = winner === this.world.me;
    this.world.closed.push({ roundId: r.roundId, storeId: r.storeId, winner, high: r.high, outcome: r.winOutcome });
    this.history.push({ roundId: r.roundId, high: r.high, winner, outcome: r.winOutcome });
    this.log.info('auction.closed', { roundId: r.roundId, store: r.storeName, winner, high: r.high, outcome: r.winOutcome, won });
    if (won) {
      this.stats.wins++; this.stats.paid += r.winOutcome === 'HIGH_BIDDER' ? r.high : 0;
      await this.bot.pricing.setHoldPrice(r.storeId, 'won-store');
    }
    const total = this.world.stores.size;
    const closedCount = new Set([...this.world.closed.map(c => c.storeId), ...[...this.world.stores.values()].filter(s => s.owner).map(s => s.id)]).size;
    if (closedCount >= total || ![...this.world.stores.values()].some(s => !s.owner && !this.world.auctioned.has(s.id))) this.bot.watchForPlaying();
  }

  // ---------- decision ----------
  async plan(r) {
    const w = this.world;
    if (!r.storeId) { await this.bot.refreshState({}); r.storeId = w.resolveStoreId(r.storeName, r.zoneNames); }
    if (!r.storeId) { this.log.warn('auction.unresolved', { store: r.storeName }); return; }
    // let a ZONE_PARALLEL batch's OPEN events all arrive before deciding (they are broadcast one by one)
    await sleep(this.cfg.decisionDelayMs ?? 120);
    await this.bot.refreshState({ leaderboard: true, gameState: false });
    const d = this.decide(r);
    this.log.info('auction.decision', { roundId: r.roundId, store: r.storeName, ...d });
    if (!this.cfg.enabled && !d.mustWin) return;
    if (d.mode === 'skip') return;
    if (d.mode === 'g') { await this.sendBid(r, d.amount, 'G'); return; }
    if (d.mode === 'probe') { this.schedule(r, 'probe', () => this.fireProbe(r)); return; }
    if (d.mode === 'mustwin') {
      const early = r.endsAt - this.cfg.mustWinEarlyBidSec * 1000;
      this.scheduleAt(r, 'early', this.localSendTime(early), () => this.fireSnipe(r, d, 'MUSTWIN-EARLY'));
    }
    // reserve a send slot: two bids of one batch (same deadline) would collide on the 500 ms bid cooldown
    const at = this.reserveSlot(this.localSendTime(r.endsAt));
    this.scheduleAt(r, 'snipe', at, () => this.fireSnipe(r, d, d.mode === 'mustwin' ? 'MUSTWIN' : 'SNIPE'));
  }

  // Planned local send times are kept >= cooldown + slack apart; a colliding bid moves EARLIER (never past the deadline).
  reserveSlot(t) {
    const gap = (this.world.settings?.bidCooldownMs ?? 500) + (this.cfg.slotSlackMs ?? 40);
    const now = Date.now();
    this.slots = (this.slots ?? []).filter(s => s > now - gap);
    let adj = t, moved = true;
    while (moved) { moved = false; for (const s of this.slots) if (Math.abs(s - adj) < gap) { adj = s - gap; moved = true; } }
    this.slots.push(adj);
    if (adj !== t) this.log.info('auction.slot.shift', { byMs: Math.round(t - adj) });
    return adj;
  }

  decide(r) {
    const w = this.world; const c = this.ctx(); const A = this.cfg;
    const mine = w.myStoreIds();
    const maxStores = this.maxStores;
    if (mine.length >= maxStores) return { mode: 'skip', why: 'store-cap' };
    const cash = w.balance;
    const remaining = [...w.stores.values()].filter(s => !s.owner && !w.auctioned.has(s.id));
    const roundsLeft = Math.max(1, remaining.length);
    const total = w.stores.size;
    const values = remaining.map(s => ({ id: s.id, v: storeValue(c, s.id) })).sort((a, b) => b.v - a.v);
    const V = values.find(x => x.id === r.storeId)?.v ?? storeValue(c, r.storeId);
    const rank = values.findIndex(x => x.id === r.storeId) + 1 || values.length;
    const needed = maxStores - mine.length;
    const reserve = reserveFor(c, [...mine, r.storeId], A);
    const minReserve = Math.round(reserve * 0.5);
    // eligible rivals (can still win a store) and the dangerous ones (could outbid our max)
    const owned = w.ownedCountByTeam();
    const elig = w.rivals().filter(e => !e.classificationStatus && (owned.get(e.teamName) ?? 0) < maxStores && e.balance >= (w.settings?.minBid ?? 1));
    const maxRivalCash = elig.reduce((m, e) => Math.max(m, e.balance), 0);
    // soft-G: ignore rivals that have been passive (never led) during the last activityWindow rounds
    const seen = this.history.length;
    const active = elig.filter(e => seen < A.activityWindow || (this.activity.get(e.teamName) ?? -1e9) >= seen - A.activityWindow);
    const maxActiveCash = active.reduce((m, e) => Math.max(m, e.balance), 0);
    const mustWinCap = cash - minReserve;
    // Pigeonhole anti-DNQ (only meaningful in the second half): rivals that can outbid our must-win cap
    // and still need stores could take every remaining round.
    const dangerousSlots = elig.filter(e => e.balance >= mustWinCap).reduce((a, e) => a + (maxStores - (owned.get(e.teamName) ?? 0)), 0);
    const zeroStoreRivals = elig.filter(e => (owned.get(e.teamName) ?? 0) === 0).length;
    const secondHalf = roundsLeft <= total / 2;
    const mustWin = mine.length === 0 && (roundsLeft <= Math.ceil(total * A.mustWinRoundsFraction)
      || (secondHalf && roundsLeft <= dangerousSlots + A.mustWinSlack) || (secondHalf && roundsLeft <= zeroStoreRivals + 2));
    let cap;
    if (mustWin) cap = mustWinCap;
    else if (mine.length === 0) cap = Math.min(V, (cash - reserve) * A.capFractionNoStore);
    else cap = Math.min(V, cash - reserve);
    cap = Math.floor(Math.min(cap, cash, w.settings?.maxBid ?? 1e6));
    const high = r.high ?? 0;
    const G = Math.max(high, maxRivalCash) + 1;
    const Gsoft = Math.max(high, maxActiveCash) + 1;
    const selectN = Math.max(needed, Math.ceil(remaining.length * A.selectTopFraction));
    // V_ref: the value of the store we can expect to get (needed-th best + a margin of the remaining)
    const refIdx = Math.min(values.length - 1, needed - 1 + Math.floor(remaining.length * A.refFraction));
    const Vref = Math.max(1, values[refIdx]?.v ?? V);
    const rel = V / Vref;
    const desirable = rank <= selectN && V > 0 && rel >= A.minRelValue;
    // value-scaled willingness: full cap only for stores at least as good as the reference
    const scaledCap = Math.floor(cap * Math.min(1, Math.max(A.minBidScale, rel) ** A.valueExponent));
    const base = { V: Math.round(V), rank, of: remaining.length, rel: +rel.toFixed(2), cap, scaledCap, cash, reserve, G, Gsoft, mustWin, high, needed };
    if (cap <= high || cap < (w.settings?.minBid ?? 1)) return { ...base, mode: mustWin ? 'skip' : (this.canProbe(r) ? 'probe' : 'skip'), why: 'cap<=high' };
    if (mustWin) {
      this.stats.mustWin++;
      if (A.useGBid && G <= cap) return { ...base, mode: 'g', amount: G };
      return { ...base, mode: 'mustwin', amount: cap - this.jitter() };
    }
    const firstRound = this.world.closed.length === 0 && this.history.length === 0;
    if (A.skipFirstRound && firstRound) return { ...base, mode: this.canProbe(r) ? 'probe' : 'skip', why: 'first-round' };
    if (!desirable) return { ...base, mode: this.canProbe(r) ? 'probe' : 'skip', why: 'not-desirable' };
    if (this.parallelMode) {
      // ZONE_PARALLEL guard: bid only on the best `needed` open rounds, and keep the sum within budget.
      const open = [...w.rounds.values()].filter(x => x.status === 'OPEN' && x.storeId).map(x => ({ x, v: storeValue(c, x.storeId) })).sort((a, b) => b.v - a.v);
      const idx = open.findIndex(o => o.x.roundId === r.roundId);
      if (idx >= needed) return { ...base, mode: 'skip', why: 'parallel-not-top' };
      cap = Math.floor(cap / needed);
    }
    if (A.useGBid && G <= scaledCap) return { ...base, mode: 'g', amount: G };
    if (A.useGBid && A.useSoftG && Gsoft <= scaledCap && Gsoft < G) return { ...base, mode: 'snipe', amount: Gsoft + this.jitter(), why: 'soft-G' };
    if (scaledCap <= high) return { ...base, mode: this.canProbe(r) ? 'probe' : 'skip', why: 'scaled-cap<=high' };
    return { ...base, mode: 'snipe', amount: scaledCap - this.jitter() };
  }

  canProbe(r) { return this.cfg.probeEnabled && !this.parallelMode && this.world.myStoreIds().length < this.maxStores; }
  jitter() { return 1 + Math.floor(Math.random() * this.cfg.jitterMax); }

  // ---------- timing ----------
  schedule(r, tag, fn) { this.scheduleAt(r, tag, this.localSendTime(r.endsAt), fn); }
  scheduleAt(r, tag, localMs, fn) {
    const delay = Math.max(0, localMs - Date.now());
    const key = `${r.roundId}:${tag}`;
    if (this.timers.has(key)) clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => { this.timers.delete(key); fn().catch(e => this.log.error('auction.fire', { err: String(e?.stack ?? e) })); }, delay));
  }

  async fireSnipe(r, d, tag) {
    if (r.status !== 'OPEN') return;
    if (r.leader === this.world.me) return; // cannot raise own leading bid
    const high = r.high ?? 0;
    let amount = d.amount;
    const sniperRate = this.observedRounds >= 3 ? this.lateJumps / this.observedRounds : 1;
    if (tag === 'SNIPE' && sniperRate < 0.2) amount = Math.min(d.amount, high + Math.max(1, Math.round(high * 0.08)) + this.jitter());
    if (amount <= high) { this.log.info('auction.snipe.abort', { roundId: r.roundId, high, cap: d.cap }); return; }
    if (amount > this.world.balance) amount = this.world.balance;
    if (amount <= high) return;
    await this.sendBid(r, amount, tag);
  }

  async fireProbe(r) {
    if (r.status !== 'OPEN' || !(r.high > 0) || r.leader === this.world.me) return;
    this.stats.probes++;
    const res = await this.sendBid(r, r.high, 'PROBE', true);
    if (res?.code === 'BID_TOO_LOW' || res?.code === 'INSUFFICIENT_FUNDS') { this.stats.probeOnTime++; this.margin = Math.max(this.cfg.minMarginMs, this.margin - this.cfg.probeOnTimeStepMs); }
    else if (res?.code === 'ROUND_EXPIRED' || res?.code === 'NO_OPEN_ROUND' || res?.code === 'ROUND_CLOSED') { this.stats.probeLate++; this.margin = Math.min(this.cfg.maxMarginMs, this.margin + this.cfg.probeLateStepMs); }
    this.log.info('auction.probe', { roundId: r.roundId, code: res?.code, margin: this.margin });
  }

  async sendBid(r, amount, tag, isProbe = false) {
    amount = Math.floor(amount);
    const sinceLast = Date.now() - this.lastBidSentAt;
    const cd = this.world.settings?.bidCooldownMs ?? 500;
    const cooldownWait = sinceLast < cd + 5 ? cd + 5 - sinceLast : 0;
    if (cooldownWait) await sleep(cooldownWait);
    this.lastBidSentAt = Date.now();
    const res = await this.api.post('/auction/bid', { roundId: r.roundId, amount }, { expected: ['BID_TOO_LOW', 'ROUND_EXPIRED', 'NO_OPEN_ROUND', 'ROUND_CLOSED', 'ALREADY_LEADING', 'INSUFFICIENT_FUNDS', 'BID_RATE_LIMITED', 'STORE_LIMIT_REACHED'] });
    if (!isProbe) {
      if (tag === 'G') this.stats.gBids++; else this.stats.snipes++;
      if (res.ok) this.stats.snipeOnTime++;
      // late because of OUR cooldown wait is not a latency signal: do not widen the margin then
      if (res.code === 'ROUND_EXPIRED' || res.code === 'NO_OPEN_ROUND') { this.stats.snipeLate++; if (cooldownWait < 50) this.margin = Math.min(this.cfg.maxMarginMs, this.margin + 100); }
    }
    if (res.code === 'BID_RATE_LIMITED' && !isProbe) {
      const wait = res.retryAfterMs ?? cd;
      if (r.endsAt - (Date.now() - (this.theta ?? 0)) > wait + this.rtt.min + 50) { await sleep(wait + 5); return this.sendBid(r, amount, tag + '-retry'); }
    }
    if (!isProbe) this.log.info('auction.bid', { roundId: r.roundId, tag, amount, status: res.status, code: res.code, ms: Math.round(res.ms), margin: this.margin });
    if (res.ok) { r.high = amount; r.leader = this.world.me; }
    return res;
  }
}
