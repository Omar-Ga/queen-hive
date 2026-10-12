function fail(code) { throw Object.assign(new Error(code), { code }); }
function validId(value) { return typeof value === 'string' && value.length > 0; }
export function createInventory(initialStock = {}) {
  if (!initialStock || typeof initialStock !== 'object' || Array.isArray(initialStock)) fail('INVALID_ARGUMENT');
  const stock = new Map();
  for (const [sku, quantity] of Object.entries(initialStock)) {
    if (!validId(sku) || !Number.isInteger(quantity) || quantity < 0) fail('INVALID_ARGUMENT');
    stock.set(sku, quantity);
  }
  const reservations = new Map();
  return {
    reserve(id, sku, quantity) {
      if (!validId(id) || !validId(sku) || !Number.isInteger(quantity) || quantity <= 0) fail('INVALID_ARGUMENT');
      const prior = reservations.get(id);
      if (prior) {
        if (prior.sku !== sku || prior.quantity !== quantity) fail('RESERVATION_CONFLICT');
        return { ...prior };
      }
      if (!stock.has(sku)) fail('UNKNOWN_SKU');
      if (stock.get(sku) < quantity) fail('INSUFFICIENT_STOCK');
      stock.set(sku, stock.get(sku) - quantity);
      const record = { id, sku, quantity, status: 'active' };
      reservations.set(id, record);
      return { ...record };
    },
    release(id) {
      if (!validId(id)) fail('INVALID_ARGUMENT');
      const record = reservations.get(id);
      if (!record) fail('UNKNOWN_RESERVATION');
      if (record.status === 'active') {
        stock.set(record.sku, stock.get(record.sku) + record.quantity);
        record.status = 'released';
      }
      return { ...record };
    },
    available(sku) {
      if (!validId(sku)) fail('INVALID_ARGUMENT');
      if (!stock.has(sku)) fail('UNKNOWN_SKU');
      return stock.get(sku);
    },
  };
}
