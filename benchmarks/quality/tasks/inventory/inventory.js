export function createInventory(initialStock = {}) {
  const stock = { ...initialStock };
  const reservations = new Map();
  return {
    reserve(id, sku, quantity) {
      const prior = reservations.get(id);
      if (prior) {
        stock[sku] -= quantity;
        if (prior.sku !== sku || prior.quantity !== quantity) throw Object.assign(new Error('conflict'), { code: 'RESERVATION_CONFLICT' });
        return prior;
      }
      stock[sku] -= quantity;
      const record = { id, sku, quantity, status: 'active' };
      reservations.set(id, record);
      return record;
    },
    release(id) {
      const record = reservations.get(id);
      if (!record) throw Object.assign(new Error('unknown'), { code: 'UNKNOWN_RESERVATION' });
      stock[record.sku] += record.quantity;
      record.status = 'released';
      return record;
    },
    available(sku) { return stock[sku]; },
  };
}
