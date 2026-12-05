// V1 - prediction vs reality, every tick.
// At decision time t we predict tick t+1 for each of our stores (deliveries, willing demand, sales,
// revenue, rating for uncontested stores). At decision time t+1 we compare with what the server says.
// Divergence -> recalibration (dpc/k regression) -> SAFE_MODE (anchor pricing, MPC off).
import { predictStore, allocateStock, zoneCustomers, jround } from '../model/econ.mjs';

export class Shadow {
  constructor(bot) {
    this.bot = bot; this.cfg = bot.cfg.verify; this.log = bot.log;
    this.pred = null;
    this.ema = { units: 0, revRel: 0, rating: 0 };
    this.diverging = 0; this.goodStreak = 0; this.safeMode = false; this.safeSince = null;
    this.history = []; this.checked = 0;
  }

  zoneViews(storeId, ratingOf) {
    const w = this.bot.world; const s = w.stores.get(storeId);
    return s.zoneIds.map(zid => {
      const z = w.zones.get(zid);
      const ownedIds = w.ownedInZone(zid);
      return { id: zid, population: z.population, ownedIds, otherOwned: ownedIds.filter(x => x !== storeId).length,
        cust: zoneCustomers(z.population, ownedIds, ratingOf) };
    });
  }

  predict(tick) {
    const bot = this.bot; const w = bot.world; const p = bot.params;
    const ratingOf = (id) => w.stores.get(id)?.rating ?? 3;
    const stores = [];
    for (const sid of w.myStoreIds()) {
      const s = w.stores.get(sid); const m = w.market.get(sid);
      const shelf = s.shelfCapacity ?? m?.shelf ?? 0; const stock = m?.stock ?? 0;
      const incoming = [...w.contracts.values()].filter(c => c.storeId === sid && c.status === 'ACTIVE' && c.endTick >= tick).reduce((a, c) => a + c.quantityPerTick, 0);
      const delivered = Math.max(0, Math.min(incoming, shelf - stock));
      const avail = stock + delivered;
      const price = w.prices.get(sid) ?? 0;
      const zones = this.zoneViews(sid, ratingOf);
      const pr = predictStore({ storeId: sid, zones, ratingOf, price, stock: avail, R: bot.R, p });
      const uncontested = zones.every(z => z.otherOwned === 0);
      stores.push({ sid, price, stock, avail, delivered, ratingPrev: s.rating, uncontested, pr, zones,
        ratingPred: uncontested ? Math.min(p.maxR, Math.max(p.minR, s.rating + pr.fDelta)) : null });
    }
    const revenue = stores.reduce((a, x) => a + x.price * x.pr.sold, 0);
    this.pred = { tick, stores, revenue, revenueBase: w.revenue };
  }

  observe(tick) {
    const pred = this.pred; this.pred = null;
    if (!pred || pred.tick !== tick) return null;
    const bot = this.bot; const w = bot.world; const p = bot.params;
    const revObs = w.revenue - pred.revenueBase;
    let unitsErr = 0, ratingErr = 0, nRating = 0;
    const obs = [];
    for (const x of pred.stores) {
      const m = w.market.get(x.sid); if (!m) continue;
      const soldObs = Math.max(0, x.avail - m.stock);
      unitsErr += Math.abs(soldObs - x.pr.sold);
      if (x.uncontested && x.ratingPred != null) { ratingErr = Math.max(ratingErr, Math.abs(m.rating - x.ratingPred)); nRating++; }
      const stockLimited = soldObs >= x.avail; // sold out -> true demand unknown (>= avail)
      const soldByZone = allocateStock(soldObs, x.pr.willing);
      const customers = x.zones.reduce((a, z) => a + (z.cust.get(x.sid) ?? 0), 0);
      const zones = x.zones.map((z, i) => {
        let otherPools = 0; for (const [id, c] of z.cust) if (id !== x.sid) otherPools += jround(c * p.dpc);
        return { id: z.id, sold: soldByZone[x.pr.zoneIds.indexOf(z.id)] ?? 0, otherOwned: z.otherOwned, otherPools };
      });
      const o = { tick, sid: x.sid, price: x.price, sold: soldObs, stockLimited, customers, willingPred: x.pr.demanded, ratingPrev: x.ratingPrev, ratingNow: m.rating, zones };
      obs.push(o);
      bot.infer.observeStore(o);
      if (x.price < bot.R && x.avail > 0) bot.supply.updateBias(x.sid, soldObs, x.pr.demanded, stockLimited);
    }
    const revRel = Math.abs(pred.revenue - revObs) / Math.max(200, Math.abs(revObs));
    const a = this.cfg.emaAlpha;
    this.ema.units = (1 - a) * this.ema.units + a * unitsErr;
    this.ema.revRel = (1 - a) * this.ema.revRel + a * revRel;
    this.ema.rating = (1 - a) * this.ema.rating + a * ratingErr;
    this.checked++;
    const bad = this.ema.revRel > this.cfg.revenueRelErrThreshold || (nRating > 0 && this.ema.rating > this.cfg.ratingErrThreshold);
    const rec = { tick, revPred: Math.round(pred.revenue), revObs, unitsErr, ratingErr: +ratingErr.toExponential(2), emaRev: +this.ema.revRel.toFixed(4), emaRating: +this.ema.rating.toExponential(2), safe: this.safeMode };
    this.history.push(rec);
    this.log.debug('v1', rec);
    if (bad) {
      this.diverging++; this.goodStreak = 0;
      if (this.diverging === this.cfg.divergeTicks) {
        const cal = bot.infer.calibrate();
        this.log.alert('v1.diverge', { ...rec, calibration: cal });
        if (cal && cal.n >= 6 && cal.dpc > 0.3 && cal.dpc < 5 && cal.R > 10 && cal.R < 1000) bot.applyCalibration(cal);
      }
      if (this.diverging >= this.cfg.divergeTicks + this.cfg.safeModeAfterTicks && !this.safeMode) {
        this.safeMode = true; this.safeSince = tick; this.log.alert('v1.safe_mode.enter', rec);
      }
    } else {
      this.goodStreak++;
      if (this.goodStreak >= 2) this.diverging = 0;
      if (this.safeMode && this.goodStreak >= this.cfg.safeModeExitTicks) { this.safeMode = false; this.log.alert('v1.safe_mode.exit', rec); }
    }
    return rec;
  }
}
