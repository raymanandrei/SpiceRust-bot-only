// Pricing: hold price >= R without stock, full-horizon MPC over two-phase plans
// (invest p1 for m ticks, then harvest p2), no invest phase in reactive zones, stock-clearing floor,
// one-shot revenue price on the last tick, SAFE_MODE anchor (R + c_eff)/2. PUT only on change.
import { jround, bestOneShotPrice } from '../model/econ.mjs';

export class Pricing {
  constructor(bot) {
    this.bot = bot; this.cfg = bot.cfg.pricing; this.log = bot.log;
    this.plans = new Map(); // sid -> {p1, m, p2, from, value}
    this.puts = 0;
  }

  get R() { return this.bot.R; }
  holdPrice() { return Math.ceil(this.R) + 1; }
  anchor() { return Math.round((this.R + this.bot.cEff) / 2); }
  floor() { return Math.ceil(this.bot.cEff + this.cfg.minMarginOverCost); }

  async setHoldPrice(sid, why) { return this.put(sid, this.holdPrice(), why); }

  async put(sid, price, why) {
    price = Math.max(1, Math.min(1000000, Math.round(price)));
    const w = this.bot.world;
    if (w.prices.get(sid) === price) return true;
    const res = await this.bot.api.put(`/stores/${sid}/pricing`, { productCategory: 'PRODUCE', qualityTier: 'STANDARD', price });
    if (res.ok) {
      const old = w.prices.get(sid);
      w.prices.set(sid, price); this.puts++;
      if (old != null) this.bot.infer.notePriceChange(sid, price - old);
      this.log.info('price.set', { tick: w.tick, sid, price, why });
      return true;
    }
    this.log.warn('price.fail', { sid, price, status: res.status, body: res.body });
    return false;
  }

  /** Rollout of one store under a two-phase plan. Rivals: fixed ratings, fixed average price. */
  rollout(model, p1, m, p2, H) {
    const { zones, r0, shelf, cEff, R, p } = model;
    let r = r0; let profit = 0;
    for (let t = 0; t < H; t++) {
      const price = t < m ? p1 : p2;
      let units = 0; const zs = [];
      for (const z of zones) {
        const cust = jround(z.pop * r / (r + z.othersRating));
        const pool = jround(cust * p.dpc);
        const wl = jround(pool * Math.max(0, 1 - price / R));
        units += wl; zs.push([z, wl, cust]);
      }
      const sold = Math.min(units, shelf);
      profit += sold * (price - cEff);
      let f = 0;
      if (units > 0) { const fr = sold / units; f = fr >= p.target ? (fr - p.target) * p.reward : -(p.target - fr) * p.penalty; }
      let pd = 0;
      if (sold > 0) for (const [z, wl] of zs) {
        if (z.othersRating <= 0 || z.avgOthers == null || wl <= 0) continue;
        const qUs = units > shelf ? wl * shelf / units : wl;
        const qO = z.othersSold;
        if (qO <= 0) continue;
        const avg = (qUs * price + qO * z.avgOthers) / (qUs + qO);
        pd += (qUs / sold) * ((avg - price) / avg) * p.rds;
      }
      r = Math.min(p.maxR, Math.max(p.minR, r + f + pd));
    }
    return profit;
  }

  buildModel(sid) {
    const bot = this.bot; const w = bot.world; const p = bot.params;
    const s = w.stores.get(sid);
    const zones = s.zoneIds.map(zid => {
      const z = w.zones.get(zid);
      const others = w.ownedInZone(zid).filter(x => x !== sid);
      const othersRating = others.reduce((a, id) => a + (w.stores.get(id)?.rating ?? 3), 0);
      let avgOthers = bot.infer.rivalAvg(zid);
      if (avgOthers == null && others.length) avgOthers = this.anchor(); // unknown: assume rivals near anchor
      const othersSold = others.length ? jround((z.population * othersRating / (othersRating + s.rating)) * p.dpc * Math.max(0, 1 - (avgOthers ?? 0) / bot.R)) : 0;
      return { id: zid, pop: z.population, othersRating, avgOthers, othersSold, reactive: bot.infer.isReactive(zid) };
    });
    return { zones, r0: s.rating ?? 3, shelf: s.shelfCapacity ?? 400, cEff: bot.cEff, R: bot.R, p };
  }

