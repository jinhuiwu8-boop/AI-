import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createApplication } from '../../src/server.mjs';

test('HTTP customer-history returns share one cumulative allowance with old returns and serialize concurrent claims', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'a07-customer-return-'));
  const app = createApplication({ dataDirectory: directory, now: () => '2026-12-03T04:00:00.000Z' });
  const url = await app.start();
  t.after(async () => {
    await app.close();
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('a07-customer-return-'));
    rmSync(directory, { recursive: true, force: true });
  });
  const context = { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'empty', Referer: `${url}/mobile?mobile-test=1` };
  const bootstrap = await fetch(`${url}/api/bootstrap`, { headers: context });
  assert.equal(bootstrap.status, 200);
  const cookie = bootstrap.headers.get('set-cookie').split(';')[0], boot = (await bootstrap.json()).data;
  assert.deepEqual(boot.customerHistoryReturn, { canSave: true });
  async function call(path, input, expectedStatus = 200, expectedCode) {
    const response = await fetch(`${url}${path}`, { method: input == null ? 'GET' : 'POST',
      headers: { ...context, cookie, ...(input == null ? {} : { Origin: url, 'Content-Type': 'application/json', 'X-CSRF-Token': boot.csrfToken }) },
      ...(input == null ? {} : { body: JSON.stringify(input) }) });
    assert.equal(response.status, expectedStatus, `${path} status`);
    const body = await response.json();
    if (expectedCode) assert.equal(body.error.code, expectedCode);
    return body.data;
  }
  const quotePath = '/api/return-prices?customerId=C-A&skuId=SKU-S&unit=%E7%93%B6';
  const unauthorized = await fetch(`${url}${quotePath}`, { headers: context });
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.json()).error.code, 'SESSION_REQUIRED');
  assert.equal((await call(quotePath)).source, 'MISSING');
  const saleQuote = await call('/api/prices?customerId=C-A&skuId=SKU-S&unit=%E7%AE%B1');
  const sold = await call('/api/sales', { operationId: randomUUID(), customerId: 'C-A', checked: true, mode: 'ELECTRONIC',
    items: [{ skuId: 'SKU-S', unit: '箱', quantity: 2, priceCents: 10000, priceVersion: saleQuote.version, manualPrice: true }] });
  const q = await call(quotePath);
  assert.equal(q.priceCents, 420); assert.equal(q.sourceOrderId, sold.id);
  assert.equal(q.returnQuantity.purchasedQuantity, '48');
  assert.equal(q.returnQuantity.availableQuantity, '48');
  const image = await fetch(`${url}/api/documents/${sold.document.id}.png`, { headers: { ...context, cookie } });
  assert.equal(image.status, 200);
  assert.ok(Buffer.from(await image.arrayBuffer()).subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
  const command = { operationId: randomUUID(), returnBasis: 'CUSTOMER_HISTORY', customerId: 'C-A', checked: true,
    items: [{ skuId: 'SKU-S', unit: '瓶', quantity: 23, priceCents: q.priceCents, returnPriceVersion: q.version }] };
  const before = app.store.read();
  const csrfFailure = await fetch(`${url}/api/returns`, { method: 'POST', headers: { ...context, cookie, Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify(command) });
  assert.equal(csrfFailure.status, 403); assert.equal((await csrfFailure.json()).error.code, 'CSRF_REQUIRED');
  assert.deepEqual(app.store.read(), before);
  await call('/api/returns', { ...command, items: [{ ...command.items[0], quantity: 49 }] }, 409, 'RETURN_OVER_LIMIT');
  assert.deepEqual(app.store.read(), before);
  const compatible = await call('/api/returns', { operationId: randomUUID(), sourceOrderId: sold.id, expectedSourceRevision: 1,
    items: [{ lineId: sold.items[0].lineId, quantity: 1 }] });
  assert.equal(compatible.sourceOrderId, sold.id); assert.equal(compatible.items[0].priceCents, 10000);
  const returned = await call('/api/returns', command);
  assert.equal(returned.sourceOrderId, undefined);
  assert.equal(returned.items[0].quantity, 23);
  assert.equal(returned.totals.receivableCents, 9660);
  assert.equal((await call('/api/returns', command)).id, returned.id);
  assert.equal((await call(quotePath)).returnQuantity.availableQuantity, '1');
  const conflict = { operationId: randomUUID(), sourceOrderId: sold.id, expectedSourceRevision: 1,
    items: [{ lineId: sold.items[0].lineId, quantity: 1 }] };
  await call('/api/returns', conflict, 409, 'RETURN_OVER_LIMIT');
  const attempts = await Promise.all(Array.from({ length: 2 }, () => fetch(`${url}/api/returns`, {
    method: 'POST', headers: { ...context, cookie, Origin: url, 'Content-Type': 'application/json', 'X-CSRF-Token': boot.csrfToken },
    body: JSON.stringify({ ...command, operationId: randomUUID(), items: [{ ...command.items[0], quantity: 1 }] }),
  })));
  for (const attempt of attempts) await attempt.json();
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 409]);
  assert.equal(app.store.read().salesEvents.filter(event => event.type === 'RETURN').length, 3);
  assert.equal((await call(quotePath)).returnQuantity.availableQuantity, '0');
  const stats = await call('/api/stats?period=day&date=2026-12-03');
  assert.equal(stats.returnCents, 10000 + 24 * 420);
  assert.equal((await call('/api/prices?customerId=C-A&skuId=SKU-S&unit=%E7%AE%B1')).priceCents, 10000);
});
