// V0 - startup self-test of the economic model against reference cases.
// If any check fails, the bot refuses to start (a wrong model is worse than no model).
import { allocateStock, fulfillmentDelta, refund, willingFrom, maxDuration, shopTick } from '../model/econ.mjs';

const P = { dpc: 1.5, target: 0.8, reward: 0.02, penalty: 0.05, rds: 0.05, minR: 0.5, maxR: 5.0 };

export function selfTest() {
  const fails = [];
  const eq = (name, got, want, tol = 0) => { if (!(Math.abs(got - want) <= tol)) fails.push(`${name}: got ${got}, want ${want}`); };
  // allocation example: 7 units, demands 40/60 -> 3/4
  const a = allocateStock(7, [40, 60]); eq('alloc[0]', a[0], 3); eq('alloc[1]', a[1], 4);
  // fulfillment table
  eq('f100', fulfillmentDelta(100, 100, P), 0.004, 1e-12);
  eq('f90', fulfillmentDelta(100, 90, P), 0.002, 1e-12);
  eq('f50', fulfillmentDelta(100, 50, P), -0.015, 1e-12);
  eq('f0', fulfillmentDelta(100, 0, P), -0.04, 1e-12);
  eq('f-none', fulfillmentDelta(0, 0, P), 0);
  // willing demand example: round(150 * (1 - 20/60)) = 100, (1-40/60) = 50
  eq('willA', willingFrom(150, 20, 60), 100); eq('willB', willingFrom(150, 40, 60), 50);
  // refund examples: ACTIVE started 11, duration 5, now 13 -> 3 ticks left -> 1200
  eq('refund', refund({ offeredPrice: 50, quantityPerTick: 10, durationTicks: 5, startTick: 11, endTick: 15 }, 13, 20), 1200);
  eq('refundQueuedExpired', refund({ offeredPrice: 50, quantityPerTick: 10, durationTicks: 5, startTick: null, endTick: 15 }, 15, 20), 0);
  eq('dmax', maxDuration(50, 0.1), 5); eq('dmax500', maxDuration(500, 0.1), 50); eq('dmax5', maxDuration(5, 0.1), 1);
  // worked rating example: 200 customers, two stores at 3.0, prices 20/40, stock 80/50 -> 3.013889 / 2.981778
  const stores = new Map([[1, { owned: true, rating: 3, price: 20, stock: 80 }], [2, { owned: true, rating: 3, price: 40, stock: 50 }]]);
  shopTick({ zones: [{ id: 1, population: 200, storeIds: [1, 2] }], stores, R: 60, p: P });
  eq('ratingA', stores.get(1).rating, 3.013889, 1e-6); eq('ratingB', stores.get(2).rating, 2.981778, 1e-6);
  return fails;
}
