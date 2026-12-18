import { DomainError } from '../shared/errors.mjs';

const positive = value => Number.isSafeInteger(value) && value > 0;
const baseFor = unit => ['箱', '瓶'].includes(unit) ? '瓶' : unit === '条' ? '条' : null;
const keyFor = (customerId, skuId, baseUnit) => JSON.stringify([customerId, skuId, baseUnit]);
const error = (code, message, details) => { throw new DomainError(code, message, 409, details); };
const countsTowardPaidReturns = (order, line) => line.priceCents !== 0 || order.returnBasis === 'CUSTOMER_HISTORY';

// Only an exact frozen revision/line is evidence. Never consult current masters,
// quotation fallbacks, another revision, or the original sale's mutable contents.
export function frozenPackagingIn(state, order, line) {
  if (line.bottlesPerCase != null) return positive(line.bottlesPerCase) ? line.bottlesPerCase : null;
  const sourceId = order.type === 'RETURN' ? order.sourceOrderId : order.id;
  const revision = order.type === 'RETURN' ? (line.sourceRevision ?? order.sourceRevision) : order.revision;
  const lineId = order.type === 'RETURN' ? line.sourceLineId : line.lineId;
  if (!sourceId || !positive(revision) || !lineId) return null;
  const source = state.orders.find(row => row.id === sourceId && row.type === 'SALE');
  const snapshots = source?.revisions?.filter(row => row.revision === revision && row.type === 'SALE'
    && row.id === sourceId && row.customerId === order.customerId) ?? [];
  if (snapshots.length !== 1) return null;
  const rows = snapshots[0].items?.filter(row => row.lineId === lineId && row.skuId === line.skuId && row.unit === line.unit) ?? [];
  return rows.length === 1 && positive(rows[0].bottlesPerCase) ? rows[0].bottlesPerCase : null;
}

function measure(state, order, line) {
  if (!positive(line.quantity)) return { reason: 'INVALID_QUANTITY' };
  if (line.unit === '瓶' || line.unit === '条') return { amount: BigInt(line.quantity) };
  if (line.unit !== '箱') return { reason: 'UNSUPPORTED_UNIT' };
  const packaging = frozenPackagingIn(state, order, line);
  return packaging === null ? { reason: 'FROZEN_PACKAGING_MISSING' }
    : { amount: BigInt(line.quantity) * BigInt(packaging) };
}

function balance(state, customerId, skuId, baseUnit) {
  let purchased = 0n, returned = 0n;
  const warnings = [], blockers = [];
  // orders contains the current effective sale revision. Summing revisions or
  // SALE events would count corrected purchases more than once.
  for (const order of state.orders) {
    if (order.customerId !== customerId || !['SALE', 'RETURN'].includes(order.type)) continue;
    if (!Array.isArray(order.items)) {
      blockers.push({ orderId: order.id, revision: order.revision, reason: 'INVALID_ITEMS' });
      continue;
    }
    for (const line of order.items) {
      if (line.skuId !== skuId || !countsTowardPaidReturns(order, line) || (baseFor(line.unit) && baseFor(line.unit) !== baseUnit)) continue;
      const measured = measure(state, order, line);
      if (measured.amount === undefined) {
        const issue = { orderId: order.id, revision: order.revision, lineId: line.lineId ?? null,
          type: order.type, unit: line.unit, reason: measured.reason };
        // An unmeasurable purchase is not credit. An unmeasurable return can
        // hide arbitrarily large consumption and therefore closes the bucket.
        if (order.type === 'SALE') warnings.push(issue); else blockers.push(issue);
      } else if (order.type === 'SALE') purchased += measured.amount;
      else returned += measured.amount;
    }
  }
  return { purchased, returned, warnings, blockers };
}

export function returnQuantityIn(state, input) {
  const { customerId, skuId, unit } = input ?? {};
  const baseUnit = baseFor(unit);
  if (!baseUnit || !state.customers.some(row => row.id === customerId) || !state.products.some(row => row.id === skuId)) {
    throw new DomainError('INVALID_MASTER', '客户、商品或退货数量单位无效');
  }
  const value = balance(state, customerId, skuId, baseUnit);
  const canSave = value.blockers.length === 0 && value.purchased >= value.returned;
  return { customerId, skuId, unit, baseUnit, canSave,
    purchasedQuantity: String(value.purchased), returnedQuantity: String(value.returned),
    availableQuantity: String(value.purchased > value.returned ? value.purchased - value.returned : 0n),
    warnings: value.warnings, blockers: value.blockers,
    ...(!canSave ? { code: value.blockers.length ? 'RETURN_QUANTITY_HISTORY_UNVERIFIABLE' : 'RETURN_OVER_LIMIT' } : {}) };
}

