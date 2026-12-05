// Procurement: forecast from planned price, gap-based contract ladder,
// slices across the cheapest suppliers with spare capacity, premium only at tick 0,
// stuck-QUEUED cancellation, overflow guard, endgame so deliveries end at T.
import { maxDuration, predictStore, willingFrom } from '../model/econ.mjs';

export class Supply {
  constructor(bot) {
    this.bot = bot; this.cfg = bot.cfg.supply; this.log = bot.log;
    this.submitted = 0; this.cancelled = 0; this.overflowEvents = 0; this.pendingUncertain = 0;
    this.dCap = null; // learned from the free 400 probe
    this.bias = new Map(); // sid -> demand multiplier learned from sell-outs / leftovers (robust to model error)
    this.lastAvail = new Map();
  }

  get T() { return this.bot.params.T; }

  /** Deliveries expected at tick u for a store, given live contracts (QUEUED assumed to activate next tick). */
  incoming(sid, u, now) {
    let q = 0;
    for (const c of this.bot.world.contracts.values()) {
      if (c.storeId !== sid) continue;
      if (c.status === 'ACTIVE' && c.startTick < u && u <= c.endTick) q += c.quantityPerTick;
      else if (c.status === 'QUEUED' && now + 2 <= u && u <= c.endTick) q += c.quantityPerTick;
    }
    return q;
  }

  /** Willing demand next tick at price p with current ratings. */
  forecast(sid, price) {
    const w = this.bot.world; const p = this.bot.params;
    const s = w.stores.get(sid);
    const ratingOf = (id) => w.stores.get(id)?.rating ?? 3;
    const zones = s.zoneIds.map(zid => ({ id: zid, population: w.zones.get(zid).population, ownedIds: w.ownedInZone(zid) }));
    const pr = predictStore({ storeId: sid, zones, ratingOf, price, stock: 1e9, R: this.bot.R, p });
    return pr.demanded * (this.bias.get(sid) ?? 1);
  }

  /** Demand bias from V1 observations: unbiased model prediction vs observed sales. */
  updateBias(sid, sold, willingPred, stockLimited) {
    const C = this.cfg; if (!(willingPred > 0)) return;
    let b = this.bias.get(sid) ?? 1;
    const r = sold / willingPred;
    if (stockLimited) b = Math.max(b * (1 + C.biasUp), r);         // demand >= sold: push up
    else b = b * (1 - C.biasAlpha) + r * C.biasAlpha;               // exact demand observed: track it
    this.bias.set(sid, Math.min(C.biasMax, Math.max(C.biasMin, b)));
  }

  async probeDurationCap(sid) {
    // Free probe: an over-cap duration is rejected with 400 naming the limit, without charging.
    const sup = [...this.bot.world.suppliers.values()][0]; if (!sup) return;
    const res = await this.bot.api.post('/contracts', { supplierId: sup.id, storeId: sid, quantityPerTick: 1, offeredPrice: sup.pricePerUnit, durationTicks: 1000000 }, { expected: [400] });
    const msg = typeof res.body === 'object' ? (res.body?.error ?? JSON.stringify(res.body)) : String(res.body);
    const m = /limit of (\d+) ticks/.exec(msg ?? '');
    if (res.status === 400 && m) {
      this.dCap = Number(m[1]);
      this.bot.onDurationCap(this.dCap);
    } else if (res.ok) {
      this.log.alert('supply.probe.accepted', { msg: 'duration probe unexpectedly accepted; cancelling', body: res.body });
      const id = res.body?.contractId; if (id) await this.bot.api.del(`/contracts/${id}`);
    } else this.log.warn('supply.probe.unknown', { status: res.status, msg });
  }

  durationFor(costPerTickAll, now) {
    const p = this.bot.params; const C = this.cfg;
    const cap = this.dCap ?? maxDuration(p.T, p.durFrac);
    const free = Math.max(0, this.bot.world.balance - C.cashFloor);
    let d = Math.floor((C.cashFractionForDuration * free) / Math.max(1, costPerTickAll));
    d = Math.max(C.minDuration, Math.min(cap, d));
    d = Math.min(d, p.T - now); // last delivery at T
    return d;
  }

