// V2 - invariants checked every tick, each with an automatic corrective action.
export class Invariants {
  constructor(bot) { this.bot = bot; this.log = bot.log; this.violations = {}; this.total = 0; }

  note(code, data) {
    this.violations[code] = (this.violations[code] ?? 0) + 1; this.total++;
    this.log.warn('v2.violation', { code, ...data });
  }

  async checkPlaying(now) {
    const bot = this.bot; const w = bot.world; const R = bot.R;
    for (const sid of w.myStoreIds()) {
      const s = w.stores.get(sid); const m = w.market.get(sid);
      const shelf = s.shelfCapacity ?? m?.shelf ?? 0; const stock = m?.stock ?? 0;
      const inc1 = bot.supply.incoming(sid, now + 1, now);
      // I1: every owned store has a price
      if (!w.prices.has(sid)) { this.note('I1', { sid }); await bot.pricing.setHoldPrice(sid, 'I1'); }
      // I2: projected stock 0 => price >= R
      if (stock + inc1 === 0 && (w.prices.get(sid) ?? 0) < R) { this.note('I2', { sid, price: w.prices.get(sid) }); await bot.pricing.setHoldPrice(sid, 'I2'); }
      // I3: stock + tomorrow's deliveries <= shelf (overflow is discarded, prepaid)
      const over = stock + inc1 - shelf;
      this.overStreak = this.overStreak ?? new Map();
      if (over > Math.max(5, 0.05 * shelf)) {
        this.note('I3', { sid, stock, inc1, shelf, over });
        const streak = (this.overStreak.get(sid) ?? 0) + 1; this.overStreak.set(sid, streak);
        // corrective: persistent overflow -> cancel the ACTIVE contract whose quantity best matches the excess
        // (refund 80% of remaining beats discarding 100% of the excess every tick)
        if (streak >= (bot.cfg.supply.overflowPersistTicks ?? 3) || over > 0.25 * shelf) {
          const cands = [...w.contracts.values()].filter(c => c.storeId === sid && c.status === 'ACTIVE' && c.endTick > now + 2 && c.quantityPerTick <= over * 1.5)
            .sort((a, b) => Math.abs(a.quantityPerTick - over) - Math.abs(b.quantityPerTick - over) || (b.endTick - a.endTick));
          const pick = cands[0];
          if (pick) {
            const res = await bot.api.del(`/contracts/${pick.contractId}`, { expected: [400, 409] });
            this.overStreak.set(sid, 0);
            this.log.info('v2.I3.cancel', { id: pick.contractId, q: pick.quantityPerTick, over, status: res.status });
          }
        }
      } else this.overStreak.set(sid, 0);
    }
    // I4: no QUEUED contract reaches endTick (0 refund)
    for (const c of w.contracts.values()) {
      if (c.status === 'QUEUED' && now >= c.endTick - 1) {
        this.note('I4', { id: c.contractId, endTick: c.endTick });
        await bot.api.del(`/contracts/${c.contractId}`, { expected: [400, 409] });
      }
    }
    // I5: cash floor
    if (w.balance < 0) this.note('I5', { balance: w.balance });
    // I6: unexpected 4xx burst
    const cutoff = Date.now() - 10 * (bot.cfg.game.tickIntervalMs ?? 2000);
    bot.api.recent4xx = bot.api.recent4xx.filter(t => t >= cutoff);
    if (bot.api.recent4xx.length > 3) { this.note('I6', { count: bot.api.recent4xx.length }); bot.api.recent4xx = []; }
    // I7: stream alive
    if (bot.sse && Date.now() - bot.sse.lastEventAt > bot.cfg.verify.streamWatchdogMs) this.note('I7', { silentMs: Date.now() - bot.sse.lastEventAt });
  }

  checkAuction() {
    const w = this.bot.world;
    const remaining = [...w.stores.values()].filter(s => !s.owner && !w.auctioned.has(s.id)).length;
    // I8: half the rounds gone and still no store -> loud alert (anti-DNQ must-win is in the bidder)
    if (w.stores.size && remaining < w.stores.size / 2 && w.myStoreIds().length === 0) {
      if (!this.i8) { this.i8 = true; this.note('I8', { remaining, total: w.stores.size }); this.log.alert('dnq.risk', { msg: 'NO STORE after half of the auction - must-win mode', remaining }); }
    }
  }
}
