import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApplication } from '../../src/server.mjs';

const owner = 'w33-test-owner';
const device = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

async function fixture(t, paperPreview = false, integratedTrial = false, recognitionConfig) {
  const origin = paperPreview ? 'https://w37-paper-preview.invalid' : integratedTrial ? 'https://w39-integrated-trial.invalid' : 'https://w33-first-device.invalid';
  const profile = paperPreview ? 'FIRST_DEVICE_PAPER_PREVIEW' : 'FIRST_DEVICE_TEST';
  const directory = mkdtempSync(join(tmpdir(), 'billing-w33-'));
  assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
  let time = Date.UTC(2026, 11, 1, 12);
  const secret = randomBytes(32);
  const options = { dataDirectory: directory, now: () => new Date(time).toISOString(),
    appAccess: { profile, serviceOrigin: origin, ownerSubject: owner, handoffKey: secret.toString('base64url') } };
  if (integratedTrial) {
    const control = join(directory, 'synthetic-recognition.json');
    writeFileSync(control, JSON.stringify({ candidate: { customerText: '好运店',
      items: [{ productText: '示例啤酒 500ml×24', unit: '箱', quantity: 1 }], issues: [] } }));
    options.appAccess.integratedTrial = true;
    options.appRecognition = recognitionConfig ?? { executable: process.execPath,
      args: [fileURLToPath(new URL('../acceptance-app-recognition/synthetic-command.mjs', import.meta.url)), control, join(directory, 'recognition.jsonl')] };
  }
  let app = createApplication(options);
  let base = await app.start();
  t.after(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  const call = async (path, input, headers = {}) => {
    const response = await fetch(base + path, {
      ...(input === undefined ? { headers } : { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(input) }),
    });
    const contentType = response.headers.get('content-type');
    const body = ['image/png', 'application/pdf'].includes(contentType) ? Buffer.from(await response.arrayBuffer())
      : contentType?.includes('application/json') ? await response.json() : await response.text();
    return { status: response.status, cookie: response.headers.get('set-cookie'), contentType,
      cacheControl: response.headers.get('cache-control'), body };
  };
  return {
    call, options, origin, get app() { return app; },
    async voice(audio, headers) {
      const res = await fetch(base + '/api/app-recognition/voice', { method: 'POST', headers, body: audio });
      return { status: res.status, body: await res.json() };
    },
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

async function recognitionHeaders(f) {
  const phone = device();
  const { requestId } = (await f.start(phone)).body.data;
  assert.equal((await f.call('/api/app-access/approve', f.approval(requestId))).status, 200);
  const claimed = await f.claim(requestId, phone);
  assert.equal(claimed.status, 200);
  const cookie = claimed.cookie.split(';')[0];
  const bootstrap = await f.call('/api/bootstrap', undefined, { Cookie: cookie });
  return { Cookie: cookie, Origin: f.origin, 'X-CSRF-Token': bootstrap.body.data.csrfToken,
    'User-Agent': 'Android YJZAlbum/1 YJZMic/1 YJZIntegrated/1' };
}

const candidateText = '好运店，示例啤酒 500ml×24 两瓶';
const withoutRecognition = ({ appRecognitions, ...business }) => business;

test('cloud rules work without a speech credential and retain the existing Jetson receipt across a switch', async t => {
  const f = await fixture(t, false, true);
  const headers = await recognitionHeaders(f);
  const previousInput = { operationId: 'legacy-before-cloud', text: candidateText };
  const previous = await f.call('/api/app-recognition/text', previousInput, headers);
  assert.equal(previous.status, 200);
  assert.equal(previous.body.data.model.device, 'JETSON');

  f.options.appRecognition = { provider: 'CLOUD_RULES' };
  await f.restart();
  const before = withoutRecognition(f.app.store.read());
  const status = (await f.call('/api/app-recognition/status', undefined, headers)).body.data;
  assert.deepEqual([status.provider, status.configured, status.text, status.voice], ['CLOUD_RULES', true, true, false]);
  assert.deepEqual((await f.call('/api/app-recognition/text', previousInput, headers)).body.data, previous.body.data);

  const input = { operationId: 'text-in-cloud', text: candidateText };
  assert.equal((await f.call('/api/app-recognition/text', input)).status, 401);
  const result = await f.call('/api/app-recognition/text', input, headers);
  assert.equal(result.status, 200);
  assert.equal(result.body.data.customerId, 'C-A');
  assert.deepEqual(result.body.data.model, { device: 'CLOUD', text: 'billing-rules-v1' });
  assert.deepEqual(result.body.data.items.map(({ skuId, quantity, unit }) => ({ skuId, quantity, unit })),
    [{ skuId: 'SKU-S', quantity: 2, unit: '瓶' }]);
  assert.deepEqual((await f.call('/api/app-recognition/text', input, headers)).body.data, result.body.data);
  const unavailable = await f.voice(Buffer.from('test audio'), {
    ...headers, 'Content-Type': 'audio/webm', 'X-Operation-Id': 'disabled-speech' });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.error.code, 'ASR_NOT_CONFIGURED');
  assert.equal(f.app.store.read().appRecognitions.length, 2);
  assert.deepEqual(withoutRecognition(f.app.store.read()), before);
});

test('a pending cloud transcription does not block text and a replay does not call Bailian twice', async t => {
  const keyName = 'DASHSCOPE_API_KEY';
  const savedKey = process.env[keyName];
  process.env[keyName] = 'test-fixture-not-a-service-key';
  t.after(() => { if (savedKey === undefined) delete process.env[keyName]; else process.env[keyName] = savedKey; });
  const workspaceId = 'ws-fixture';
  const endpoint = `https://${workspaceId}.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation`;
  const audio = Buffer.from('synthetic M4A request fixture');
  const { promise: called, resolve: markCalled } = Promise.withResolvers();
  const { promise: ready, resolve: release } = Promise.withResolvers();
  const originalFetch = globalThis.fetch;
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url !== endpoint) {
      assert.ok(String(url).startsWith('http://127.0.0.1:'));
      return originalFetch(url, options);
    }
    requests += 1;
    markCalled();
    const payload = JSON.parse(options.body);
    assert.equal(payload.parameters.format, 'm4a');
    assert.equal(payload.input.messages[0].content[0].input_audio.data, `data:audio/mp4;base64,${audio.toString('base64')}`);
    await ready;
    return Response.json({ output: { text: candidateText } });
  });
  const f = await fixture(t, false, true, { provider: 'CLOUD_RULES', bailian: { workspaceId } });
  const headers = await recognitionHeaders(f);
  const before = withoutRecognition(f.app.store.read());
  const status = (await f.call('/api/app-recognition/status', undefined, headers)).body.data;
  assert.equal(status.voice, true);
  assert.ok(status.audioMimeTypes.includes('audio/m4a'));
  const voiceHeaders = { ...headers, 'Content-Type': 'audio/m4a', 'X-Operation-Id': 'cloud-speech' };
  const voice = f.voice(audio, voiceHeaders);
  let duplicate;
  try {
    await Promise.race([called, voice.then(() => assert.fail('speech completed before reaching its configured transport'))]);
    const busy = await f.voice(audio, { ...voiceHeaders, 'X-Operation-Id': 'other-speech' });
    assert.equal(busy.body.error.code, 'RECOGNITION_BUSY');
    duplicate = f.voice(audio, voiceHeaders);
    const text = await f.call('/api/app-recognition/text', { operationId: 'text-during-speech', text: candidateText }, headers);
    assert.equal(text.status, 200);
    assert.equal(text.body.data.items[0].quantity, 2);
    assert.equal(requests, 1);
  } finally { release(); }
  const result = await voice;
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.data.model, { device: 'CLOUD', text: 'billing-rules-v1', asr: 'fun-asr-flash-2026-06-15' });
  assert.equal(result.body.data.transcript, candidateText);
  assert.equal(result.body.data.customerId, 'C-A');
  assert.equal(result.body.data.items[0].quantity, 2);
  assert.deepEqual((await duplicate).body.data, result.body.data);
  assert.deepEqual((await f.voice(audio, voiceHeaders)).body.data, result.body.data);
  assert.equal(requests, 1);
  assert.deepEqual(withoutRecognition(f.app.store.read()), before);
});

