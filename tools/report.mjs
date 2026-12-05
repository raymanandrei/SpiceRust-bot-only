// V4 - post-game verification of one SIMUN JSONL log.
// Usage: node tools/report.mjs [runs/<file>.jsonl]   (default: newest log in runs/ or runs/tournament/)
// Exit code 1 if a blocking check fails (fix before the next round).
// --notes also writes <log>.notes.md: a round-notes sheet pre-filled with the facts, blanks for the team (never overwritten).
import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../src/config.mjs';

export function analyze(path) {
  const L = readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const by = (t) => L.filter(r => r.type === t);
  const fin = by('finished').at(-1);
  const ticks = by('tick');
  const viol = {}; for (const r of by('v2.violation')) viol[r.code] = (viol[r.code] ?? 0) + 1;
  const closedWon = by('auction.closed').filter(r => r.won);
  const decisions = new Map(by('auction.decision').map(r => [r.roundId, r]));
  const paid = closedWon.map(r => ({ store: r.store, price: r.high, V: decisions.get(r.roundId)?.V ?? null, outcome: r.outcome }));
  const sseOpens = by('sse.open').length;
  const errors = L.filter(r => r.level === 'error');
  const v1 = by('v1');
  const lastV1 = v1.at(-1);
  const checks = [
    { id: 'C1', name: 'won >= 1 store (no DNQ)', ok: (fin?.myStores ?? 0) >= 1 || ticks.some(t => (t.stores ?? []).length > 0), blocking: true },
    { id: 'C2', name: '0 ticks without a price (I1)', ok: !viol.I1, blocking: true, info: viol.I1 ?? 0 },
    { id: 'C3', name: 'no QUEUED contract reached endTick (I4)', ok: !viol.I4, blocking: true, info: viol.I4 ?? 0 },
    { id: 'C4', name: 'no stock-0 store priced below R (I2)', ok: !viol.I2, blocking: false, info: viol.I2 ?? 0 },
    { id: 'C5', name: 'overflow events (I3) <= 3', ok: (viol.I3 ?? 0) <= 3, blocking: false, info: viol.I3 ?? 0 },
    { id: 'C6', name: 'unexpected 4xx == 0', ok: (fin?.api?.errors4xx ?? 0) === 0, blocking: false, info: fin?.api?.errors4xx ?? 'n/a' },
    { id: 'C7', name: 'stream reconnects < 3', ok: sseOpens - 1 < 3, blocking: false, info: Math.max(0, sseOpens - 1) },
    { id: 'C8', name: 'no runtime errors', ok: errors.length === 0, blocking: true, info: errors.slice(0, 3).map(e => e.type + ':' + String(e.err ?? '').slice(0, 120)) },
    { id: 'C9', name: 'V1 model error small (EMA revenue rel < 0.15)', ok: (lastV1?.emaRev ?? 0) < 0.15, blocking: false, info: lastV1?.emaRev ?? 'n/a' },
    { id: 'C10', name: 'never entered SAFE_MODE', ok: by('v1.safe_mode.enter').length === 0, blocking: false, info: by('v1.safe_mode.enter').length },
    { id: 'C11', name: 'game finished and was logged', ok: !!fin, blocking: false },
  ];
  const timeline = ticks.filter((_, i) => i % Math.max(1, Math.floor(ticks.length / 12)) === 0).map(t => ({ t: t.t, cash: t.cash, score: t.score, rank: t.rank, stores: (t.stores ?? []).map(s => `${s.sid}:${s.price}/${s.stock}/${s.rating}`).join(' ') }));
  const lbFinal = [...L].reverse().find(x => x.type === 'leaderboard.final') ?? [...L].reverse().find(x => x.type === 'leaderboard');
  // playingTicks seen this round: the contract-duration probe either confirmed config T or produced an estimate
  const tInc = by('T.inconsistent').at(-1), tOk = by('T.confirmed').at(-1);
  const T = tInc ? { T: tInc.estimatedT, source: 'estimated', configT: tInc.configT, durationCap: tInc.durationCap }
    : tOk ? { T: tOk.T, source: 'confirmed', configT: tOk.T, durationCap: tOk.durationCap } : null;
  return { path, result: fin ?? null, leaderboard: lbFinal?.teams ?? null, T, checks, paid, timeline, alerts: L.filter(r => r.level === 'alert').map(r => r.type), blockingFail: checks.some(c => c.blocking && !c.ok) };
}

function newestLog() {
  const dirs = [join(ROOT, 'runs'), join(ROOT, 'runs', 'tournament')];
  let best = null;
  for (const d of dirs) { try { for (const f of readdirSync(d)) if (f.endsWith('.jsonl')) { const p = join(d, f); const m = statSync(p).mtimeMs; if (!best || m > best.m) best = { p, m }; } } catch {} }
  return best?.p;
}