export function validateReturnQuantityIn(state, customerId, items, source = {}) {
  const requested = new Map();
  for (const line of items) {
    const baseUnit = baseFor(line.unit);
    const measured = measure(state, { ...source, type: 'RETURN', customerId }, line);
    if (!baseUnit || measured.amount === undefined) error('RETURN_QUANTITY_HISTORY_UNVERIFIABLE',
      '退货缺少可信数量或冻结包装，不能核定可退额度。', { customerId, skuId: line.skuId, lineId: line.lineId, reason: measured.reason });
    const key = keyFor(customerId, line.skuId, baseUnit);
    const row = requested.get(key) ?? { skuId: line.skuId, unit: line.unit, amount: 0n };
    row.amount += measured.amount; requested.set(key, row);
  }
  for (const row of requested.values()) {
    const status = returnQuantityIn(state, { customerId, skuId: row.skuId, unit: row.unit });
    if (status.blockers.length) error('RETURN_QUANTITY_HISTORY_UNVERIFIABLE',
      '历史退货缺少可信冻结包装，暂不能核定该商品的可退额度。', status);
    if (BigInt(status.returnedQuantity) + row.amount > BigInt(status.purchasedQuantity)) {
      error('RETURN_OVER_LIMIT', '累计退货超过该客户此商品累计已购减已退数量。',
        { ...status, requestedQuantity: String(row.amount) });
    }
  }
}

export function validateCorrectionQuantityIn(state, old, next) {
  const affected = new Map();
  for (const order of [old, next]) for (const line of order.items) {
    const baseUnit = baseFor(line.unit);
    if (baseUnit) affected.set(keyFor(order.customerId, line.skuId, baseUnit),
      { customerId: order.customerId, skuId: line.skuId, unit: line.unit, baseUnit });
  }
  const proposed = { ...state, orders: state.orders.map(order => order.id === old.id ? next : order) };
  for (const input of affected.values()) {
    const hasReturns = state.orders.some(order => order.type === 'RETURN' && order.customerId === input.customerId
      && order.items?.some(line => line.skuId === input.skuId && countsTowardPaidReturns(order, line)
        && (!baseFor(line.unit) || baseFor(line.unit) === input.baseUnit)));
    if (!hasReturns) continue;
    const before = returnQuantityIn(state, input);
    const status = returnQuantityIn(proposed, input);
    // Existing history problems must not freeze unrelated price/note edits or
    // prevent an increase that progressively repairs an already negative balance.
    // Unknown old cases still cannot be removed/reduced by treating them as zero.
    const uncertainReduction = old.customerId === input.customerId && old.items.some(line => {
      if (line.skuId !== input.skuId || !countsTowardPaidReturns(old, line) || baseFor(line.unit) !== input.baseUnit
        || measure(state, old, line).amount !== undefined) return false;
      const replacement = next.customerId === old.customerId && next.items.find(row => row.lineId === line.lineId
        && row.skuId === line.skuId && row.unit === line.unit);
      return !replacement || !positive(line.quantity) || !positive(replacement.quantity)
        || !countsTowardPaidReturns(next, replacement) || replacement.quantity < line.quantity || replacement.bottlesPerCase !== line.bottlesPerCase;
    });
    const reducesProvenPurchases = BigInt(status.purchasedQuantity) < BigInt(before.purchasedQuantity);
    if ((reducesProvenPurchases || uncertainReduction) && (!status.canSave || uncertainReduction)) error('RETURN_CORRECTION_QUANTITY_CONFLICT',
      '更正后已购数量不足以覆盖已退数量，或历史退货包装无法核定；原订单保持。',
      { ...status, correctedOrderId: old.id, previousPurchasedQuantity: before.purchasedQuantity,
        ...(uncertainReduction ? { reason: 'UNKNOWN_PURCHASE_REDUCED' } : {}) });
  }
}
