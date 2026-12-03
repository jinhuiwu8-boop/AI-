import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';
import { createEmptyState } from '../shared/store.mjs';

const SCOPE = 'REAL_CUSTOMER_SOURCE_TEST';
const DEFAULT_WORKSPACE = 'real-customer-test-w18-v1';
const UNITS = ['箱', '瓶', '条'];
const clone = value => structuredClone(value);
const fail = (code, message, status = 400) => { throw new DomainError(code, message, status); };
const canonical = value => JSON.stringify(value, function (key, item) {
  return item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item;
});
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const priceKey = (customerId, skuId, unit) => JSON.stringify([customerId, skuId, unit]);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
function text(value, maximum, required = true) {
  if (typeof value !== 'string' || value.length > maximum || (required && !value.trim())) fail('TEST_SOURCE_INVALID', '测试来源资料字段无效');
  return value.trim();
}
function instance(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{8,100}$/.test(value)) fail('TEST_SOURCE_INVALID', '测试来源实例无效');
  return value;
}
function workspace(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{8,100}$/.test(value)) fail('TEST_WORKSPACE_INVALID', '测试工作区标记无效', 409);
  return value;
}
function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) fail('TEST_SOURCE_INVALID', '测试资料读取时间无效');
  return value;
}
function bound(state, expected = {}) {
  const value = state?.testWorkbench;
  if (state?.uiScope !== SCOPE || value?.scope !== SCOPE || value.workspaceId !== workspace(value.workspaceId)
      || value.cloudInstanceId !== instance(value.cloudInstanceId)
      || !/^[a-f0-9]{64}$/.test(value.snapshotHash ?? '') || !object(value.counts)
      || ['customers', 'products', 'referencePrices'].some(key => !Number.isSafeInteger(value.counts[key]) || value.counts[key] < 0)
      || (expected.workspaceId != null && value.workspaceId !== expected.workspaceId)
      || (expected.instanceId != null && value.cloudInstanceId !== expected.instanceId)) {
    fail('TEST_WORKSPACE_MISMATCH', '当前数据不是绑定的真实客户测试工作区', 409);
  }
  timestamp(value.fetchedAt);
  return value;
}

