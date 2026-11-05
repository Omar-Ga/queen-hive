# priceOrder(order)

Export `priceOrder` from `solution.js` (ES module, no dependencies). All money is integer cents.

Input: `{ items: [{ sku, qty, unitCents, category, noCoupon? }], couponPercent?, couponMaxCents?, shipping: { flatCents, freeOverCents } }`
`category` is `"food"`, `"general"` or `"book"`.

Rules, applied in this order:

1. **Gross.** `gross = qty * unitCents` per line.
2. **Volume discount** per line: `qty >= 50` gives 15%, `qty >= 10` gives 10%, otherwise 0%.
   `discount = round-half-up(gross * pct / 100)`.
3. **Coupon.** Lines with `noCoupon: true` are not eligible. `eligible` = sum of `(gross - discount)` over eligible lines.
   `couponTotal = min(round-half-up(eligible * couponPercent / 100), couponMaxCents)`; a missing `couponPercent` means 0 and a missing `couponMaxCents` means no cap.
   Share `couponTotal` across the eligible lines in proportion to each line's `(gross - discount)` by the **largest remainder** method: every line gets the floor of its exact share, then the leftover cents go one each to the lines with the largest fractional remainders, ties going to the earlier line.
4. **Taxable** per line = `gross - discount - couponShare`.
5. **Tax** per line = `round-half-even(taxable * rate / 100)` with rate 0 for `food`, 20 for `general`, 5 for `book`. "Half-even" rounds an exact `.5` to the nearest even cent.
6. **Subtotal** = sum of taxable. **Shipping**: 0 if there are no items or `subtotal >= freeOverCents`, otherwise `flatCents`.
   Shipping is taxed at 20% (half-even) unless every item is `food`, in which case its tax is 0.
7. **Totals**: `tax` = sum of line tax + `shippingTax`; `total = subtotal + shipping + tax`.

Return `{ lines: [{ sku, gross, discount, couponShare, taxable, tax }], subtotal, shipping, shippingTax, tax, total }`. Lines keep their input order; `couponShare` is 0 for ineligible lines.

Throw a `RangeError` when: `qty` is not an integer >= 1; `unitCents` is not an integer >= 0; `couponPercent` is present but not an integer in 0..100; `category` is unknown.
