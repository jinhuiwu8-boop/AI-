// Same application as the electronic pilot, isolated temporary databases only.
// No access file or credential from the running service is needed.
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const origin = 'https://w33-test.jingfeiyunjiuzhang.cn';
export const phoneAgent = 'Android YJZAlbum/1 YJZMic/1 YJZIntegrated/1 YJZHold/1 YJZPhoto/1';
export const recognitionConfig = { provider: 'CLOUD_RULES',
  productAliases: [{ skuId: 'SKU-S', name: '大罐', customerId: 'C-A' }] };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const net = globalThis.fetch;
const oldAgent = 'Android YJZAlbum/1';

export function persisted(directory) {
  const db = new DatabaseSync(join(directory, 'billing.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT schema_version,body FROM local_state WHERE id=1').get();
    assert.equal(row.schema_version, 1);
    const state = JSON.parse(row.body);
    assert.equal(state.uiScope, 'FIRST_DEVICE_TEST');
    return state;
  } finally { db.close(); }
}

export function ok(response) {
  assert.equal(response.status, 200, response.body?.error?.code);
  if (Buffer.isBuffer(response.body)) return response.body;
  assert.equal(response.body.ok, true);
  return response.body.data;
}
export function rejects(response, status, code) {
  assert.equal(response.status, status);
  if (code) assert.equal(response.body.error?.code, code);
}