  async act(now, plannedPrices) {
    const w = this.bot.world; const C = this.cfg; const p = this.bot.params;
    const actions = { orders: [], cancels: [] };
    const my = w.myStoreIds();
    if (!my.length) return actions;
    // 1) stuck QUEUED handling + hard rule I4
    for (const c of w.contracts.values()) {
      if (c.status !== 'QUEUED') continue;
      const sup = w.suppliers.get(c.supplierId);
      const spare = sup ? sup.capacityPerTick - sup.usedCapacity : 0;
      const waited = now - c.submittedTick;
      if (now >= c.endTick - 1 || waited >= C.queueTimeoutTicks || (waited >= 1 && spare < c.quantityPerTick)) {
        actions.cancels.push({ id: c.contractId, why: now >= c.endTick - 1 ? 'I4-near-endTick' : 'stuck-queued', storeId: c.storeId });
      }
    }
    const cancelIds = new Set(actions.cancels.map(x => x.id));
    // 2) per-store gap at t+2 (earliest tick a new contract can deliver)
    const plans = [];
    let costPerTickAll = 0;
    for (const sid of my) {
      const s = w.stores.get(sid); const m = w.market.get(sid);
      const shelf = s.shelfCapacity ?? m?.shelf ?? 0; const stock = m?.stock ?? 0;
      const price = plannedPrices.get(sid) ?? Math.round((this.bot.R + this.bot.cMin) / 2);
      const effPrice = price >= this.bot.R ? Math.round((this.bot.R + this.bot.cMin) / 2) : price; // plan for selling price
      const D = Math.min(shelf, this.forecast(sid, effPrice));
      const remain = this.T - now;
      const buf = remain <= Math.max(5, (this.dCap ?? 10) / 2) ? C.bufferFraction * Math.max(0, remain - 1) / Math.max(5, (this.dCap ?? 10) / 2) : C.bufferFraction;
      const inc1 = this.incomingExcluding(sid, now + 1, now, cancelIds);
      const inc2 = this.incomingExcluding(sid, now + 2, now, cancelIds);
      const carry1 = Math.max(0, Math.min(shelf, stock + inc1) - D); // left after t+1 shopping
      const desired = Math.max(0, Math.min(shelf - carry1, D + (D * buf - carry1) / 3));
      const gap = Math.round(desired - inc2);
      costPerTickAll += Math.max(desired, inc2) * this.bot.cMin;
      plans.push({ sid, shelf, stock, D, inc1, inc2, carry1, desired: Math.round(desired), gap, price, bias: +(this.bias.get(sid) ?? 1).toFixed(3) });
      this.lastAvail.set(sid, Math.min(shelf, stock + inc1));
      // overflow guard (I3): projected stock at t+1 before shopping
      const over = stock + inc1 - shelf;
      if (over > C.overflowCancelFraction * shelf) this.overflowEvents++;
    }
    // 3) orders
    if (this.T - now >= C.minRemainingTicksToSign) {
      const supList = [...w.suppliers.values()].sort((a, b) => a.pricePerUnit - b.pricePerUnit || a.id - b.id);
      const ourQueued = new Map();
      for (const c of w.contracts.values()) if (c.status === 'QUEUED' && !cancelIds.has(c.contractId)) ourQueued.set(c.supplierId, (ourQueued.get(c.supplierId) ?? 0) + c.quantityPerTick);
      const spare = new Map(supList.map(s => [s.id, s.capacityPerTick - s.usedCapacity - (ourQueued.get(s.id) ?? 0)]));
      const d = this.durationFor(costPerTickAll, now);
      for (const pl of plans) {
        const minOrder = Math.max(C.minSliceUnits, Math.round(pl.D * 0.15));
        if (pl.gap < minOrder || d < 2) continue;
        let left = pl.gap; let slices = 0;
        const perSlice = Math.max(minOrder, Math.ceil(pl.gap / Math.min(C.maxSlicesPerOrder, Math.max(1, Math.floor(pl.gap / minOrder)))));
        for (const sup of supList) {
          if (left <= 0 || slices >= C.maxSlicesPerOrder) break;
          const sp = spare.get(sup.id);
          if (sp < C.minSliceUnits) continue;
          const q = Math.min(left, perSlice, Math.floor(sp * 0.9), sup.capacityPerTick);
          if (q < C.minSliceUnits) continue;
          const premium = now === 0 && slices < 2 ? C.tick0Premium : 0;
          const offered = sup.pricePerUnit + premium;
          const cost = offered * q * d;
          if (w.balance - cost < C.cashFloor) {
            const qAff = Math.floor((w.balance - C.cashFloor) / (offered * d));
            if (qAff < C.minSliceUnits) continue;
            actions.orders.push({ storeId: pl.sid, supplierId: sup.id, quantityPerTick: qAff, offeredPrice: offered, durationTicks: d });
            spare.set(sup.id, sp - qAff); left -= qAff; slices++;
            w.balance -= offered * qAff * d;
            continue;
          }
          actions.orders.push({ storeId: pl.sid, supplierId: sup.id, quantityPerTick: q, offeredPrice: offered, durationTicks: d });
          spare.set(sup.id, sp - q); left -= q; slices++;
          w.balance -= cost; // optimistic local debit; corrected by the next leaderboard
        }
      }
    }
    // 4) execute: cancels first (refund cash), then orders
    await Promise.all(actions.cancels.map(async c => {
      const res = await this.bot.api.del(`/contracts/${c.id}`, { expected: [400, 409] });
      this.cancelled++;
      this.log.info('supply.cancel', { tick: now, id: c.id, why: c.why, status: res.status });
    }));
    await Promise.all(actions.orders.map(async o => {
      const res = await this.bot.api.post('/contracts', o, { expected: [] });
      if (res.ok) {
        this.submitted++;
        const id = res.body?.contractId ?? res.body?.id;
        if (id) this.bot.world.localContractMeta.set(id, { submittedTick: now });
      } else if (res.uncertain) this.pendingUncertain++; // uncertain: do not resend; reconcile from SSE
      this.log.info('supply.order', { tick: now, ...o, status: res.status, err: res.ok ? undefined : res.body });
    }));
    this.lastPlans = plans;
    return actions;
  }

  incomingExcluding(sid, u, now, excl) {
    let q = 0;
    for (const c of this.bot.world.contracts.values()) {
      if (c.storeId !== sid || excl.has(c.contractId)) continue;
      if (c.status === 'ACTIVE' && c.startTick < u && u <= c.endTick) q += c.quantityPerTick;
      else if (c.status === 'QUEUED' && now + 2 <= u && u <= c.endTick) q += c.quantityPerTick;
    }
    return q;
  }

  /** Smallest price at which willing demand <= available stock (avoid stockout penalty). */
  stockClearingPrice(sid, avail) {
    const R = this.bot.R;
    for (let pr = Math.ceil(this.bot.cMin); pr < R; pr++) if (this.forecast(sid, pr) <= avail) return pr;
    return Math.ceil(R) + 1;
  }
}

export { willingFrom };
