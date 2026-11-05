import { rng, pick, int } from '../../lib.mjs';
import { priceOrder } from './reference.js';

export const fn = 'priceOrder';
const cats = ['food', 'general', 'book'];
function randomOrder(r) {
  const n = int(r, 0, 5);
  const items = Array.from({ length: n }, (_, i) => ({ sku: 'S' + i, qty: pick(r, [1, 2, 3, 7, 9, 10, 11, 25, 49, 50, 51, 120]), unitCents: pick(r, [0, 1, 5, 99, 125, 333, 1999, 2505, 10001]), category: pick(r, cats), ...(r() < 0.25 ? { noCoupon: true } : {}) }));
  const order = { items, shipping: { flatCents: pick(r, [0, 399, 495, 1000]), freeOverCents: pick(r, [0, 1000, 5000, 20000, 100000]) } };
  if (r() < 0.7) order.couponPercent = pick(r, [0, 5, 10, 15, 33, 50, 100]);
  if (r() < 0.4) order.couponMaxCents = pick(r, [0, 100, 777, 5000]);
  return order;
}
const fixed = [
  { items: [{ sku: 'a', qty: 1, unitCents: 1005, category: 'general' }], shipping: { flatCents: 500, freeOverCents: 5000 } },
  { items: [{ sku: 'a', qty: 3, unitCents: 1, category: 'book' }, { sku: 'b', qty: 3, unitCents: 1, category: 'book' }, { sku: 'c', qty: 3, unitCents: 1, category: 'book' }], couponPercent: 100, couponMaxCents: 2, shipping: { flatCents: 0, freeOverCents: 0 } },
  { items: [{ sku: 'a', qty: 1, unitCents: 25, category: 'general' }, { sku: 'b', qty: 1, unitCents: 75, category: 'book' }, { sku: 'c', qty: 1, unitCents: 10, category: 'food' }], shipping: { flatCents: 10, freeOverCents: 1000 } },
  { items: [{ sku: 'a', qty: 10, unitCents: 105, category: 'food' }], couponPercent: 50, shipping: { flatCents: 400, freeOverCents: 100000 } },
  { items: [], shipping: { flatCents: 400, freeOverCents: 100 } },
  { items: [{ sku: 'a', qty: 0, unitCents: 1, category: 'food' }], shipping: { flatCents: 0, freeOverCents: 0 } },
  { items: [{ sku: 'a', qty: 1, unitCents: 1, category: 'toy' }], shipping: { flatCents: 0, freeOverCents: 0 } },
  { items: [{ sku: 'a', qty: 1, unitCents: 1, category: 'food' }], couponPercent: 101, shipping: { flatCents: 0, freeOverCents: 0 } },
  { items: [{ sku: 'a', qty: 1, unitCents: 1.5, category: 'food' }], shipping: { flatCents: 0, freeOverCents: 0 } },
  { items: [{ sku: 'a', qty: 50, unitCents: 7, category: 'general', noCoupon: true }, { sku: 'b', qty: 11, unitCents: 13, category: 'book' }], couponPercent: 15, couponMaxCents: 9, shipping: { flatCents: 499, freeOverCents: 400 } },
];
function toCase(order) { try { return { args: [order], expect: priceOrder(order) }; } catch { return { args: [order], throws: true }; } }

// visible: what workers get as examples; hidden: what scores them.
export function build() {
  const r = rng(20261104);
  const hidden = [...fixed, ...Array.from({ length: 150 }, () => randomOrder(r))].map(toCase);
  return { visible: [fixed[0], fixed[3], fixed[4], fixed[5]].map(toCase), hidden: { fn, list: hidden } };
}