// Only this function allocates the database. No override for a data path,
// live URL, existing phone or owner is permitted.
export async function sandbox(createApplication, config = recognitionConfig) {
  const parent = realpathSync(tmpdir());
  const directory = mkdtempSync(join(parent, 'w46-order-'));
  assert.equal(dirname(realpathSync(directory)), parent);
  const key = randomBytes(32);
  const subject = 'w46-synthetic-owner';
  const appAccess = { serviceOrigin: origin, profile: 'FIRST_DEVICE_TEST', recognitionOnly: true,
    ownerSubject: subject, handoffKey: key.toString('base64url') };
  let app, base, auth;
  let clock = '2026-12-14T15:56:00.000Z';
  async function start(factory = createApplication) {
    if (app) { await app.close(); app = null; }
    app = factory({ dataDirectory: directory, appAccess, appRecognition: config, now: () => clock,
      ...(process.platform === 'linux' ? { pythonPath: process.env.BILLING_PYTHON || '/usr/bin/python3' } : {}) });
    base = await app.start({ port: 0 });
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  }
  async function request(path, input, headers = auth ?? {}) {
    const target = new URL(path, base);
    assert.equal(target.origin, base);
    const post = input === undefined ? {} : { method: 'POST', body: Buffer.isBuffer(input) ? input : JSON.stringify(input) };
    const response = await net(target, { ...post, headers: { ...(input === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      signal: AbortSignal.timeout(20000), redirect: 'error' });
    const type = response.headers.get('content-type') || '';
    return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0],
      body: type.includes('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer()) };
  }
  async function bind() {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const { requestId } = ok(await request('/api/app-access/challenge',
      { publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') }));
    const issuedAt = Date.parse(clock) / 1000;
    const proof = createHmac('sha256', key).update(['W33-LEGACY-APP-APPROVAL/1', origin, requestId, subject, issuedAt].join('\n')).digest('hex');
    ok(await request('/api/app-access/approve', { requestId, subject, issuedAt, proof }));
    const signature = sign('sha256', Buffer.from(['W33-APP-DEVICE-CLAIM/1', origin, requestId].join('\n')), privateKey).toString('base64url');
    const grant = await request('/api/app-access/claim', { requestId, signature });
    ok(grant);
    const headers = { Cookie: grant.cookie, Origin: origin, 'User-Agent': phoneAgent };
    const boot = ok(await request('/api/bootstrap', undefined, headers));
    auth = { ...headers, 'X-CSRF-Token': boot.csrfToken };
    return boot;
  }
  async function close() {
    if (app) { await app.close(); app = null; }
    if (dirname(realpathSync(directory)) !== parent || realpathSync(directory) !== directory) throw Error('Temporary directory changed');
    rmSync(directory, { recursive: true, force: true, maxRetries: 2 });
  }
  try { await start(); } catch (error) { await close(); throw error; }
  return { directory, request, start, bind, close,
    get headers() { return auth; }, get base() { return base; },
    nextDay() { clock = '2026-12-14T16:04:00.000Z'; } };
}

export async function checkFlow(factory) {
  const f = await sandbox(factory);
  const { request } = f;
  const get = async path => ok(await request(path));
  const quote = async (customerId, unit) => get('/api/prices?' + new URLSearchParams({ customerId, skuId: 'SKU-S', unit }));
  const history = async query => get('/api/orders?' + new URLSearchParams(query));
  const stats = async date => get('/api/stats?' + new URLSearchParams({ period: date.length === 7 ? 'month' : 'day', date }));
  const read = () => persisted(f.directory);
  const sale = '/api/app/sales';
  const text = '/api/app-recognition/text';
  try {
    rejects(await request('/api/bootstrap'), 401);
    const boot = await f.bind();
    assert.equal(boot.mode, 'FIRST_DEVICE_TEST');
    assert.equal(boot.appElectronicReview, true);
    assert.deepEqual(boot.appRecognitionReview, { supported: true, scope: 'TEST_ONLY' });
    assert.equal(boot.appRecognitionTrial.cloudInstanceId, 'synthetic-first-device');
    assert(!boot.appPaperPreview && !boot.appIntegratedTrial && !boot.customerHistoryReturn.canSave);
    assert.equal(boot.orders.length, 0);
    const old = { ...f.headers, 'User-Agent': oldAgent };
    const oldBoot = ok(await request('/api/bootstrap', undefined, old));
    assert(!oldBoot.appRecognitionTrial && !oldBoot.appRecognitionReview && !oldBoot.appElectronicReview);
    for (const path of ['/api/print-attempts','/api/returns','/api/edge/print/claim','/api/prices/save','/api/customers']) {
      rejects(await request(path, {}), 404);
    }
    const input = { operationId: 'w46-text-a', text: '好运店\n大罐两瓶' };
    const t0 = performance.now();
    const candidate = ok(await request(text, input));
    const elapsed = Math.round((performance.now() - t0) * 10) / 10;
    assert.equal(candidate.testWorkspaceId, boot.appRecognitionTrial.workspaceId);
    assert.equal(candidate.customerId, 'C-A');
    assert.equal(candidate.items.length, 1);
    const [row] = candidate.items;
    assert.deepEqual([row.skuId, row.quantity, row.unit], ['SKU-S', 2, '瓶']);
    assert(!Object.hasOwn(row, 'priceCents'));
    assert.deepEqual(ok(await request(text, input)), candidate);
    const original = await quote(candidate.customerId, row.unit);
    assert.deepEqual([original.priceCents, original.source], [420, 'CASE_DERIVED']);
    assert.equal((await quote('C-A', '箱')).priceCents, 10000);
    const priceEvents = read().priceEvents.length;
    assert.equal(read().orders.length + read().salesEvents.length, 0);
    const orderInput = { operationId: 'w46-sale-a', mode: 'ELECTRONIC', checked: true, customerId: candidate.customerId,
      appRecognition: { id: candidate.id, version: candidate.version },
      items: [{ skuId: row.skuId, unit: row.unit, quantity: row.quantity, priceVersion: original.version, priceCents: original.priceCents }] };
    rejects(await request(sale, orderInput, old), 409);
    rejects(await request(sale, orderInput, { ...f.headers, 'X-CSRF-Token': 'invalid' }), 403);
    rejects(await request(sale, { ...orderInput, mode: 'PAPER' }), 409);
    rejects(await request(sale, { ...orderInput, checked: false }), 400, 'NOT_CHECKED');
    rejects(await request(sale, { ...orderInput, appRecognition: { id: candidate.id, version: 'stale' } }), 409);
    rejects(await request(sale, { ...orderInput, items: [{ ...orderInput.items[0], priceCents: 1 }] }), 400, 'PRICE_MISMATCH');
    rejects(await request(sale, { ...orderInput, items: [{ ...orderInput.items[0], priceVersion: 'stale' }] }), 409, 'PRICE_VERSION_CONFLICT');
    const before = read();
    assert.equal(before.orders.length + before.salesEvents.length + before.printAttempts.length, 0);
    assert.equal(before.priceEvents.length, priceEvents);
    assert(!before.appRecognitions[0].reviewOrderId);
    const [one,two] = await Promise.all([request(sale, orderInput), request(sale, orderInput)]);
    const order = ok(one);
    assert.deepEqual(ok(two), order);
    assert.deepEqual(order.appRecognition, orderInput.appRecognition);
    assert.equal(order.directSubmission.status, 'ELECTRONIC_SAVED');
    assert.equal(order.totals.goodsCents, 840);
    assert.equal(order.totals.receivableCents, 840);
    assert.equal(order.testWorkspaceId, candidate.testWorkspaceId);
    const png = await get('/api/documents/' + order.document.id + '.png');
    assert.equal(sha(png), order.document.sha256);
    assert.equal(png.subarray(1,4).toString(), 'PNG');
    rejects(await request(sale, { ...orderInput, operationId: 'w46-duplicate' }), 409, 'APP_RECOGNITION_REVIEW_CONFLICT');
    rejects(await request(sale, { ...orderInput, note: 'different content' }), 409, 'IDEMPOTENCY_CONFLICT');
    const saved = read();
    assert.equal(saved.orders.length, 1);
    assert.equal(saved.orders[0].id, order.id);
    assert.equal(saved.operations[orderInput.operationId].result.id, order.id);
    assert.equal(saved.appRecognitions[0].reviewOrderId, order.id);
    assert.equal(saved.salesEvents.length, 1);
    assert.equal(saved.salesEvents[0].orderId, order.id);
    assert.equal(saved.salesEvents[0].type, 'SALE');
    assert.equal(saved.salesEvents[0].amountCents, 840);
    assert.deepEqual(saved.prices, before.prices);
    assert.equal((await stats('2026-12-14')).salesCents, 840);
    assert.equal((await stats('2026-12-14')).eventCounts.sale, 1);

    // Separate operation: a human corrects the quantity and explicitly
    // adjusts a non-zero price. Only that customer's bottle price may change.
    f.nextDay();
    const second = ok(await request(text, { ...input, operationId: 'w46-text-b', text: '好运店大罐两瓶。' }));
    const adjusted = { ...orderInput, operationId: 'w46-sale-b', appRecognition: { id: second.id, version: second.version },
      items: [{ ...orderInput.items[0], manualPrice: true, quantity: 3, priceCents: 520 }] };
    const order2 = ok(await request(sale, adjusted));
    assert.equal(order2.totals.goodsCents, 1560);
    assert.equal((await quote('C-A','瓶')).priceCents, 520);
    assert.equal((await quote('C-A','瓶')).source, 'ORDER_MANUAL');
    assert.equal((await quote('C-B','瓶')).priceCents, 420);
    assert.equal((await quote('C-A','箱')).priceCents, 10000);
    assert.equal((await stats('2026-12-14')).salesCents, 840);
    assert.equal((await stats('2026-12-15')).salesCents, 1560);
    const month = await stats('2026-12');
    assert.deepEqual([month.orderCount, month.salesCents, month.eventCounts.sale], [2,2400,2]);
    assert.equal(month.timeZone, 'Asia/Shanghai');
    await f.start();
    assert.deepEqual(ok(await request(sale, orderInput)), order);
    assert.deepEqual(ok(await request(sale, adjusted)), order2);
    assert.deepEqual(await get('/api/orders/' + order.id), saved.orders[0]);
    assert.deepEqual((await history({ customerId: 'C-A', type:'SALE',from:'2026-12-14',to:'2026-12-15' })).map(o=>o.id), [order.id]);
    assert.deepEqual((await history({ customerId:'C-A' })).map(o=>o.id), [order2.id, order.id]);
    assert.equal((await history({ customerId:'C-B' })).length, 0);
    assert.equal(sha(await get('/api/documents/' + order.document.id + '.png')), order.document.sha256);
    assert.equal((await quote('C-A','瓶')).priceCents, 520);
    assert.deepEqual(await stats('2026-12'), month);
    const db = read(), finalBoot = await get('/api/bootstrap');
    assert.equal(db.orders.length, 2);
    assert.equal(db.priceEvents.length, priceEvents + 1);
    assert.equal(db.salesEvents.length, 2);
    assert.equal(db.printAttempts.length + db.edgeDevices.length, 0);
    assert.equal(db.correctionSamples.length, 1);
    assert.equal(db.correctionSamples[0].trainingEligible, false);
    assert.equal(db.correctionSamples[0].orderId, order2.id);
    assert.equal(finalBoot.stats.salesCents, 2400);
    assert.equal(finalBoot.stats.orderCount, 2);
    for (const record of db.appRecognitions) {
      const o = db.orders.filter(o => o.id === record.reviewOrderId && o.appRecognition.id === record.result.id);
      assert.equal(o.length, 1);
      assert.equal(db.salesEvents.filter(e => e.type === 'SALE' && e.orderId === record.reviewOrderId).length, 1);
    }
    return { synthetic: true, provider: candidate.model.device, textMs: elapsed, initialUnitCents: original.priceCents,
      adjustedUnitCents: 520, secondCustomerCents: 420, dayCents: [840,1560], monthCents: month.salesCents,
      orders: db.orders.length, sales: db.salesEvents.length, prints: db.printAttempts.length,
      replayAfterRestart: true, queryByCustomerDay: true, frozenPng: true, businessDbReadOnlyVerified: true };
  } finally { await f.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = resolve(process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), '../../..'));
    const sums = join(root, 'SHA256SUMS');
    if (process.argv[3]) assert.equal(sha(readFileSync(sums)), process.argv[3]);
    const { createApplication } = await import(pathToFileURL(join(root,'src/server.mjs')).href);
    console.log('W46_ELECTRONIC=OK ' + JSON.stringify(await checkFlow(createApplication)));
  } catch (e) {
    console.error('W46_ELECTRONIC=FAILED ' + (e.code || 'UNEXPECTED') + ' ' + (e.stack?.match(/check-flow\.mjs:\d+/)?.[0] || ''));
    process.exitCode = 1;
  }
}