test('one integrated synthetic trial uses the same device for recognition, sale, album PNG, return, and PDF', async t => {
  const f = await fixture(t, false, true);
  const key = device();
  async function connect(first) {
    const { requestId, approvalUrl } = (await f.start(key)).body.data;
    if (first) assert.equal((await f.call('/api/app-access/approve', f.approval(requestId))).status, 200);
    else assert.equal(approvalUrl, null);
    const session = await f.claim(requestId, key);
    assert.equal(session.status, 200);
    const cookie = session.cookie.split(';')[0];
    const bootstrap = await f.call('/api/bootstrap', undefined, { Cookie: cookie });
    assert.equal(bootstrap.body.data.customerHistoryReturn.canSave, true);
    assert.equal(bootstrap.body.data.appIntegratedTrial.cloudInstanceId, 'synthetic-first-device');
    return { Origin: f.origin, Cookie: cookie, 'X-CSRF-Token': bootstrap.body.data.csrfToken,
      'User-Agent': 'Android YJZAlbum/1 YJZMic/1 YJZIntegrated/1' };
  }
  let headers = await connect(true);
  const oldApk = { ...headers, 'User-Agent': 'Android YJZAlbum/1' };
  const oldBootstrap = (await f.call('/api/bootstrap', undefined, oldApk)).body.data;
  assert.equal(Object.hasOwn(oldBootstrap, 'appIntegratedTrial'), false);
  assert.equal(oldBootstrap.customerHistoryReturn.canSave, false);
  assert.equal((await f.call('/api/returns', {}, oldApk)).status, 409);
  const text = { operationId: 'w39-synthetic-text', text: '好运店，示例啤酒一箱' };
  assert.equal((await f.call('/api/app-recognition/text', text)).status, 401);
  assert.equal((await f.call('/api/app-recognition/text', text, { ...headers, Origin: 'https://other.invalid' })).status, 403);
  const candidate = (await f.call('/api/app-recognition/text', text, headers)).body.data;
  assert.equal(candidate.customerId, 'C-A');
  assert.equal(candidate.items[0].skuId, 'SKU-S');
  assert.match(candidate.model.text, /SYNTHETIC/);
  const audio = Buffer.from('w39 synthetic fixture bytes');
  const voiceResponse = await f.voice(audio, { ...headers, 'Content-Type': 'audio/wav', 'X-Operation-Id': 'w39-synthetic-voice' });
  assert.equal(voiceResponse.status, 200);
  const voice = voiceResponse.body.data;
  assert.equal(voice.inputSha256, createHash('sha256').update(audio).digest('hex'));
  assert.match(voice.model.asr, /SYNTHETIC/);
  const quote = (await f.call('/api/prices?customerId=C-A&skuId=SKU-S&unit=箱', undefined, headers)).body.data;
  const saleInput = { operationId: 'w39-synthetic-sale', customerId: 'C-A', checked: true, mode: 'ELECTRONIC',
    items: [{ skuId: 'SKU-S', quantity: 1, unit: '箱', priceCents: quote.priceCents, priceVersion: quote.version }],
    appRecognition: { id: voice.id, version: voice.version } };
  const saleResponse = await f.call('/api/app/sales', saleInput, headers);
  assert.equal(saleResponse.status, 200);
  const sale = saleResponse.body.data;
  assert.deepEqual(sale.appRecognition, saleInput.appRecognition);
  f.advance(2701);
  await f.restart();
  assert.equal((await f.call('/api/app/sales', saleInput, headers)).status, 401);
  headers = await connect(false);
  assert.deepEqual((await f.call('/api/app/sales', saleInput, headers)).body.data, sale);
  const image = await f.call(`/api/documents/${sale.document.id}.png`, undefined, headers);
  assert.equal(createHash('sha256').update(image.body).digest('hex'), sale.document.sha256);
  const queue = { operationId: 'w39-synthetic-pdf', orderId: sale.id, expectedRevision: 1 };
  const pdfAttempt = (await f.call('/api/print-attempts', queue, headers)).body.data;
  assert.equal(pdfAttempt.testOnly, true);
  const pdf = await f.call(`/api/documents/${pdfAttempt.documentId}.pdf`, undefined, headers);
  assert.equal(createHash('sha256').update(pdf.body).digest('hex'), pdfAttempt.documentSha256);
  assert.equal((await f.call('/api/edge/print/claim', {}, headers)).status, 403);
  const returnQuote = (await f.call('/api/return-prices?customerId=C-A&skuId=SKU-S&unit=瓶', undefined, headers)).body.data;
  assert.equal(returnQuote.returnQuantity.availableQuantity, '24');
  const returnInput = { operationId: 'w39-synthetic-return', returnBasis: 'CUSTOMER_HISTORY', customerId: 'C-A', checked: true,
    items: [{ skuId: 'SKU-S', unit: '瓶', quantity: 2, priceCents: returnQuote.priceCents, returnPriceVersion: returnQuote.version }] };
  const returned = (await f.call('/api/returns', returnInput, headers)).body.data;
  assert.equal(returned.totals.receivableCents, 840);
  assert.deepEqual((await f.call('/api/returns', returnInput, headers)).body.data, returned);
  const state = f.app.store.read();
  assert.deepEqual(state.salesEvents.map(event => event.type), ['SALE', 'RETURN']);
  assert.equal(f.app.business.getStats().netSalesCents, 9160);
  assert.equal(state.printAttempts.length, 1);
  assert.equal(state.edgeDevices.length, 0);
  assert.ok(state.correctionSamples.every(sample => sample.trainingEligible === false));
});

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

