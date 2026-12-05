// The server's economic formulas, as pure functions.
// Used by: valuation, pricing MPC, supply forecast, V1 shadow prediction, inference.

export const jround = (x) => Math.floor(x + 0.5); // Java Math.round

export function gameParams(cfg) {
  const g = cfg.game;
  return {
    T: g.playingTicks, dpc: g.demandPerCustomer, k: g.demandElasticityK,
    target: g.fulfillmentTarget, reward: g.fulfillmentRewardScale, penalty: g.stockoutPenaltyScale,
    rds: g.ratingDeltaScale, minR: g.minRating, maxR: g.maxRating,
    penaltyPct: g.contractCancelPenaltyPercent, durFrac: g.maxContractDurationFraction,
  };
}

export function reservationPrice(suppliers, k) {
  const xs = [...suppliers].map(s => s.pricePerUnit);
  return k * xs.reduce((a, b) => a + b, 0) / xs.length;
}
export const minSupplierPrice = (suppliers) => Math.min(...[...suppliers].map(s => s.pricePerUnit));
export const maxDuration = (T, frac) => Math.max(1, Math.min(T, Math.floor(T * frac)));
// Inverse of maxDuration: every T with maxDuration(T, frac) === cap; organizers pick round numbers, so return the
// "roundest" candidate (multiple of 100 > 50 > 10 > 5 > any), lowest on ties. null if no T matches.
export function estimateT(cap, frac, limit = 100000) {
  const lo = Math.max(1, Math.floor(cap / frac) - 2), hi = Math.min(limit, Math.ceil((cap + 1) / frac) + 2);
  const cands = []; for (let T = lo; T <= hi; T++) if (maxDuration(T, frac) === cap) cands.push(T);
  if (!cands.length) return null;
  const roundness = (T) => [100, 50, 10, 5].findIndex(m => T % m === 0);
  const score = (T) => { const r = roundness(T); return r < 0 ? 99 : r; };
  return cands.sort((x, y) => score(x) - score(y) || x - y)[0];
}

export function allocateStock(stock, demand) {
  const alloc = demand.map(() => 0);
  const total = demand.reduce((a, b) => a + b, 0);
  if (total === 0 || stock <= 0) return alloc;
  const avail = Math.min(stock, total);
  let left = avail; const rem = [];
  demand.forEach((d, i) => { const n = avail * d; alloc[i] = Math.floor(n / total); left -= alloc[i]; rem.push([n % total, i]); });
  rem.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let i = 0; i < left; i++) alloc[rem[i][1]]++;
  return alloc;
}

export function fulfillmentDelta(demanded, sold, p) {
  if (demanded <= 0) return 0;
  const fr = sold / demanded;
  return fr >= p.target ? (fr - p.target) * p.reward : -(p.target - fr) * p.penalty;
}

export function refund(c, tick, penaltyPct) {
  if (c.startTick == null && tick >= c.endTick) return 0;
  const perTick = c.offeredPrice * c.quantityPerTick;
  const original = perTick * c.durationTicks;
  const remainingTicks = c.startTick == null ? c.durationTicks : Math.max(0, c.durationTicks - (tick - c.startTick));
  const rc = perTick * remainingTicks;
  const pen = Math.floor(rc / 100) * penaltyPct + Math.floor((rc % 100) * penaltyPct / 100);
  return Math.max(0, Math.min(original, rc - pen));
}

export const willingFrom = (pool, price, R) => jround(pool * Math.max(0, 1 - price / R));

/** Customers per (zone, store) for the owned stores of one zone. ratings: Map storeId -> rating */
export function zoneCustomers(population, ownedIds, ratingOf) {
  const tr = ownedIds.reduce((a, id) => a + ratingOf(id), 0);
  const out = new Map();
  for (const id of ownedIds) out.set(id, tr > 0 ? jround(population * ratingOf(id) / tr) : Math.floor(population / ownedIds.length));
  return out;
}

/**
 * Predict one store's shopping for the next tick.
 * zones: [{id, population, ownedIds:[...] (participating owned stores incl. this one)}] that this store serves
 * returns {pools, willing:[...], sold, soldByZone:[...], demanded, fDelta}
 */
