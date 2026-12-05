// Inference: exact zone price average from our own rating change,
// rival reactivity beta per zone, online calibration of dpc and k from demand-limited ticks.
import { fulfillmentDelta } from './econ.mjs';

export class Inference {
  constructor(bot) {
    this.bot = bot; this.log = bot.log;
    this.zoneAvg = new Map();   // zoneId -> {all, others, n, lastTick}
    this.react = new Map();     // zoneId -> {pairs:[[dp, da]], beta}
    this.samples = [];          // demand-limited observations {cust, price, willing}
    this.calibrated = null;
  }

  /** Called once per tick for each of our stores with the observation built by Shadow. */
  observeStore(o) {
    const p = this.bot.params; const w = this.bot.world;
    // 1) demand calibration samples (not stock-limited, price below R, single-zone exactness not needed)
    if (!o.stockLimited && o.sold > 0 && o.price > 0 && o.customers > 0) {
      this.samples.push({ cust: o.customers, price: o.price, willing: o.sold, tick: o.tick });
      if (this.samples.length > 60) this.samples.shift();
    }
    // 2) zone average from rating residual: X = dRating - fulfillment
    if (o.ratingPrev == null || o.ratingNow == null || o.sold <= 0 || !o.zones?.length) return;
    if (o.ratingNow <= p.minR + 1e-9 || o.ratingNow >= p.maxR - 1e-9) return; // clamped: residual not exact
    const F = fulfillmentDelta(o.willingPred, o.sold, p);
    const X = o.ratingNow - o.ratingPrev - F;
    const contested = o.zones.filter(z => z.otherOwned > 0 && z.sold > 0);
    const W = contested.reduce((a, z) => a + z.sold, 0) / o.sold;
    if (W < 0.05 || !contested.length) return;
    const y = X / (W * p.rds);
    if (Math.abs(X) < 1e-12) {
      // nobody else sold here (or exactly same price): mark quiet
      for (const z of contested) this.updateZone(z.id, o.price, o.price, o.tick, true);
      return;
    }
    if (y >= 0.95 || y <= -20) return; // numerically unreliable
    const avgAll = o.price / (1 - y);
    for (const z of contested) {
      // remove our own contribution to get the rivals' average
      const qUs = z.sold;
      const R = this.bot.R;
      let aO = avgAll;
      for (let it = 0; it < 3; it++) {
        const qO = Math.max(1, Math.round(z.otherPools * Math.max(0, 1 - aO / R)));
        aO = (avgAll * (qUs + qO) - o.price * qUs) / qO;
        aO = Math.max(1, Math.min(R, aO));
      }
      this.updateZone(z.id, avgAll, aO, o.tick, false);
    }
    void w;
  }

  updateZone(zid, all, others, tick, quiet) {
    const cur = this.zoneAvg.get(zid);
    const a = 0.5;
    if (!cur) this.zoneAvg.set(zid, { all, others, n: 1, lastTick: tick, quiet: quiet ? 1 : 0 });
    else {
      const prevOthers = cur.others;
      cur.all = cur.all * (1 - a) + all * a; cur.others = cur.others * (1 - a) + others * a; cur.n++; cur.lastTick = tick;
      cur.quiet = quiet ? cur.quiet + 1 : 0;
      this.recordReaction(zid, cur.others - prevOthers);
    }
  }

  // beta: regression of rivals' average change on our previous price change
  notePriceChange(storeId, dp) {
    const s = this.bot.world.stores.get(storeId); if (!s || !dp) return;
    for (const zid of s.zoneIds) { const r = this.react.get(zid) ?? { pairs: [], pending: 0, beta: 0 }; r.pending += dp; this.react.set(zid, r); }
  }
  recordReaction(zid, da) {
    const r = this.react.get(zid); if (!r || !r.pending) return;
    r.pairs.push([r.pending, da]); r.pending = 0;
    if (r.pairs.length > 30) r.pairs.shift();
    let sxy = 0, sxx = 0; for (const [x, y] of r.pairs) { sxy += x * y; sxx += x * x; }
    r.beta = sxx > 0 && r.pairs.length >= 4 ? sxy / sxx : 0;
  }
  isReactive(zid) { return (this.react.get(zid)?.beta ?? 0) > this.bot.cfg.pricing.reactiveBeta; }
  rivalAvg(zid) { const z = this.zoneAvg.get(zid); return z && z.quiet < 3 ? z.others : null; }

  /** Least squares willing/cust = dpc - (dpc/R) * price  ->  dpc, R (needs >= 2 distinct prices). */
  calibrate() {
    const xs = this.samples.filter(s => s.cust > 5 && s.price < this.bot.R * 0.9);
    if (xs.length < 6) return null;
    const R = this.bot.R;
    const ratio = xs.map(s => s.willing / (s.cust * Math.max(0.05, 1 - s.price / R))).sort((a, b) => a - b);
    const dpc = ratio[Math.floor(ratio.length / 2)];
    const prices = xs.map(s => s.price);
    const spread = Math.max(...prices) - Math.min(...prices);
    const out = { dpc, R, n: xs.length, distinct: 1, spread };
    if (spread >= 15) {
      // y = dpc - (dpc/R) p  -> only accepted if it fits clearly better than the known-R model
      const ys = xs.map(s => s.willing / s.cust); const n = xs.length;
      const mx = prices.reduce((a, b) => a + b) / n; const my = ys.reduce((a, b) => a + b) / n;
      let sxy = 0, sxx = 0; for (let i = 0; i < n; i++) { sxy += (prices[i] - mx) * (ys[i] - my); sxx += (prices[i] - mx) ** 2; }
      const b = sxy / sxx; const a0 = my - b * mx;
      if (a0 > 0 && b < 0) {
        const err = (f) => xs.reduce((a, s, i) => a + (ys[i] - f(s.price)) ** 2, 0);
        const e1 = err(pr => dpc * (1 - pr / R)); const e2 = err(pr => a0 + b * pr);
        if (e2 < 0.5 * e1) return { dpc: a0, R: -a0 / b, n, distinct: 2, spread };
      }
    }
    return out;
  }
}