test('paper rehearsal requires a separate paired database and a reserved origin', async t => {
  const electronic = await fixture(t);
  const preview = await fixture(t, true);
  assert.throws(() => createApplication({ ...preview.options, dataDirectory: electronic.options.dataDirectory }), { code: 'APP_ACCESS_SCOPE_INVALID' });
  assert.throws(() => createApplication({ ...electronic.options, dataDirectory: preview.options.dataDirectory }), { code: 'APP_ACCESS_SCOPE_INVALID' });
  assert.throws(() => createApplication({ dataDirectory: preview.options.dataDirectory }), { code: 'APP_ACCESS_SCOPE_INVALID' });
  assert.throws(() => createApplication({ ...preview.options, appAccess: { ...preview.options.appAccess, serviceOrigin: 'https://w33-test.jingfeiyunjiuzhang.cn' } }), { code: 'APP_ACCESS_SCOPE_INVALID' });
});

test('authorized paper rehearsal recovers the original sale and prepares exactly one frozen test PDF', async t => {
  const f = await fixture(t, true);
  const key = device();
  async function session(first) {
    const { requestId, approvalUrl } = (await f.start(key)).body.data;
    if (first) assert.equal((await f.call('/api/app-access/approve', f.approval(requestId))).status, 200);
    else assert.equal(approvalUrl, null);
    const { cookie } = await f.claim(requestId, key);
    const headers = { Cookie: cookie.split(';')[0], Origin: f.origin };
    const boot = (await f.call('/api/bootstrap', undefined, headers)).body.data;
    assert.equal(boot.appPaperPreview, true);
    return { ...headers, 'X-CSRF-Token': boot.csrfToken };
  }
  let headers = await session(true);
  const quote = (await f.call('/api/prices?customerId=C-A&skuId=SKU-S&unit=箱', undefined, headers)).body.data;
  const sale = { operationId: 'w37-paper-1', mode: 'PAPER', checked: true, customerId: 'C-A', creditCents: 0, waiverCents: 0,
    items: [{ skuId: 'SKU-S', unit: '箱', quantity: 1, priceCents: quote.priceCents, priceVersion: quote.version }] };
  assert.equal((await f.call('/api/app/sales', sale)).status, 401);
  assert.equal((await f.call('/api/app/sales', sale, { ...headers, Origin: 'https://elsewhere.invalid' })).status, 403);
  assert.equal((await f.call('/api/app/sales', sale, { ...headers, 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await f.call('/api/app/sales', { ...sale, appRecognition: null }, headers)).status, 409);
  assert.equal(f.app.store.read().orders.length, 0);

  f.app.printing.queue = () => { throw new Error('simulated unavailable renderer'); };
  const partial = (await f.call('/api/app/sales', sale, headers)).body.data;
  assert.equal(partial.directSubmission.status, 'PRINT_PREPARATION_FAILED');
  assert.equal(f.app.store.read().salesEvents.length, 1);
  const [unprepared] = f.app.printing.list();
  assert.equal(unprepared.status, 'PENDING_DEVICE');
  assert.equal(unprepared.documentId, undefined);
  assert.equal(unprepared.testOnly, true);
  f.advance(2701);
  await f.restart();
  assert.equal((await f.call('/api/app/sales', sale, headers)).status, 401);
  headers = await session(false);
  const prepared = (await f.call('/api/app/sales', sale, headers)).body.data;
  assert.equal(prepared.id, partial.id);
  assert.equal(prepared.directSubmission.status, 'PRINT_PREPARED');
  const [attempt] = f.app.printing.list();
  assert.equal(attempt.id, unprepared.id);
  assert.equal(attempt.testOnly, true);
  assert.equal(attempt.document.templateId, 'wenbo-130x190-pagination-preview');
  assert.equal(attempt.document.calibrationStatus, 'UNVALIDATED');
  assert.equal(attempt.copies, 1);
  assert.equal(attempt.status, 'PENDING_DEVICE');
  assert.equal(prepared.directSubmission.printAttemptId, attempt.id);
  const pdfPath = `/api/documents/${attempt.documentId}.pdf`;
  assert.equal((await f.call(pdfPath)).status, 401);
  const pdf = await f.call(pdfPath, undefined, headers);
  assert.equal(pdf.contentType, 'application/pdf');
  assert.equal(pdf.cacheControl, 'private, no-store');
  assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');
  assert.equal(createHash('sha256').update(pdf.body).digest('hex'), attempt.documentSha256);
  await f.restart();
  assert.deepEqual((await f.call('/api/app/sales', sale, headers)).body.data, prepared);
  assert.deepEqual((await f.call(pdfPath, undefined, headers)).body, pdf.body);
  const queue = { operationId: 'w37-order-detail-queue', orderId: prepared.id, expectedRevision: prepared.revision };
  assert.equal((await f.call('/api/print-attempts', { ...queue, expectedRevision: prepared.revision + 1 }, headers)).status, 409);
  assert.equal((await f.call('/api/print-attempts', queue, headers)).body.error.code, 'PRINT_PENDING');
  for (const action of ['paper', 'reprint']) {
    assert.equal((await f.call(`/api/print-attempts/${attempt.id}/${action}`, { operationId: action, printed: false }, headers)).status, 409);
  }
  assert.equal((await f.call('/api/devices', { operationId: 'device', capabilities: ['PRINT'] }, headers)).status, 409);
  assert.equal((await f.call('/api/edge/print/claim', {}, headers)).status, 403);
  const state = f.app.store.read();
  assert.deepEqual([state.orders.length, state.salesEvents.length, state.printAttempts.length, state.edgeDevices.length], [1, 1, 1, 0]);
  assert.equal(state.salesEvents[0].testOnly, true);
  assert.equal(state.salesEvents[0].amountCents, 10000);
  assert.deepEqual(f.app.printing.list(), [attempt]);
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
  assert.equal(bootstrap.body.data.mode, 'FIRST_DEVICE_TEST');
  assert.equal(Object.hasOwn(bootstrap.body.data, 'appPaperPreview'), false);
  assert.equal(bootstrap.body.data.customerHistoryReturn.canSave, false);
  assert.equal(bootstrap.cookie, null);
  const csrf = bootstrap.body.data.csrfToken;
  const headers = { Cookie: oldCookie, Origin: f.origin, 'X-CSRF-Token': csrf };
  const quote = (await f.call('/api/prices?customerId=C-A&skuId=SKU-S&unit=箱', undefined, cookieHeader)).body.data;
  const input = { operationId: 'w33-device-sale', mode: 'ELECTRONIC', checked: true, customerId: 'C-A',
    items: [{ skuId: 'SKU-S', unit: '箱', quantity: 2, priceCents: quote.priceCents, priceVersion: quote.version }], creditCents: 0, waiverCents: 0 };
  assert.equal((await f.call('/api/app/sales', input, { ...headers, Origin: 'https://elsewhere.invalid' })).status, 403);
  assert.equal((await f.call('/api/app/sales', input, { ...headers, 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await f.call('/api/app/sales', { ...input, mode: 'PAPER' }, headers)).status, 409);
  assert.equal((await f.call('/api/returns', { returnBasis: 'CUSTOMER_HISTORY', operationId: 'return-outside-trial' }, headers)).status, 409);
  assert.equal((await f.call('/api/print-attempts', {}, headers)).status, 409);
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