export function predictStore({ storeId, zones, ratingOf, price, stock, R, p }) {
  const zs = [...zones].sort((a, b) => a.id - b.id);
  const pools = zs.map(z => jround((zoneCustomers(z.population, z.ownedIds, ratingOf).get(storeId) ?? 0) * p.dpc));
  const willing = pools.map(pl => Math.min(willingFrom(pl, price, R), pl));
  const soldByZone = allocateStock(Math.max(0, stock), willing);
  const sold = soldByZone.reduce((a, b) => a + b, 0);
  const demanded = willing.reduce((a, b) => a + b, 0);
  return { zoneIds: zs.map(z => z.id), pools, willing, soldByZone, sold, demanded, fDelta: fulfillmentDelta(demanded, sold, p) };
}

/** Full-world shopping + rating step (reference implementation for tests / offline what-if). */
export function shopTick({ zones, stores, R, p }) {
  // zones: [{id, population, storeIds}], stores: Map id -> {owned:boolean, rating, price, stock}
  const perStore = new Map();
  for (const z of zones) {
    const owned = z.storeIds.filter(id => stores.get(id)?.owned);
    if (!owned.length) continue;
    const cust = zoneCustomers(z.population, owned, id => stores.get(id).rating);
    for (const id of owned) {
      if (!perStore.has(id)) perStore.set(id, []);
      perStore.get(id).push({ zid: z.id, pool: jround(cust.get(id) * p.dpc) });
    }
  }
  const sales = []; const book = new Map();
  for (const [id, txs] of perStore) {
    const s = stores.get(id); txs.sort((a, b) => a.zid - b.zid);
    const price = s.price ?? 0;
    const willing = txs.map(t => Math.min(willingFrom(t.pool, price, R), t.pool));
    const alloc = allocateStock(s.stock, willing);
    let sold = 0;
    alloc.forEach((q, i) => { if (q) { sales.push({ zid: txs[i].zid, id, q, p: price }); sold += q; } });
    s.stock -= sold; s.lastSold = sold; s.revenue = (s.revenue ?? 0) + sold * price;
    book.set(id, [willing.reduce((a, b) => a + b, 0), sold]);
  }
  const delta = new Map(); const byZone = new Map();
  for (const x of sales) { if (!byZone.has(x.zid)) byZone.set(x.zid, []); byZone.get(x.zid).push(x); }
  for (const zs of byZone.values()) {
    if (new Set(zs.map(x => x.id)).size < 2) continue;
    const u = zs.reduce((a, x) => a + x.q, 0); const v = zs.reduce((a, x) => a + x.q * x.p, 0);
    const avg = v / u; if (!avg) continue;
    for (const x of zs) delta.set(x.id, (delta.get(x.id) ?? 0) + (x.q / book.get(x.id)[1]) * ((avg - x.p) / avg) * p.rds);
  }
  for (const [id, [dem, sold]] of book) {
    const s = stores.get(id);
    s.rating = Math.min(p.maxR, Math.max(p.minR, s.rating + fulfillmentDelta(dem, sold, p) + (delta.get(id) ?? 0)));
  }
  return { sales, book };
}

/** Price maximizing revenue for a single tick given stock (rating irrelevant: last tick). */
export function bestOneShotPrice({ poolTotal, stock, R, floor = 1 }) {
  let best = { p: Math.ceil(R) + 1, rev: 0 };
  for (let pr = Math.max(1, floor); pr < R; pr++) {
    const rev = pr * Math.min(stock, willingFrom(poolTotal, pr, R));
    if (rev > best.rev) best = { p: pr, rev };
  }
  return best.p;
}

/** Steady-state profit per tick for a share of customers, at the optimal price (R+c)/2, capped by shelf. */
export function steadyProfitPerTick({ customers, dpc, R, c, shelf = Infinity }) {
  const p = (R + c) / 2;
  const units = Math.min(shelf, customers * dpc * Math.max(0, 1 - p / R));
  return units * (p - c);
}
