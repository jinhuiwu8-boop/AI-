import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createApplication } from '../../src/server.mjs';

const origin = 'https://w33-first-device.invalid';
const owner = 'w33-test-owner';
const profile = 'FIRST_DEVICE_TEST';
const device = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'billing-w33-'));
  assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
  let time = Date.UTC(2026, 11, 1, 12);
  const secret = randomBytes(32);
  const options = { dataDirectory: directory, now: () => new Date(time).toISOString(),
    appAccess: { profile, serviceOrigin: origin, ownerSubject: owner, handoffKey: secret.toString('base64url') } };
  let app = createApplication(options);
  let base = await app.start();
  t.after(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  const call = async (path, input, headers = {}) => {
    const response = await fetch(base + path, {
      ...(input === undefined ? { headers } : { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(input) }),
    });
    const contentType = response.headers.get('content-type');
    const body = contentType === 'image/png' ? Buffer.from(await response.arrayBuffer())
      : contentType?.includes('application/json') ? await response.json() : await response.text();
    return { status: response.status, cookie: response.headers.get('set-cookie'), contentType,
      cacheControl: response.headers.get('cache-control'), body };
  };
  return {
    call, options, get app() { return app; },
    async restart() { await app.close(); app = createApplication(options); base = await app.start(); },
    advance(seconds) { time += seconds * 1000; },
    start(key) {
      return call('/api/app-access/challenge', { publicKey: key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') });
    },
    approval(requestId, subject = owner, target = origin) {
      const issuedAt = Math.floor(time / 1000);
      const proof = createHmac('sha256', secret).update(`W33-LEGACY-APP-APPROVAL/1\n${target}\n${requestId}\n${subject}\n${issuedAt}`).digest('hex');
      return { requestId, subject, issuedAt, proof };
    },
    claim(requestId, key) {
      const signature = sign('sha256', Buffer.from(`W33-APP-DEVICE-CLAIM/1\n${origin}\n${requestId}`), key.privateKey).toString('base64url');
      return call('/api/app-access/claim', { requestId, signature });
    },
  };
}

test('the isolated auth profile never issues the local owner session or lets edge traffic through', async t => {
  const f = await fixture(t);
  for (const path of ['/mobile', '/api/bootstrap', '/api/orders', '/api/stats?period=day', '/api/documents/00000000-0000-0000-0000-000000000000.png']) {
    const response = await f.call(path, undefined, { Cookie: 'billing_local_session_fake=development' });
    assert.equal(response.status, 401, path);
    assert.equal(response.cookie, null);
    assert.equal(response.body.error.code, 'APP_SESSION_REQUIRED');
  }
  assert.equal((await f.call('/api/edge/print/claim', {})).status, 403);
  assert.equal((await f.call('/api/app-access/challenge', {}, { Origin: 'https://elsewhere.invalid' })).status, 403);
  assert.equal((await f.call('/api/app-access/challenge', { publicKey: 'AA' })).body.error.code, 'APP_KEY_INVALID');
  assert.throws(() => createApplication({ dataDirectory: f.options.dataDirectory }), { code: 'APP_ACCESS_SCOPE_INVALID' });
  assert.throws(() => createApplication({ ...f.options, appAccess: { ...f.options.appAccess, ownerSubject: 'different' } }), { code: 'APP_ACCESS_CONFIG_INVALID' });
});

test('a partial restore of either isolated database cannot start or downgrade to a development session', async t => {
  const f = await fixture(t);
  await f.restart();
  for (const filename of ['billing.sqlite', 'first-device.sqlite']) {
    const directory = mkdtempSync(join(tmpdir(), 'billing-w33-partial-'));
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    copyFileSync(join(f.options.dataDirectory, filename), join(directory, filename));
    assert.throws(() => createApplication({ dataDirectory: directory }), { code: 'APP_ACCESS_SCOPE_INVALID' });
    assert.throws(() => createApplication({ ...f.options, dataDirectory: directory }), { code: 'APP_ACCESS_SCOPE_INVALID' });
  }
});

test('an owner grant is origin-bound, expires, and does not replace another device', async t => {
  const f = await fixture(t);
  const first = device(), second = device();
  const request = (await f.start(first)).body.data;
  assert.match(request.approvalUrl, new RegExp(`^https://yunjiuzhang-ai-cashier\\.jinhuiwu8\\.chatgpt\\.site/api/app-device/approve\\?requestId=${request.requestId}$`));
  assert.equal((await f.claim(request.requestId, first)).body.error.code, 'APP_APPROVAL_REQUIRED');
  assert.equal((await f.call('/api/app-access/approve', f.approval(request.requestId, 'different'))).status, 403);
  assert.equal((await f.call('/api/app-access/approve', f.approval(request.requestId, owner, 'https://different.invalid'))).status, 403);
  const stale = f.approval(request.requestId);
  f.advance(61);
  assert.equal((await f.call('/api/app-access/approve', stale)).status, 403);
  const secondId = (await f.start(second)).body.data.requestId;
  for (const id of [request.requestId, secondId]) assert.equal((await f.call('/api/app-access/approve', f.approval(id))).status, 200);
  assert.equal((await f.claim(request.requestId, second)).body.error.code, 'APP_SIGNATURE_INVALID');
  const result = await Promise.all([f.claim(request.requestId, first), f.claim(secondId, second)]);
  assert.deepEqual(result.map(item => item.status).sort(), [200, 409]);
  const success = result.find(item => item.status === 200);
  const winningId = success === result[0] ? request.requestId : secondId;
  const winningKey = success === result[0] ? first : second;
  const otherKey = success === result[0] ? second : first;
  assert.match(success.cookie, /^__Host-billing_app=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=2700$/);
  assert.equal((await f.claim(winningId, winningKey)).status, 410);
  assert.equal((await f.start(otherKey)).body.error.code, 'APP_DEVICE_ALREADY_BOUND');
  const unmatchedId = (await f.start(winningKey)).body.data.requestId;
  f.advance(300);
  assert.equal((await f.claim(unmatchedId, winningKey)).body.error.code, 'APP_CHALLENGE_EXPIRED');
});

test('the bound device opens the actual workbench, refreshes and resumes one sale once, and can be revoked', async t => {
  const f = await fixture(t);
  const key = device();
  const { requestId } = (await f.start(key)).body.data;
  assert.equal((await f.call('/api/app-access/approve', f.approval(requestId))).status, 200);
  const first = await f.claim(requestId, key);
  const oldCookie = first.cookie.split(';')[0];
  const cookieHeader = { Cookie: oldCookie };
  assert.equal((await f.call('/mobile', undefined, cookieHeader)).status, 200);
  const bootstrap = await f.call('/api/bootstrap', undefined, cookieHeader);
  assert.equal(bootstrap.body.data.mode, profile);
  assert.equal(bootstrap.cookie, null);
  const csrf = bootstrap.body.data.csrfToken;
  const headers = { Cookie: oldCookie, Origin: origin, 'X-CSRF-Token': csrf };
  const quote = (await f.call('/api/prices?customerId=C-A&skuId=SKU-S&unit=箱', undefined, cookieHeader)).body.data;
  const input = { operationId: 'w33-device-sale', mode: 'ELECTRONIC', checked: true, customerId: 'C-A',
    items: [{ skuId: 'SKU-S', unit: '箱', quantity: 2, priceCents: quote.priceCents, priceVersion: quote.version }], creditCents: 0, waiverCents: 0 };
  assert.equal((await f.call('/api/app/sales', input, { ...headers, Origin: 'https://elsewhere.invalid' })).status, 403);
  assert.equal((await f.call('/api/app/sales', input, { ...headers, 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await f.call('/api/app/sales', { ...input, mode: 'PAPER' }, headers)).status, 409);
  assert.equal((await f.call('/api/devices', {}, headers)).status, 409);
  const saved = await f.call('/api/app/sales', input, headers);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const frozen = saved.body.data.document;
  assert.equal(frozen.mimeType, 'image/png');
  assert.equal(saved.body.data.testOnly, true);
  const detail = await f.call(`/api/orders/${saved.body.data.id}`, undefined, cookieHeader);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.data.document, frozen);
  const documentUrl = `/api/documents/${frozen.id}.png`;
  const beforeDownloads = f.app.store.read();
  assert.equal((await f.call(documentUrl)).status, 401);
  for (let download = 0; download < 2; download += 1) {
    const photo = await f.call(documentUrl, undefined, cookieHeader);
    assert.equal(photo.status, 200);
    assert.equal(photo.contentType, 'image/png');
    assert.equal(photo.cacheControl, 'private, no-store');
    assert.equal(photo.body.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(createHash('sha256').update(photo.body).digest('hex'), frozen.sha256);
  }
  assert.deepEqual(f.app.store.read(), beforeDownloads);
  f.advance(2701);
  await f.restart();
  assert.equal((await f.call(documentUrl, undefined, cookieHeader)).status, 401);
  assert.equal((await f.call('/api/app/sales', input, headers)).body.error.code, 'APP_SESSION_REQUIRED');
  const next = (await f.start(key)).body.data;
  assert.equal(next.approvalUrl, null);
  const refreshed = await f.claim(next.requestId, key);
  const newCookie = refreshed.cookie.split(';')[0];
  const newBootstrap = await f.call('/api/bootstrap', undefined, { Cookie: newCookie });
  const newCsrf = newBootstrap.body.data.csrfToken;
  assert.notEqual(newCsrf, csrf);
  const newHeaders = { ...headers, Cookie: newCookie, 'X-CSRF-Token': newCsrf };
  const sameSale = await f.call('/api/app/sales', input, newHeaders);
  assert.equal(sameSale.body.data.id, saved.body.data.id);
  assert.deepEqual([f.app.store.read().orders.length, f.app.store.read().salesEvents.length, f.app.store.read().printAttempts.length], [1, 1, 0]);
  assert.equal(f.app.store.read().salesEvents[0].testOnly, true);
  assert.equal((await f.call('/api/app-access/revoke', {}, { ...newHeaders, 'X-CSRF-Token': csrf })).body.error.code, 'CSRF_REQUIRED');
  assert.equal((await f.call('/api/app-access/revoke', {}, newHeaders)).status, 200);
  assert.equal((await f.call('/api/bootstrap', undefined, newHeaders)).status, 401);
  assert.equal((await f.call(documentUrl, undefined, newHeaders)).status, 401);
  await f.restart();
  assert.equal((await f.start(key)).body.error.code, 'APP_DEVICE_REVOKED');
  assert.equal((await f.start(device())).body.error.code, 'APP_DEVICE_REVOKED');
});
