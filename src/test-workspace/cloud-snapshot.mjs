import { DomainError } from '../shared/errors.mjs';

const fail = () => { throw new DomainError('TEST_SOURCE_UNAVAILABLE', '云来源资料尚未完整取得，原测试资料和订单已保留，请重试。', 503); };
export async function readCloudTestSnapshot(client, { instanceId, now = () => new Date().toISOString() } = {}) {
  const before = await client.status();
  if (before?.instanceId !== instanceId || !before.counts || !Number.isSafeInteger(before.counts.customers) || !Number.isSafeInteger(before.counts.sourcePrices)) fail();
  async function pages(load, expected) {
    const rows = []; let offset = 0;
    for (let page = 0; page < 1000; page++) {
      const result = await load(offset);
      if (result?.instanceId !== instanceId || !Array.isArray(result.items) || result.offset !== offset || result.limit !== 100 || !Number.isSafeInteger(result.total) || result.total < 0 || (expected !== undefined && result.total !== expected) || result.items.length > 100) fail();
      rows.push(...result.items);
      if (result.nextOffset === null) { if (rows.length !== result.total) fail(); return rows; }
      if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset !== offset + result.items.length || result.nextOffset <= offset || result.nextOffset >= result.total) fail();
      offset = result.nextOffset;
    }
    fail();
  }
  const customers = await pages(offset => client.list({ offset, limit: 100 }), before.counts.customers);
  const ids = new Set(); const priceRows = [];
  for (const customer of customers) {
    if (!customer || typeof customer.id !== 'string' || ids.has(customer.id)) fail();
    ids.add(customer.id);
    const prices = await pages(offset => client.prices(customer.id, { offset, limit: 100 }));
    for (const row of prices) priceRows.push({ ...row, customerId: customer.id });
  }
  const after = await client.status();
  if (after?.instanceId !== instanceId || priceRows.length !== before.counts.sourcePrices || ['customers', 'sourcePrices', 'sourceProducts', 'importBatches'].some(key => before.counts[key] !== after.counts?.[key])) fail();
  return { instanceId, customers, priceRows, fetchedAt: now() };
}