/** Accept only a completely fetched cloud snapshot; no network or business writes. */
export function prepareTestProjection(snapshot) {
  if (!object(snapshot) || !Array.isArray(snapshot.customers) || !Array.isArray(snapshot.priceRows)
      || snapshot.customers.length > 10000 || snapshot.priceRows.length > 100000) fail('TEST_SOURCE_INVALID', '完整客户来源快照无效');
  const instanceId = instance(snapshot.instanceId), fetchedAt = timestamp(snapshot.fetchedAt);
  const cloudCustomers = new Map(), skuProducts = new Map(), seenPrices = new Set();
  const customers = snapshot.customers.map(row => {
    if (!object(row)) fail('TEST_SOURCE_INVALID', '客户来源无效');
    const cloudCustomerId = text(row.id, 200), name = text(row.name, 200);
    if (cloudCustomers.has(cloudCustomerId)) fail('TEST_SOURCE_CONFLICT', '来源客户编号重复', 409);
    if (!Array.isArray(row.aliases ?? []) || (row.aliases ?? []).length > 100) fail('TEST_SOURCE_INVALID', '客户别名无效');
    if (row.version != null && !/^[1-9][0-9]{0,15}$/.test(String(row.version))) fail('TEST_SOURCE_INVALID', '客户来源版本无效');
    const address = text(row.address ?? '', 500, false);
    const customer = { id: `TC-${hash([instanceId, cloudCustomerId]).slice(0, 32)}`, cloudCustomerId,
      sourceCloudInstanceId: instanceId, name, address, contact: text(row.contact ?? '', 100, false),
      phone: text(row.phone ?? '', 100, false), aliases: [...new Set((row.aliases ?? []).map(value => text(value, 200)))],
      version: String(row.version ?? 1), missingFields: address ? [] : ['address'] };
    cloudCustomers.set(cloudCustomerId, customer);
    return customer;
  }).sort((a, b) => a.id.localeCompare(b.id));
  const rawCustomers = [...snapshot.customers].sort((a, b) => a.id.localeCompare(b.id));
  const rawPrices = [...snapshot.priceRows].sort((a, b) => canonical([a?.customerId, a?.sku, a?.unit]).localeCompare(canonical([b?.customerId, b?.sku, b?.unit])));
  const snapshotHash = hash({ instanceId, customers: rawCustomers, priceRows: rawPrices });
  const referencePrices = {};
  for (const row of snapshot.priceRows) {
    if (!object(row)) fail('TEST_SOURCE_INVALID', '客户价格来源无效');
    const cloudCustomerId = text(row.customerId, 200), customer = cloudCustomers.get(cloudCustomerId);
    const sku = text(row.sku, 200), productCode = text(row.productCode, 200), name = text(row.productName, 200);
    if (!customer || !UNITS.includes(row.unit) || !positive(row.priceCents)
        || row.bottlesPerCase != null || row.effectiveAt != null) fail('TEST_SOURCE_INVALID', '来源价格、单位或未确认字段无效');
    const rawKey = canonical([cloudCustomerId, sku, row.unit]);
    if (seenPrices.has(rawKey)) fail('TEST_SOURCE_CONFLICT', '客户来源价格键重复，不能合并不明来源', 409);
    seenPrices.add(rawKey);
    let product = skuProducts.get(sku);
    if (product && (product.name !== name || product.productCode !== productCode)) fail('TEST_SOURCE_CONFLICT', '同SKU存在不同商品名称或编码', 409);
    if (!product) {
      product = { id: `TS-${hash([instanceId, sku, productCode]).slice(0, 32)}`, name, productCode,
        sourceSku: sku, sourceCloudInstanceId: instanceId, units: [], sourceUnits: [],
        bottlesPerCase: null, sourceBottlesPerCase: null, testPackaging: null };
      skuProducts.set(sku, product);
    }
    if (!product.sourceUnits.includes(row.unit)) product.sourceUnits.push(row.unit);
    const referenceHash = hash({ instanceId, row });
    const sourceReference = { cloudInstanceId: instanceId, cloudCustomerId, sourceSku: sku, unit: row.unit,
      priceCents: row.priceCents, effectiveAt: null, fetchedAt, snapshotHash, referenceHash };
    const key = priceKey(customer.id, product.id, row.unit);
    referencePrices[key] = { customerId: customer.id, skuId: product.id, unit: row.unit, priceCents: row.priceCents,
      version: `reference:${referenceHash}`, source: 'IMPORTED_REFERENCE', restorePriceCents: null, sourceReference };
  }
  const products = [...skuProducts.values()].map(product => {
    product.sourceUnits.sort((a, b) => UNITS.indexOf(a) - UNITS.indexOf(b));
    product.units = [...product.sourceUnits];
    product.version = `source:${hash([instanceId, product.sourceSku, product.productCode, product.name, product.sourceUnits])}`;
    return product;
  }).sort((a, b) => a.id.localeCompare(b.id));
  return { instanceId, fetchedAt, snapshotHash, customers, products, referencePrices,
    counts: { customers: customers.length, products: products.length, referencePrices: Object.keys(referencePrices).length } };
}

function verifyProjection(projection) {
  if (!object(projection) || !/^[a-f0-9]{64}$/.test(projection.snapshotHash ?? '') || !Array.isArray(projection.customers)
      || !Array.isArray(projection.products) || !object(projection.referencePrices)) fail('TEST_SOURCE_INVALID', '测试投影无效');
  instance(projection.instanceId); timestamp(projection.fetchedAt);
}

export function createTestWorkspaceState(projection, { workspaceId = DEFAULT_WORKSPACE } = {}) {
  verifyProjection(projection); workspace(workspaceId);
  const state = createEmptyState();
  state.uiScope = SCOPE;
  state.testWorkbench = { scope: SCOPE, workspaceId, cloudInstanceId: projection.instanceId,
    snapshotHash: projection.snapshotHash, fetchedAt: projection.fetchedAt, counts: clone(projection.counts) };
  state.customers = clone(projection.customers);
  state.products = clone(projection.products);
  state.prices = clone(projection.referencePrices);
  state.testSourcePrices = clone(projection.referencePrices);
  state.testPackagingEvents = [];
  return state;
}