  mpc(sid, now) {
    const H = Math.max(1, this.bot.params.T - now);
    const model = this.buildModel(sid);
    const lo = this.floor(); const hi = Math.floor(this.R) - 1;
    const step = Math.max(1, this.cfg.priceStep);
    const prices = []; for (let x = lo; x <= hi; x += step) prices.push(x);
    const reactive = model.zones.some(z => z.reactive);
    const phases = this.cfg.allowInvestPhase && !reactive ? this.cfg.investPhases.filter(m => m < H) : [0];
    // stage 1: best constant price
    let best = { p1: this.anchor(), m: 0, p2: this.anchor(), value: -Infinity };
    for (const p2 of prices) { const v = this.rollout(model, p2, 0, p2, H); if (v > best.value) best = { p1: p2, m: 0, p2, value: v }; }
    // stage 2: invest phases (coarser p1 grid), p2 around the constant optimum
    const p2c = prices.filter(x => Math.abs(x - best.p2) <= 8);
    for (const m of phases) {
      if (m === 0) continue;
      for (let p1 = lo; p1 <= best.p2; p1 += 2) for (const p2 of p2c) {
        const v = this.rollout(model, p1, m, p2, H);
        if (v > best.value) best = { p1, m, p2, value: v };
      }
    }
    best.from = now; best.H = H; best.reactive = reactive;
    return best;
  }

  /** Decide prices for tick now+1. Returns Map sid -> price (also the planning price for supply). */
  async decide(now) {
    const bot = this.bot; const w = bot.world; const out = new Map(); const plan = new Map();
    const safe = bot.shadow.safeMode || this.cfg.mode === 'anchor';
    for (const sid of w.myStoreIds()) {
      const s = w.stores.get(sid); const m = w.market.get(sid);
      const shelf = s.shelfCapacity ?? m?.shelf ?? 0; const stock = m?.stock ?? 0;
      const inc1 = bot.supply.incoming(sid, now + 1, now);
      const avail = Math.min(shelf, stock + inc1);
      // target price (ignoring stock limits)
      let target;
      if (safe) target = this.anchor();
      else {
        let pl = this.plans.get(sid);
        if (!pl || now - pl.from >= this.cfg.mpcEveryTicks || pl.H > bot.params.T - now + this.cfg.mpcEveryTicks) {
          pl = this.mpc(sid, now); this.plans.set(sid, pl);
          this.log.info('price.mpc', { tick: now, sid, p1: pl.p1, m: pl.m, p2: pl.p2, value: Math.round(pl.value), reactive: pl.reactive });
        }
        const elapsed = now - pl.from;
        target = elapsed < pl.m ? pl.p1 : pl.p2;
      }
      plan.set(sid, target);
      let price;
      if (avail <= 0) price = this.holdPrice(); // no willing demand -> no stockout penalty, rating frozen
      else if (now + 1 >= bot.params.T) {
        // last tick: rating no longer matters -> revenue-maximizing one-shot price
        const poolTotal = bot.supply.forecast(sid, 0);
        price = Math.max(this.floor(), bestOneShotPrice({ poolTotal, stock: avail, R: this.R, floor: this.floor() }));
      } else {
        const clearing = bot.supply.stockClearingPrice(sid, avail);
        price = Math.max(target, clearing);
        // overflow-aware: if tomorrow's deliveries won't fit, sell more today (a discount beats discarding prepaid units)
        const inc2 = bot.supply.incoming(sid, now + 2, now);
        const mustSell = avail + inc2 - shelf;
        if (mustSell > 0 && clearing <= target) {
          let pr = price;
          while (pr > this.floor() && bot.supply.forecast(sid, pr) < mustSell) pr--;
          if (pr < price) price = pr;
        }
      }
      out.set(sid, { price, why: avail <= 0 ? 'hold' : (safe ? 'anchor' : 'mpc') });
    }
    await Promise.all([...out].map(([sid, x]) => this.put(sid, x.price, x.why)));
    return plan;
  }
}
