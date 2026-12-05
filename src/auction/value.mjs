// Store valuation: expected owners per zone, our customer share,
// steady-state profit at (R+c)/2 capped by shelf, times remaining ticks x haircut.
import { steadyProfitPerTick } from '../model/econ.mjs';

/**
 * ctx: {world, p (game params), R, cEff, Trem, maxStores, haircut}
 * Returns per-store {units, profit} for a hypothetical set of our stores `ids`.
 */
export function evalSet(ctx, ids) {
  const { world, p, R, cEff } = ctx;
  const ours = new Set(ids);
  const remaining = [...world.stores.values()].filter(s => !s.owner && !world.auctioned.has(s.id) && !ours.has(s.id));
  const teams = [...world.leaderboard.values()].filter(e => !e.classificationStatus);
  const owned = world.ownedCountByTeam();
  let freeSlots = 0;
  for (const t of teams) if (t.teamName !== world.me) freeSlots += Math.max(0, ctx.maxStores - (owned.get(t.teamName) ?? 0));
  const pSale = remaining.length ? Math.min(1, freeSlots / remaining.length) : 0;
  const per = new Map();
  let units = 0, profit = 0;
  for (const id of ours) {
    const s = world.stores.get(id); if (!s) continue;
    let cust = 0;
    for (const zid of s.zoneIds) {
      const z = world.zones.get(zid); if (!z) continue;
      const ourCount = z.storeIds.filter(x => ours.has(x)).length;
      const othersOwned = z.storeIds.filter(x => !ours.has(x) && world.stores.get(x)?.owner && world.stores.get(x).owner !== world.me).length;
      const othersFuture = z.storeIds.filter(x => !ours.has(x) && !world.stores.get(x)?.owner && !world.auctioned.has(x)).length * pSale;
      cust += z.population / (ourCount + othersOwned + othersFuture);
    }
    const shelf = s.shelfCapacity ?? Infinity;
    const pr = steadyProfitPerTick({ customers: cust, dpc: p.dpc, R, c: cEff, shelf });
    const u = Math.min(shelf, cust * p.dpc * Math.max(0, 1 - ((R + cEff) / 2) / R));
    per.set(id, { units: u, profit: pr, customers: cust });
    units += u; profit += pr;
  }
  return { per, units, profit };
}

export function storeValue(ctx, id) {
  const mine = ctx.world.myStoreIds();
  const base = mine.length ? evalSet(ctx, mine).profit : 0;
  const withIt = evalSet(ctx, [...mine, id]).profit;
  const marg = Math.max(0, withIt - base);
  return Math.max(0, ctx.Trem - 2) * marg * ctx.haircut;
}

/** Working-capital reserve (never touched in the auction). */
export function reserveFor(ctx, ids, cfgA) {
  if (!ids.length) return cfgA.minReserve;
  const { units } = evalSet(ctx, ids);
  const cMin = ctx.cMin;
  return Math.max(cfgA.minReserve, Math.round(units * cMin * cfgA.reserveDurationTicks * cfgA.reserveSafety));
}