export function testWorkbenchView(state) {
  const value = bound(state);
  return { enabled: true, scope: SCOPE, workspaceId: value.workspaceId, cloudInstanceId: value.cloudInstanceId,
    snapshotHash: value.snapshotHash, fetchedAt: value.fetchedAt, counts: clone(value.counts), paperMode: 'PREPARE_ONLY' };
}

export function applyTestProjection(store, projection, { operationId } = {}) {
  verifyProjection(projection);
  if (operationId != null) text(operationId, 200);
  return store.transact(state => {
    const binding = bound(state, { instanceId: projection.instanceId });
    const signature = hash({ type: 'APPLY_TEST_PROJECTION', workspaceId: binding.workspaceId, instanceId: projection.instanceId, operationId });
    const old = operationId != null && Object.hasOwn(state.operations, operationId) && state.operations[operationId];
    if (old) {
      if (old.signature !== signature) fail('IDEMPOTENCY_CONFLICT', '同操作ID已用于其他操作', 409);
      return clone(old.result);
    }
    const applied = binding.snapshotHash !== projection.snapshotHash;
    const priorProducts = new Map(state.products.map(row => [row.id, row]));
    state.customers = clone(projection.customers);
    const refreshed = projection.products.map(row => {
      const previous = priorProducts.get(row.id);
      if (!previous?.testPackaging) return clone(row);
      return { ...clone(row), units: row.sourceUnits.includes('条') ? [...row.sourceUnits] : ['箱', '瓶'],
        bottlesPerCase: previous.bottlesPerCase, testPackaging: clone(previous.testPackaging), version: previous.version };
    });
    // Retain human supplements and the masters referenced by existing test records.
    const nextIds = new Set(refreshed.map(row => row.id));
    for (const previous of state.products) if (!nextIds.has(previous.id)
        && (previous.testPackaging || state.orders.some(order => order.items?.some(item => item.skuId === previous.id))
          || Object.values(state.prices).some(row => row.skuId === previous.id && row.source !== 'IMPORTED_REFERENCE'))) refreshed.push(clone(previous));
    state.products = refreshed;
    for (const [key, entry] of Object.entries(state.prices)) if (entry.source === 'IMPORTED_REFERENCE' && !Object.hasOwn(projection.referencePrices, key)) delete state.prices[key];
    for (const [key, entry] of Object.entries(projection.referencePrices)) if (!Object.hasOwn(state.prices, key) || state.prices[key].source === 'IMPORTED_REFERENCE') state.prices[key] = clone(entry);
    state.testSourcePrices = clone(projection.referencePrices);
    Object.assign(state.testWorkbench, { snapshotHash: projection.snapshotHash, fetchedAt: projection.fetchedAt, counts: clone(projection.counts) });
    const result = { testWorkbench: testWorkbenchView(state), applied };
    if (operationId != null) Object.defineProperty(state.operations, operationId, { enumerable: true, configurable: true, writable: true, value: { signature, result: clone(result) } });
    return result;
  });
}