if (process.argv[1] && process.argv[1].endsWith('report.mjs')) {
  const path = process.argv.slice(2).find(x => !x.startsWith('--')) ?? newestLog();
  if (!path) { console.error('no log found'); process.exit(2); }
  const a = analyze(path);
  console.log(`SIMUN V4 report  ${path}\n`);
  if (a.result) console.log(`rank ${a.result.rank}/${a.result.of}  score ${a.result.score}  stores ${a.result.myStores}  bidder ${JSON.stringify(a.result.bidder)}\n`);
  for (const c of a.checks) console.log(`${c.ok ? '✔' : (c.blocking ? '✖' : '!')} ${c.id.padEnd(4)} ${c.name}${c.info !== undefined ? '  [' + JSON.stringify(c.info) + ']' : ''}`);
  console.log('\nstores won:', a.paid.map(p => `${p.store} paid ${p.price} (V≈${p.V}) ${p.outcome}`).join(' | ') || 'none');
  console.log('alerts:', [...new Set(a.alerts)].join(', ') || 'none');
  if (a.T) console.log(a.T.source === 'estimated'
    ? `playingTicks: config said ${a.T.configT}, contract cap ${a.T.durationCap} => estimated T=${a.T.T}. If the next round keeps the same T, set game.playingTicks=${a.T.T} in config/competition.json`
    : `playingTicks: config T=${a.T.T} matched the contract cap ${a.T.durationCap}`);
  if (a.leaderboard) { console.log('\nfinal leaderboard:'); a.leaderboard.forEach((e, i) => console.log(`  ${String(i + 1).padStart(2)}. ${String(e.team).padEnd(22)} ${String(e.score).padStart(10)} ${e.cls ?? ''}`)); }
  console.log('\ntimeline (tick cash score rank sid:price/stock/rating):');
  for (const t of a.timeline) console.log(`  ${String(t.t).padStart(4)} ${String(t.cash).padStart(8)} ${String(t.score).padStart(8)} #${t.rank}  ${t.stores}`);
  writeFileSync(path.replace(/\.jsonl$/, '.report.json'), JSON.stringify(a, null, 2));
  if (process.argv.includes('--notes')) {
    const notes = path.replace(/\.jsonl$/, '') + '.notes.md';
    if (!existsSync(notes)) { writeFileSync(notes, notesTemplate(a)); console.log(`\nnotes sheet: ${notes}`); }
  }
  console.log(a.blockingFail ? '\nV4: BLOCKING FAILURE - fix before next round' : '\nV4: OK');
  process.exit(a.blockingFail ? 1 : 0);
}

// Round-notes sheet: automatic facts + the questions the team answers by hand (evidence for the pitch).
export function notesTemplate(a) {
  const r = a.result ?? {};
  const lb = (a.leaderboard ?? []).slice(0, 10).map((e, i) => `| ${i + 1} | ${e.team} | ${e.score} | ${e.cls ?? ''} |`).join('\n');
  const won = a.paid.map(p => `${p.store} cu ${p.price} (valoare estimată ≈${p.V})`).join('; ') || 'niciunul';
  return [
    `# Fișa rundei: ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    '',
    '## Fapte automate (din jurnal)',
    `- Loc: **${r.rank ?? '?'} / ${r.of ?? '?'}**, scor: **${r.score ?? '?'}**, magazine: ${r.myStores ?? '?'}`,
    `- Magazine câștigate: ${won}`,
    `- Verificări V4: ${a.checks.filter(c => c.ok).length}/${a.checks.length} ✔${a.blockingFail ? ' (**EȘEC BLOCANT, vezi raportul**)' : ''}`,
    `- Alerte: ${[...new Set(a.alerts)].join(', ') || 'niciuna'}`,
    a.T ? (a.T.source === 'estimated'
      ? `- T (tick-uri de joc): config avea ${a.T.configT}, botul a dedus **T=${a.T.T}** (durata maximă a contractelor = ${a.T.durationCap}). Dacă organizatorii păstrează T pentru runda următoare, puneți \`"playingTicks": ${a.T.T}\` în \`config/competition.json\` (licitația va estima corect valoarea magazinelor).`
      : `- T (tick-uri de joc): ${a.T.T}, confirmat de sonda de durată`) : '- T (tick-uri de joc): necunoscut (sonda de durată nu apare în jurnal)',
    `- Jurnal: \`${a.path}\``,
    '',
    '| Loc | Echipă | Scor | Clasificare |',
    '|---|---|---|---|',
    lb,
    '',
    '## De completat de echipă',
    '- Setări anunțate de organizatori (T, durata unui tick, harta, numărul de echipe):',
    '- Ce s-a întâmplat neobișnuit (alerte, reconectări, comportamente ale rivalilor):',
    '- Ce a mers bine:',
    '- Ce a mers prost și de ce credem că s-a întâmplat:',
    '- Schimbarea făcută înainte de runda următoare (cel mult una, cu verify verde) și motivul:',
    '',
  ].join('\n');
}
