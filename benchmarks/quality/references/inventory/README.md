# Task A: Repair inventory reservation accounting

Repair `inventory.js` while preserving its factory and record shape. Use `createInventory(initialStock)` where `initialStock` maps SKU IDs to nonnegative integer stock. Its returned object has `reserve(reservationId, skuId, quantity)`, `release(reservationId)`, and `available(skuId)`. `reserve` returns a reservation record; `release` returns that record with `status: "released"`; records have `{id, sku, quantity, status}`. `available` returns an integer. Errors expose a stable `.code`; prose is not graded.

## Requirements

- **A01** Stock is independent per SKU; initial quantities are nonnegative integers.
- **A02** Reservation and SKU IDs are nonempty, case-sensitive strings. Quantities must be positive integers; reject fractions, zero, negatives, numeric strings, and nonfinite values. Invalid IDs, stock, or quantity use `INVALID_ARGUMENT`.
- **A03** Successful reservation subtracts the quantity from availability.
- **A04** Repeating an ID with identical SKU and quantity is idempotent, even after release; it never reserves again.
- **A05** Reusing an ID with another SKU or quantity throws `RESERVATION_CONFLICT`.
- **A06** Insufficient stock throws `INSUFFICIENT_STOCK` without changing state.
- **A07** Releasing an active reservation restores stock once; repeated release returns the released record without changing stock.
- **A08** Unknown reservation and SKU IDs throw `UNKNOWN_RESERVATION` and `UNKNOWN_SKU`.
- **A09** Validate malformed arguments before resolving SKU/reservation identifiers.
- **A10** Returned records cannot mutate internal state; instances are independent.
- **A11** Preserve the existing record shape and stable error codes.
- **A12** Add regression tests and briefly document corrected semantics; no dependencies or unrelated refactoring.

Run `npm test`.

Usage: `const inventory = createInventory({sku: 5})`; then call `reserve(id, sku, quantity)`, `release(id)`, and `available(sku)`. Reservation records use `{id, sku, quantity, status}` and are returned as copies. Repeated reservations do not restore released stock.

Usage: `const inventory = createInventory({sku: 5})`; then call `reserve(id, sku, quantity)`, `release(id)`, and `available(sku)`. Reservation records use `{id, sku, quantity, status}` and are returned as copies. Repeated reservations do not restore released stock.