export function createTestBusinessPolicy({ workspaceId = DEFAULT_WORKSPACE, instanceId } = {}) {
  workspace(workspaceId); instance(instanceId);
  const check = state => bound(state, { workspaceId, instanceId });
  const metadata = state => { check(state); return { testOnly: true, testWorkspaceId: workspaceId, sourceCloudInstanceId: instanceId }; };
  return Object.freeze({
    orderMetadata: metadata,
    freezePackaging({ state, product, unit, prior }) {
      check(state);
      if (prior) return Object.fromEntries(['bottlesPerCase', 'productVersion', 'packagingSource'].filter(key => Object.hasOwn(prior, key)).map(key => [key, clone(prior[key])]));
      const sourceProduct = product.sourceCloudInstanceId === instanceId && Array.isArray(product.sourceUnits);
      if (positive(product.bottlesPerCase)) return { bottlesPerCase: product.bottlesPerCase, productVersion: String(product.version ?? 1), ...(sourceProduct ? { packagingSource: 'TEST_MANUAL' } : {}) };
      if (sourceProduct && product.bottlesPerCase === null && product.sourceUnits.includes(unit)) return { bottlesPerCase: null, productVersion: String(product.version), packagingSource: 'SOURCE_UNKNOWN' };
      fail('TEST_PACKAGING_REQUIRED', '请先补齐测试包装，不能猜测每箱瓶数');
    },
    lineMetadata({ state, product, item, quote, prior }) {
      check(state);
      if (prior?.priceSource?.customerId === quote.customerId && prior.unit === item.unit && prior.priceCents === item.priceCents) {
        return { priceSource: clone(prior.priceSource), sourceReference: clone(prior.sourceReference ?? null) };
      }
      return { priceSource: { ...clone(quote), appliedPriceCents: item.priceCents, manualPrice: item.manualPrice === true, testOnly: true },
        sourceReference: clone(quote.sourceReference ?? null) };
    },
  });
}

export function saveTestPackaging(store, input, { now = () => new Date().toISOString(), actor } = {}) {
  if (actor?.role !== 'boss' || actor.active !== true) fail('FORBIDDEN', '仅当前授权老板可补齐测试包装', 403);
  if (!object(input) || Object.keys(input).some(key => !['operationId', 'skuId', 'expectedVersion', 'bottlesPerCase'].includes(key))) fail('INVALID_INPUT', '测试包装参数无效');
  if (typeof input.operationId !== 'string' || !input.operationId.trim() || input.operationId.length > 200) fail('OPERATION_REQUIRED', '缺少有效操作ID');
  if (typeof input.skuId !== 'string' || !input.skuId.trim() || typeof input.expectedVersion !== 'string' || !positive(input.bottlesPerCase)) fail('INVALID_MASTER', '测试包装须为正整数并携带商品版本');
  return store.transact(state => {
    const binding = bound(state);
    const signature = hash({ type: 'SAVE_TEST_PACKAGING', input, actorId: actor.id ?? 'boss', workspaceId: binding.workspaceId, instanceId: binding.cloudInstanceId });
    const old = Object.hasOwn(state.operations, input.operationId) && state.operations[input.operationId];
    if (old) {
      if (old.signature !== signature) fail('IDEMPOTENCY_CONFLICT', '同操作ID不能改变包装或操作人', 409);
      return clone(old.result);
    }
    const product = state.products.find(row => row.id === input.skuId);
    if (!product || product.sourceCloudInstanceId !== binding.cloudInstanceId || !Array.isArray(product.sourceUnits)) fail('INVALID_MASTER', '仅可补齐此测试域的来源商品');
    if (product.sourceUnits.includes('条')) fail('TEST_PACKAGING_UNIT_UNSUPPORTED', '条单位保持原样，不能套用箱瓶包装');
    if (String(product.version) !== input.expectedVersion) fail('MASTER_VERSION_CONFLICT', '测试包装已变化，请重新读取', 409);
    const createdAt = timestamp(now()), id = randomUUID(), version = `test-packaging:${id}`;
    state.testPackagingEvents ??= [];
    state.testPackagingEvents.push({ id, skuId: product.id, previousBottlesPerCase: product.bottlesPerCase,
      bottlesPerCase: input.bottlesPerCase, previousVersion: product.version, version, actorId: actor.id ?? 'boss', createdAt,
      testOnly: true, testWorkspaceId: binding.workspaceId, sourceCloudInstanceId: binding.cloudInstanceId });
    Object.assign(product, { bottlesPerCase: input.bottlesPerCase, units: ['箱', '瓶'], version,
      testPackaging: { bottlesPerCase: input.bottlesPerCase, eventId: id, actorId: actor.id ?? 'boss', confirmedAt: createdAt } });
    const result = clone(product);
    Object.defineProperty(state.operations, input.operationId, { enumerable: true, configurable: true, writable: true, value: { signature, result: clone(result) } });
    return result;
  });
}
