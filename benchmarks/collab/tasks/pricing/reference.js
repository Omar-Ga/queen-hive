const RATES = { food: 0, general: 20, book: 5 };
const halfUp = (num, den) => Math.floor((2 * num + den) / (2 * den));
function halfEven(num, den) {
  const q = Math.floor(num / den), r = num - q * den;
  if (2 * r > den) return q + 1;
  if (2 * r < den) return q;
  return q % 2 === 0 ? q : q + 1;
}
export function priceOrder(order) {
  const items = order.items || [];
  const cp = order.couponPercent;
  if (cp !== undefined && cp !== null && (!Number.isInteger(cp) || cp < 0 || cp > 100)) throw new RangeError('couponPercent');
  const lines = items.map((item) => {
    if (!Number.isInteger(item.qty) || item.qty < 1) throw new RangeError('qty');
    if (!Number.isInteger(item.unitCents) || item.unitCents < 0) throw new RangeError('unitCents');
    if (!Object.hasOwn(RATES, item.category)) throw new RangeError('category');
    const gross = item.qty * item.unitCents;
    const pct = item.qty >= 50 ? 15 : item.qty >= 10 ? 10 : 0;
    const discount = halfUp(gross * pct, 100);
    return { sku: item.sku, gross, discount, couponShare: 0, taxable: 0, tax: 0, net: gross - discount, eligible: !item.noCoupon, category: item.category };
  });
  const eligible = lines.filter((l) => l.eligible);
  const base = eligible.reduce((s, l) => s + l.net, 0);
  let couponTotal = halfUp(base * (cp || 0), 100);
  if (order.couponMaxCents !== undefined && order.couponMaxCents !== null) couponTotal = Math.min(couponTotal, order.couponMaxCents);
  if (base > 0 && couponTotal > 0) {
    const parts = eligible.map((l, i) => ({ l, i, floor: Math.floor(l.net * couponTotal / base), rem: (l.net * couponTotal) % base }));
    let left = couponTotal - parts.reduce((s, p) => s + p.floor, 0);
    for (const p of parts) p.l.couponShare = p.floor;
    for (const p of [...parts].sort((a, b) => b.rem - a.rem || a.i - b.i)) { if (left <= 0) break; p.l.couponShare += 1; left--; }
  }
  let subtotal = 0, tax = 0;
  for (const l of lines) {
    l.taxable = l.net - l.couponShare;
    l.tax = halfEven(l.taxable * RATES[l.category], 100);
    subtotal += l.taxable; tax += l.tax;
  }
  const sh = order.shipping || { flatCents: 0, freeOverCents: 0 };
  const shipping = lines.length === 0 || subtotal >= sh.freeOverCents ? 0 : sh.flatCents;
  const shippingTax = lines.every((l) => l.category === 'food') ? 0 : halfEven(shipping * 20, 100);
  tax += shippingTax;
  return { lines: lines.map(({ sku, gross, discount, couponShare, taxable, tax }) => ({ sku, gross, discount, couponShare, taxable, tax })), subtotal, shipping, shippingTax, tax, total: subtotal + shipping + tax };
}
