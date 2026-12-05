// World state, rebuilt only from server truth (REST snapshots + SSE events).
export class World {
  constructor() { this.reset(); }

  reset() {
    this.me = this.me ?? null;
    this.phase = 'UNKNOWN'; this.tick = 0; this.lastTickEventAt = 0;
    this.settings = null; this.mapKey = null;
    this.stores = new Map(); this.zones = new Map(); this.suppliers = new Map();
    this.leaderboard = new Map(); this.balance = 0; this.score = 0;
    this.market = new Map();
    this.contracts = new Map(); this.terminal = new Set(); this.localContractMeta = new Map();
    this.rounds = new Map(); this.closed = []; this.auctioned = new Set();
    this.prices = new Map(); // our last confirmed price per store
    this.revenue = 0; this.revenueHistory = [];
  }

  applyGameState(gs) {
    if (gs.phase) this.serverPhase = gs.phase; // phase transitions are owned by Bot.notePhase()
    if (typeof gs.tick === 'number' && gs.tick > this.tick) this.tick = gs.tick;
    if (gs.auctionSettings) this.settings = gs.auctionSettings;
    const key = (gs.stores ?? []).map(s => s.id).join(',');
    if (key && key !== this.mapKey) { this.mapKey = key; this.stores.clear(); this.zones.clear(); }
    for (const s of gs.stores ?? []) {
      const cur = this.stores.get(s.id) ?? { id: s.id, name: s.name, shelfCapacity: null, zoneIds: [] };
      cur.name = s.name; cur.rating = s.rating; cur.owner = s.owner ?? null;
      this.stores.set(s.id, cur);
    }
    for (const z of gs.zones ?? []) {
      this.zones.set(z.id, { id: z.id, name: z.name, population: z.population, storeIds: [...z.storeIds] });
    }
    for (const s of this.stores.values()) s.zoneIds = [];
    for (const z of this.zones.values()) for (const sid of z.storeIds) this.stores.get(sid)?.zoneIds.push(z.id);
  }
  applyStoreDetail(d) { const s = this.stores.get(d.id); if (s) { s.shelfCapacity = d.shelfCapacity; s.rating = d.rating; s.owner = d.owner ?? null; } }
  applySuppliers(list) { this.suppliers.clear(); for (const s of list) if (s.productCategory === 'PRODUCE' && s.qualityTier === 'STANDARD') this.suppliers.set(s.id, { ...s }); }
  applyLeaderboard(list) {
    this.leaderboard.clear();
    for (const e of list ?? []) this.leaderboard.set(e.teamName, e);
    const mine = this.leaderboard.get(this.me);
    if (mine) {
      this.balance = mine.balance; this.score = mine.score;
      if (typeof mine.totalRevenue === 'number') this.revenue = mine.totalRevenue;
    }
  }
  applyTick(ev) {
    this.tick = ev.tick; this.lastTickEventAt = Date.now();
    this.applyLeaderboard(ev.leaderboard);
  }
  applyZoneStats(ev) {
    for (const z of ev.zones ?? []) {
      const zz = this.zones.get(z.zoneId); if (zz) zz.population = z.population;
      for (const s of z.stores ?? []) { const st = this.stores.get(s.storeId); if (st) { st.rating = s.rating; st.owner = s.ownerTeam ?? null; } }
    }
  }
  applyMarket(ev) {
    for (const s of ev.stores ?? []) {
      const stock = (s.inventory ?? []).filter(i => i.productCategory === 'PRODUCE' && i.qualityTier === 'STANDARD').reduce((a, i) => a + i.quantity, 0);
      this.market.set(s.storeId, { rating: s.rating, shelf: s.shelfCapacity, used: s.usedShelfSpace, stock, tick: this.tick });
      const st = this.stores.get(s.storeId);
      if (st) { st.rating = s.rating; st.shelfCapacity = s.shelfCapacity; st.owner = this.me; }
    }
  }
  applyContracts(ev) {
    const live = new Map();
    for (const c of ev.contracts ?? []) {
      const meta = this.localContractMeta.get(c.contractId) ?? {};
      live.set(c.contractId, { ...c, submittedTick: meta.submittedTick ?? (c.endTick - c.durationTicks) });
    }
    for (const id of ev.expired ?? []) this.terminal.add(id);
    for (const id of ev.cancelled ?? []) this.terminal.add(id);
    this.contracts = live;
  }

  resolveStoreId(storeName, zoneNames) {
    const cands = [...this.stores.values()].filter(s => s.name === storeName);
    if (cands.length <= 1) return cands[0]?.id ?? null;
    const want = [...(zoneNames ?? [])].sort().join('|');
    const exact = cands.filter(s => s.zoneIds.map(z => this.zones.get(z)?.name).sort().join('|') === want);
    return exact.length === 1 ? exact[0].id : null; // ambiguous -> caller refreshes /game/state
  }

  myStoreIds() { return [...this.stores.values()].filter(s => s.owner === this.me).map(s => s.id); }
  ownedInZone(zid) { const z = this.zones.get(zid); return z ? z.storeIds.filter(id => this.stores.get(id)?.owner) : []; }
  ownedCountByTeam() {
    const m = new Map();
    for (const s of this.stores.values()) if (s.owner) m.set(s.owner, (m.get(s.owner) ?? 0) + 1);
    return m;
  }
  rivals() { return [...this.leaderboard.values()].filter(e => e.teamName !== this.me); }
}
