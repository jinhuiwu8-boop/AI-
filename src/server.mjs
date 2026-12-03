import http from 'node:http';
import { callbackQuery, callbackBody } from './wecom/http.mjs';
import { readWeComCallbackConfiguration } from './wecom/config.mjs';
export { readWeComCallbackConfiguration } from './wecom/config.mjs';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, mkdirSync, existsSync, lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolve, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore, createEmptyState } from './shared/store.mjs';
import { createCustomerCloudClient } from './customer-cloud-client.mjs';
import { readCloudTestSnapshot } from './test-workspace/cloud-snapshot.mjs';
import { prepareTestProjection, createTestWorkspaceState, applyTestProjection, testWorkbenchView, createTestBusinessPolicy, saveTestPackaging } from './test-workspace/projection.mjs';
import { createDemoState } from './shared/seed.mjs';
import { DomainError } from './shared/errors.mjs';
import { createBusinessService, createMasterDataService } from './business/index.mjs';
import { createDirectSaleService } from './business/direct-sale.mjs';
import { createIntakeService } from './intake/index.mjs';
import { createWeComIntakeDeliveryService } from './intake/delivery.mjs';
import { createWeComIntakeStatusService } from './intake/status.mjs';
import { createDocumentStore } from './documents/store.mjs';
import { createEdgeService } from './edge-cloud/index.mjs';
import { createPrintService } from './printing/index.mjs';
import { createDiagnosticService } from './diagnostics/index.mjs';
import { createWeComProtocol } from './wecom/protocol.mjs';
import { createWeComCallbackService } from './wecom/inbox.mjs';
import { createSourcePairingService } from './sources/pairing.mjs';
import { createCommandRecognitionProvider } from './app-recognition/provider.mjs';
import { createAppRecognitionService } from './app-recognition/service.mjs';
import { APP_COOKIE, openFirstDeviceAccess } from './app-auth/first-device.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const boss = Object.freeze({ id: 'local-owner', role: 'boss', active: true });
const MAX_BODY = 512 * 1024;
const constantEqual = (a, b) => {
  if (typeof a !== 'string') return false;
  const first = Buffer.from(a), second = Buffer.from(b);
  return first.length === second.length && timingSafeEqual(first, second);
};
function pathId(value) {
  try { return decodeURIComponent(value); }
  catch { throw new DomainError('INVALID_PATH', '路径编码无效', 400); }
}

function body(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw new DomainError('JSON_REQUIRED', '请使用JSON请求', 415);
  return new Promise((resolveBody, reject) => {
    const chunks = []; let size = 0; let rejected = false;
    req.on('data', chunk => {
      if (rejected) return;
      size += chunk.length;
      if (size > MAX_BODY) { rejected = true; reject(new DomainError('BODY_TOO_LARGE', '内容过大，请减少明细', 413)); return; }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (rejected) return;
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Not an object');
        resolveBody(value);
      } catch { reject(new DomainError('INVALID_JSON', '请求内容无效', 400)); }
    });
  });
}

export function createApplication({ dataDirectory = join(projectRoot, 'data', 'local'), pythonPath, now = () => new Date().toISOString(), wecomCallback, sourcePairingScope, workflow = 'APP_DIRECT', initialDataMode = 'DEMO', customerCloud, testWorkbench, appRecognition, appAccess } = {}) {
  if (!['APP_DIRECT', 'LEGACY_WECOM'].includes(workflow)) throw new DomainError('INVALID_WORKFLOW', '开单流程配置无效', 503);
  const appDirect = workflow === 'APP_DIRECT';
  if (appAccess !== undefined && (appAccess?.profile !== 'FIRST_DEVICE_TEST' || !appDirect || initialDataMode !== 'DEMO' || customerCloud)) {
    throw new DomainError('APP_ACCESS_SCOPE_INVALID', '首台授权目前仅支持独立合成联调库', 503);
  }
  if (!['DEMO', 'EMPTY'].includes(initialDataMode) || (customerCloud && (initialDataMode !== 'EMPTY' || !appDirect))) {
    throw new DomainError('CUSTOMER_CLOUD_CONFIG_INVALID', '客户云窗口必须使用独立空数据模式', 503);
  }
  const cloudCustomers = customerCloud ? createCustomerCloudClient(customerCloud) : null;
  if (testWorkbench && (!cloudCustomers || initialDataMode !== 'EMPTY' || typeof testWorkbench.workspaceId !== 'string' || !/^[A-Za-z0-9._-]{8,100}$/.test(testWorkbench.workspaceId) || testWorkbench.snapshot?.instanceId !== customerCloud.instanceId)) throw new DomainError('TEST_WORKSPACE_INVALID', '真实客户测试空间配置不符', 503);
  const sourceProjection = testWorkbench ? prepareTestProjection(testWorkbench.snapshot) : null;
  const customerOnly = Boolean(cloudCustomers && !testWorkbench);
  if (appRecognition !== undefined && !testWorkbench) throw new DomainError('RECOGNITION_SCOPE_DISABLED', '识别私有配置仅用于独立APP测试空间。', 503);
  const recognitionProvider = createCommandRecognitionProvider(appRecognition);
  const localFilename = join(dataDirectory, 'billing.sqlite');
  const appAccessFilename = join(dataDirectory, 'first-device.sqlite');
  const hasBillingFile = existsSync(localFilename);
  const hasAppAccessFile = existsSync(appAccessFilename);
  const invalidAppAccessScope = () => new DomainError('APP_ACCESS_SCOPE_INVALID', '首台授权库与联调订单库须成对保留', 503);
  if ((!appAccess && hasAppAccessFile) || (appAccess && hasBillingFile !== hasAppAccessFile)) throw invalidAppAccessScope();
  if (hasBillingFile) {
    let probe;
    let previousScope;
    try {
      if (appAccess && lstatSync(localFilename).isSymbolicLink()) throw new Error('Invalid isolated database path');
      probe = new DatabaseSync(localFilename, { readOnly: true });
      const row = probe.prepare('SELECT schema_version,body FROM local_state WHERE id=1').get();
      if (row?.schema_version === 1) previousScope = JSON.parse(row.body).uiScope;
    } catch {
      if (appAccess) throw invalidAppAccessScope();
    } finally { probe?.close(); }
    if (Boolean(appAccess) !== (previousScope === 'FIRST_DEVICE_TEST')) throw invalidAppAccessScope();
  }
  if (cloudCustomers && existsSync(localFilename)) {
    if (lstatSync(localFilename).isSymbolicLink()) throw new DomainError('CUSTOMER_CLOUD_CONFIG_INVALID', '客户云窗口目录无效', 503);
    let probe;
    try {
      probe = new DatabaseSync(localFilename, { readOnly: true });
      const row = probe.prepare('SELECT schema_version,body FROM local_state WHERE id=1').get();
      const prior = JSON.parse(row.body);
      if (testWorkbench) {
        if (row.schema_version !== 1 || prior.uiScope !== 'REAL_CUSTOMER_SOURCE_TEST' || prior.testWorkbench?.workspaceId !== testWorkbench.workspaceId || prior.testWorkbench?.cloudInstanceId !== customerCloud.instanceId) throw new Error('Wrong test workspace identity');
      } else if (row.schema_version !== 1 || prior.uiScope !== 'CUSTOMER_DATA_ONLY' || prior.customerCloudInstanceId !== customerCloud.instanceId ||
          ['customers', 'products', 'orders', 'salesEvents', 'priceEvents', 'printAttempts'].some(key => !Array.isArray(prior[key]) || prior[key].length) || Object.keys(prior.prices ?? {}).length) throw new Error('Not empty UI state');
    } catch { throw new DomainError('CUSTOMER_CLOUD_CONFIG_INVALID', '客户云窗口不能复用旧业务库或合成库', 503); }
    finally { probe?.close(); }
  }
  if (appDirect && (wecomCallback !== undefined || sourcePairingScope !== undefined)) {
    throw new DomainError('LEGACY_INTAKE_DISABLED', 'APP直接开单不接受旧微信配置；历史离线验证须显式使用旧流程。', 503);
  }
  const callbackProtocol = wecomCallback === undefined ? null : createWeComProtocol({ ...wecomCallback, now });
  if (wecomCallback?.keyId !== undefined && (typeof wecomCallback.keyId !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(wecomCallback.keyId))) {
    throw new DomainError('WECOM_CONFIG_INVALID', '企微密钥标识无效', 503);
  }
  const suppliedPairingScope = sourcePairingScope ?? (wecomCallback ? { receiveId: wecomCallback.receiveId, allowedOpenKfIds: wecomCallback.allowedOpenKfIds } : undefined);
  if (suppliedPairingScope && (typeof suppliedPairingScope.receiveId !== 'string' || !suppliedPairingScope.receiveId.trim()
    || !Array.isArray(suppliedPairingScope.allowedOpenKfIds) || !suppliedPairingScope.allowedOpenKfIds.length
    || suppliedPairingScope.allowedOpenKfIds.some(value => typeof value !== 'string' || !value.trim())
    || (wecomCallback && (suppliedPairingScope.receiveId !== wecomCallback.receiveId
      || suppliedPairingScope.allowedOpenKfIds.some(value => !wecomCallback.allowedOpenKfIds.includes(value)))))) {
    throw new DomainError('SOURCE_PAIRING_CONFIG_INVALID', '来源配对范围与企微配置不一致', 503);
  }
  const pairingScope = suppliedPairingScope ? Object.freeze({ receiveId: suppliedPairingScope.receiveId,
    allowedOpenKfIds: Object.freeze([...suppliedPairingScope.allowedOpenKfIds]) }) : undefined;
  mkdirSync(dataDirectory, { recursive: true });
  const initialState = testWorkbench ? createTestWorkspaceState(sourceProjection, { workspaceId: testWorkbench.workspaceId }) : initialDataMode === 'DEMO' ? createDemoState() : createEmptyState();
  if (customerOnly) Object.assign(initialState, { uiScope: 'CUSTOMER_DATA_ONLY', customerCloudInstanceId: customerCloud.instanceId });
  if (appAccess) initialState.uiScope = 'FIRST_DEVICE_TEST';
  if (appAccess && existsSync(appAccessFilename) && lstatSync(appAccessFilename).isSymbolicLink()) throw new DomainError('APP_ACCESS_SCOPE_INVALID', '授权库路径无效', 503);
  const phoneAccess = appAccess ? openFirstDeviceAccess({ ...appAccess, now, filename: appAccessFilename }) : null;
  let store;
  try { store = createStore({ filename: localFilename, initialState }); }
  catch (error) { phoneAccess?.close(); throw error; }
  const recognition = createAppRecognitionService({ store, provider: recognitionProvider, now });
  const documents = createDocumentStore({ directory: join(dataDirectory, 'documents'), pythonPath });
  const workspacePolicy = testWorkbench ? createTestBusinessPolicy({ workspaceId: testWorkbench.workspaceId, instanceId: customerCloud.instanceId }) : null;
  const business = createBusinessService({ store, documentStore: documents, now, workspacePolicy });
  const intake = createIntakeService({ store, now });
  const masters = createMasterDataService({ store, now });
  const edge = createEdgeService({ store, now });
  const printing = createPrintService({ store, documentStore: documents, now,
    authenticateDevice: credentials => edge.authenticate(credentials, 'PRINT') });
  const directSales = createDirectSaleService({ business, printing });
  const diagnostics = createDiagnosticService({ store, documentStore: documents, now, workflow });
  const wecom = createWeComCallbackService({ store, protocol: callbackProtocol, keyId: wecomCallback?.keyId, now });
  let sourcePairing, wecomIntake, wecomIntakeStatus;
  try {
    sourcePairing = pairingScope ? createSourcePairingService({ store, ...pairingScope, now }) : null;
    wecomIntake = pairingScope ? createWeComIntakeDeliveryService({ store, ...pairingScope, intake, now }) : null;
    wecomIntakeStatus = pairingScope ? createWeComIntakeStatusService({ store, ...pairingScope, now }) : null;
  }
  catch (error) { store.close(); throw error; }
  const pairingView = () => sourcePairing ? { configured: true, registrations: sourcePairing.list(boss),
    accounts: pairingScope.allowedOpenKfIds.map((openKfId, index) => ({ openKfId, label: pairingScope.allowedOpenKfIds.length === 1 ? '店内客服' : `店内客服 ${index + 1}` })) }
    : { configured: false, reason: '企微来源绑定尚未配置，暂不能授权转单。', accounts: [], registrations: [] };
  const csrf = randomBytes(32).toString('hex');
  const session = randomBytes(32).toString('hex');
  // Cookies do not distinguish ports. Separate local workspaces must not
  // invalidate each other when the desktop and phone test views stay open.
  const sessionCookieName = `billing_local_session_${createHash('sha256').update(resolve(dataDirectory)).digest('hex').slice(0, 12)}`;
  for (const [customerId, skuId, priceCents] of (initialDataMode === 'DEMO' ? [['C-A','SKU-S',10000], ['C-B','SKU-S',10000], ['C-A','SKU-T',6000], ['C-B','SKU-T',6000]] : [])) {
    const quote = business.quote({ customerId, skuId, unit: '箱' });
    if (quote.priceCents === null) business.savePrice({ operationId: `seed:${customerId}:${skuId}`, customerId, skuId, unit: '箱', priceCents, expectedVersion: quote.version }, boss);
  }
  let scheduler;
  function publicJobs() {
    return intake.listJobs().map(job => ({
      id: job.id, batchId: job.batchId, batchVersion: job.batchVersion,
      sourceId: job.sourceId, conversationId: job.conversationId, customerHint: job.customerHint,
      messageIds: job.messageIds, status: job.status, createdAt: job.createdAt,
      candidate: job.candidate, candidateVersion: job.candidateVersion,
      completedAt: job.completedAt, reviewOrderId: job.reviewOrderId,
    }));
  }
  function reviewDraft(id) {
    const state = store.read();
    const job = state.edgeJobs.find(item => item.id === id);
    if (!job) throw new DomainError('NOT_FOUND', '识别任务不存在', 404);
    if (job.status !== 'AWAITING_REVIEW' || !job.candidateVersion) throw new DomainError('REVIEW_NOT_READY', '任务尚未完成识别或已被人工确认', 409);
    const originalMessages = state.messages.filter(message => message.sourceId === job.sourceId
      && message.conversationId === job.conversationId && message.result?.batchId === job.batchId
      && job.messageIds.includes(message.messageId)).map(message => ({
        messageId: message.messageId, type: message.type, text: message.text,
        customerHint: message.customerHint, media: message.media, receivedAt: message.receivedAt,
      }));
    return { sourceJobId: job.id, candidateVersion: job.candidateVersion,
      draft: { customerId: job.candidate.customerId, items: job.candidate.items },
      issues: job.candidate.issues, originalMessages };
  }
  function deviceCredentials(req) {
    const authorization = req.headers.authorization;
    return { deviceId: req.headers['x-device-id'], token: typeof authorization === 'string'
      && /^Bearer [^\s]+$/.test(authorization) ? authorization.slice(7) : undefined };
  }
  function json(res, data, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify({ ok: true, data }));
  }
  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? '';
      const hostName = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
      if (!['127.0.0.1','localhost','::1'].includes(hostName)) throw new DomainError('LOCAL_ONLY', '本开发版只接受本机访问', 403);
      const url = new URL(req.url, `http://${host}`);
      if (req.headers['sec-fetch-site'] === 'cross-site') throw new DomainError('CROSS_SITE', '请从本系统页面操作', 403);
      if (phoneAccess && req.method === 'POST' && url.pathname.startsWith('/api/app-access/')) {
        if (req.headers.origin && req.headers.origin !== phoneAccess.origin) throw new DomainError('ORIGIN_REJECTED', '来源不符', 403);
        if (url.pathname === '/api/app-access/revoke') {
          if (req.headers.origin !== phoneAccess.origin) throw new DomainError('ORIGIN_REJECTED', '来源不符', 403);
          phoneAccess.revoke(req.headers.cookie, req.headers['x-csrf-token']);
          res.setHeader('Set-Cookie', `${APP_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`);
          return json(res, { revoked: true });
        }
        const input = await body(req);
        if (url.pathname === '/api/app-access/challenge') return json(res, phoneAccess.challenge(input));
        if (url.pathname === '/api/app-access/approve') return json(res, phoneAccess.approve(input));
        if (url.pathname === '/api/app-access/claim') {
          res.setHeader('Set-Cookie', phoneAccess.claim(input));
          return json(res, { authorized: true });
        }
        throw new DomainError('NOT_FOUND', '授权接口不存在', 404);
      }
      if (url.pathname === '/callbacks/wecom/kf') {
        if (appDirect) throw new DomainError('LEGACY_INTAKE_RETIRED', '当前使用APP直接开单，微信接收已退出。', 410);
        if (!callbackProtocol) throw new DomainError('WECOM_NOT_CONFIGURED', '企微回调尚未配置', 503);
        let reply;
        if (req.method === 'GET') reply = wecom.verifyUrl(callbackQuery(url, true));
        else if (req.method === 'POST') {
          const query = callbackQuery(url, false), xml = await callbackBody(req);
          wecom.receive({ ...query, xml }); reply = 'success';
        } else throw new DomainError('METHOD_NOT_ALLOWED', '回调仅支持GET或POST', 405);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return res.end(reply);
      }
      if (url.pathname.startsWith('/api/')) {
        if (url.pathname.startsWith('/api/edge/')) {
          if (testWorkbench || phoneAccess) throw new DomainError('TEST_DEVICE_DISABLED', '测试工作台不连接或投递真实设备。', 403);
          if (appDirect && url.pathname.startsWith('/api/edge/inference/')) throw new DomainError('LEGACY_INTAKE_RETIRED', '旧转发识别任务已退出APP直接开单流程。', 410);
          const credentials = deviceCredentials(req);
          const printFile = /^\/api\/edge\/print\/([^/]+)\/document$/.exec(url.pathname);
          if (req.method === 'GET' && printFile) {
            const attempt = printing.readableAttempt({ ...credentials, attemptId: pathId(printFile[1]), leaseToken: req.headers['x-print-lease-token'] });
            const bytes = documents.read(attempt.documentId, 'pdf');
            if (createHash('sha256').update(bytes).digest('hex') !== attempt.documentSha256) throw new DomainError('DOCUMENT_INTEGRITY_FAILED', '打印文件摘要不符', 503);
            res.writeHead(200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
            return res.end(bytes);
          }
          if (req.method !== 'POST') throw new DomainError('METHOD_NOT_ALLOWED', '设备接口须用POST', 405);
          const input = await body(req);
          if (url.pathname === '/api/edge/inference/claim') return json(res, edge.claimInference(credentials));
          if (url.pathname === '/api/edge/inference/renew') return json(res, edge.renewInference({ ...input, ...credentials }));
          if (url.pathname === '/api/edge/inference/complete') return json(res, edge.completeInference({ ...input, ...credentials }));
          if (url.pathname === '/api/edge/print/claim') return json(res, printing.claimPrint(credentials));
          if (url.pathname === '/api/edge/print/result') return json(res, printing.markSubmitted({ ...input, ...credentials }, credentials));
          if (url.pathname === '/api/edge/print/reconcile') return json(res, printing.reconcileReceipt({ ...input, ...credentials }, credentials));
          throw new DomainError('NOT_FOUND', '设备接口不存在', 404);
        }
        const phoneSession = phoneAccess?.session(req.headers.cookie);
        if (req.method === 'GET' && url.pathname === '/api/bootstrap') {
          if (!phoneSession) res.setHeader('Set-Cookie', `${sessionCookieName}=${session}; HttpOnly; SameSite=Strict; Path=/`);
          const state = store.read();
          return json(res, { mode: phoneSession ? 'FIRST_DEVICE_TEST' : 'LOCAL_DEVELOPMENT', workflow, csrfToken: phoneSession?.csrf ?? csrf,
            customerCloud: cloudCustomers ? { enabled: true, scope: 'CUSTOMER_DATA_ONLY' } : { enabled: false }, customers: state.customers, products: state.products,
            ...(testWorkbench ? { testWorkbench: testWorkbenchView(state) } : {}),
            ...(testWorkbench && appDirect ? { appRecognitionReview: { supported: true, scope: 'TEST_ONLY' } } : {}),
            customerHistoryReturn: { canSave: false, unavailableReason: '退货数量规则尚未确认，当前可核对预览，暂不能保存。' },
            prices: Object.values(state.prices), stats: business.getStats(), orders: business.listOrders(),
            batches: appDirect ? [] : intake.listBatches(), jobs: appDirect ? [] : publicJobs(), printAttempts: printing.list(),
            devices: edge.listDevices(), correctionSampleCount: state.correctionSamples.length });
        }
        const cookie = (req.headers.cookie ?? '').split(';').map(s => s.trim()).find(s => s.startsWith(`${sessionCookieName}=`))?.slice(sessionCookieName.length + 1);
        if (!phoneSession && !constantEqual(cookie, session)) throw new DomainError('SESSION_REQUIRED', '本地会话已失效，请刷新页面', 401);
        if (req.method === 'GET' && url.pathname === '/api/app-recognition/status') return json(res, recognition.status());
        if (cloudCustomers && req.method === 'GET' && url.pathname.startsWith('/api/customer-data/')) {
          const entries = [...url.searchParams.entries()];
          if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new DomainError('INVALID_QUERY', '客户查询参数重复', 400);
          if (url.pathname === '/api/customer-data/status' && !entries.length) return json(res, await cloudCustomers.status());
          if (url.pathname === '/api/customer-data/customers') return json(res, await cloudCustomers.list(Object.fromEntries(entries)));
          const prices = /^\/api\/customer-data\/customers\/([A-Za-z0-9-]{1,100})\/prices$/.exec(url.pathname);
          if (prices) return json(res, await cloudCustomers.prices(prices[1], Object.fromEntries(entries)));
          const customer = /^\/api\/customer-data\/customers\/([A-Za-z0-9-]{1,100})$/.exec(url.pathname);
          if (customer && !entries.length) return json(res, await cloudCustomers.get(customer[1]));
          throw new DomainError('NOT_FOUND', '客户资料接口不存在', 404);
        }
        if (appDirect && ['/api/intake/', '/api/review-jobs/', '/api/source-pairing'].some(prefix => url.pathname.startsWith(prefix))) {
          throw new DomainError('LEGACY_INTAKE_RETIRED', '当前使用APP直接开单，旧微信来源与待核入口已退出。', 410);
        }
        if (req.method === 'GET' && url.pathname === '/api/source-pairing') return json(res, pairingView());
        if (req.method === 'POST') {
          if (phoneAccess) {
            if (!constantEqual(req.headers['x-csrf-token'], phoneSession.csrf)) throw new DomainError('CSRF_REQUIRED', '操作校验已失效，请刷新后重试', 403);
            if (req.headers.origin !== phoneAccess.origin) throw new DomainError('ORIGIN_REJECTED', '来源不符', 403);
            if (url.pathname !== '/api/app/sales') throw new DomainError('APP_ACCESS_TEST_SCOPE', '首台授权联调仅允许保存电子测试单', 409);
            const input = await body(req);
            phoneAccess.session(req.headers.cookie);
            if (input.mode !== 'ELECTRONIC' || Object.hasOwn(input, 'appRecognition')) throw new DomainError('APP_ACCESS_TEST_SCOPE', '首台授权联调仅支持手动电子测试单', 409);
            return json(res, directSales.submit(input, phoneAccess.actor));
          }
          if (!constantEqual(req.headers['x-csrf-token'], csrf)) throw new DomainError('CSRF_REQUIRED', '操作校验已失效，请刷新后重试', 403);
          if (['/api/app-recognition/text', '/api/app-recognition/voice'].includes(url.pathname) && req.headers.origin !== `http://${host}`) throw new DomainError('ORIGIN_REJECTED', '识别请求必须来自本系统当前页面。', 403);
          if (req.headers.origin && req.headers.origin !== `http://${host}`) throw new DomainError('ORIGIN_REJECTED', '来源不符', 403);
          if (url.pathname === '/api/app-recognition/voice') {
            const limit = recognition.status().limits.maxAudioBytes;
            const audioMimeType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
            const audio = await new Promise((ready, reject) => {
              const chunks = []; let size = 0, failed = false;
              req.on('data', chunk => { if (failed) return; size += chunk.length; if (size > limit) { failed = true; reject(new DomainError('RECOGNITION_AUDIO_TOO_LARGE', '录音超出当前入口大小，请分段后识别。', 413)); } else chunks.push(chunk); });
              req.on('error', reject); req.on('aborted', () => reject(new DomainError('RECOGNITION_AUDIO_INCOMPLETE', '录音上传未完成，请保留原录音重试。')));
              req.on('end', () => { if (!failed) ready(Buffer.concat(chunks)); });
            });
            return json(res, await recognition.recognize({ operationId: req.headers['x-operation-id'], inputType: 'VOICE', audio, audioMimeType,
              ...(req.headers['x-recognition-customer'] ? { customerId: req.headers['x-recognition-customer'] } : {}) }, boss));
          }
          const input = await body(req);
          if (Object.hasOwn(input, 'appRecognition')) {
            if (url.pathname !== '/api/app/sales' || !appDirect || !testWorkbench) throw new DomainError('APP_RECOGNITION_SOURCE_FORBIDDEN', 'APP识别引用仅用于当前测试空间的新销售。', 409);
            if (req.headers.origin !== `http://${host}`) throw new DomainError('ORIGIN_REJECTED', '识别关联开单须来自本系统当前页面。', 403);
          }
          if (url.pathname === '/api/app-recognition/text') {
            if (Object.keys(input).some(key => !['operationId', 'text', 'customerId'].includes(key))) throw new DomainError('INVALID_INPUT', '识别请求只接受文字及已选客户。');
            return json(res, await recognition.recognize({ ...input, inputType: 'TEXT' }, boss));
          }
          if (testWorkbench && url.pathname === '/api/test-workbench/refresh') {
            if (Object.keys(input).some(key => key !== 'operationId') || typeof input.operationId !== 'string' || !input.operationId.trim()) throw new DomainError('INVALID_INPUT', '测试资料同步操作无效');
            const snapshot = await readCloudTestSnapshot(cloudCustomers, { instanceId: customerCloud.instanceId, now });
            return json(res, applyTestProjection(store, prepareTestProjection(snapshot), { operationId: input.operationId }));
          }
          if (testWorkbench && url.pathname === '/api/test-workbench/packaging') {
            const product = saveTestPackaging(store, input, { now, actor: boss });
            return json(res, { product, testWorkbench: testWorkbenchView(store.read()) });
          }
          if (cloudCustomers) {
            if (url.pathname === '/api/customers' || url.pathname === '/api/customer-data/customers') return json(res, await cloudCustomers.save(input));
            if (customerOnly) throw new DomainError('CUSTOMER_DATA_SCOPE_ONLY', '当前窗口用于云端客户资料，开单和其他功能请使用对应测试入口', 409);
          }
          if (testWorkbench && (url.pathname === '/api/returns' || url.pathname === '/api/products' || url.pathname === '/api/devices' || url.pathname.startsWith('/api/devices/') || url.pathname.startsWith('/api/intake/') || url.pathname.startsWith('/api/source-pairing/'))) throw new DomainError('TEST_WORKSPACE_SCOPE', '测试来源主档请用专用补齐入口；退货保存和设备接入仍关闭。', 409);
          if (url.pathname.startsWith('/api/source-pairing/')) {
            if (!sourcePairing) throw new DomainError('SOURCE_PAIRING_NOT_CONFIGURED', '企微来源绑定尚未配置，暂不能授权转单。', 503);
            if (url.pathname === '/api/source-pairing/register') return json(res, sourcePairing.register(input, boss));
            if (url.pathname === '/api/source-pairing/issue') return json(res, sourcePairing.issue(input, boss));
            if (url.pathname === '/api/source-pairing/confirm') return json(res, sourcePairing.confirm(input, boss));
            if (url.pathname === '/api/source-pairing/revoke') return json(res, sourcePairing.revoke(input, boss));
            if (url.pathname === '/api/source-pairing/observe') {
              if (Object.keys(input).length) throw new DomainError('SOURCE_PAIRING_INPUT_INVALID', '核对来源只读取已接收的验证消息', 400);
              const state = store.read(), hashes = new Set((state.sourcePairingChallenges ?? [])
                .filter(row => row.receiveId === pairingScope.receiveId && ['WAITING', 'CANDIDATE'].includes(row.status)).map(row => row.challengeHash));
              const messages = state.wecomMessages.filter(row => row.receiveId === pairingScope.receiveId && row.classification === 'CONTROL'
                && row.controlType === 'SOURCE_PAIRING' && hashes.has(row.challengeHash)).slice(0, 100);
              for (const message of messages) sourcePairing.observe({ messageKey: message.messageKey });
              return json(res, { ...pairingView(), scanned: messages.length });
            }
            throw new DomainError('NOT_FOUND', '来源接口不存在', 404);
          }
          if (url.pathname === '/api/prices/save') return json(res, business.savePrice(input, boss));
          if (url.pathname === '/api/prices/restore') return json(res, business.restorePrice(input, boss));
          if (url.pathname === '/api/app/sales') return json(res, directSales.submit(input, boss));
          if (url.pathname === '/api/sales') {
            if (appDirect && (Object.hasOwn(input, 'sourceJobId') || Object.hasOwn(input, 'candidateVersion'))) throw new DomainError('LEGACY_INTAKE_RETIRED', 'APP直接开单不接受旧转发识别来源。', 410);
            return json(res, business.createSale(input, boss));
          }
          if (url.pathname === '/api/returns') return json(res, business.createReturn(input, boss));
          if (url.pathname === '/api/intake/messages') return json(res, intake.receive(input));
          if (url.pathname === '/api/customers') return json(res, masters.saveCustomer(input, boss));
          if (url.pathname === '/api/products') return json(res, masters.saveProduct(input, boss));
          if (url.pathname === '/api/devices') return json(res, edge.registerDevice(input, boss));
          const revoke = /^\/api\/devices\/([^/]+)\/revoke$/.exec(url.pathname);
          if (revoke) return json(res, edge.revokeDevice({ ...input, deviceId: pathId(revoke[1]) }, boss));
          const correction = /^\/api\/orders\/([^/]+)\/corrections$/.exec(url.pathname);
          if (correction) return json(res, business.correctSale(pathId(correction[1]), input, boss));
          if (url.pathname === '/api/print-attempts') return json(res, printing.queue(input, boss));
          const paper = /^\/api\/print-attempts\/([^/]+)\/paper$/.exec(url.pathname);
          if (paper) return json(res, printing.confirmPaper({ ...input, attemptId: pathId(paper[1]) }, boss));
          const reprint = /^\/api\/print-attempts\/([^/]+)\/reprint$/.exec(url.pathname);
          if (reprint) return json(res, printing.reprint({ ...input, attemptId: pathId(reprint[1]) }, boss));
          throw new DomainError('NOT_FOUND', '接口不存在', 404);
        }
        if (req.method !== 'GET') throw new DomainError('METHOD_NOT_ALLOWED', '请求方式不支持', 405);
        if (url.pathname === '/api/diagnostics') return json(res, diagnostics.run());
        if (url.pathname === '/api/prices') return json(res, business.quote(Object.fromEntries(url.searchParams)));
        if (url.pathname === '/api/return-prices') return json(res, business.returnQuote(Object.fromEntries(url.searchParams)));
        if (url.pathname === '/api/orders') return json(res, masters.queryOrders(Object.fromEntries(url.searchParams)));
        if (url.pathname === '/api/stats') return json(res, masters.getPeriodStats(Object.fromEntries(url.searchParams)));
        if (url.pathname === '/api/intake/status') {
          const entries = [...url.searchParams.entries()];
          if (entries.some(([key, value]) => !['offset', 'limit'].includes(key) || !/^(0|[1-9][0-9]*)$/.test(value))
            || new Set(entries.map(([key]) => key)).size !== entries.length) throw new DomainError('INVALID_QUERY', '收单状态分页参数无效', 400);
          const offset = Number(url.searchParams.get('offset') ?? 0), limit = Number(url.searchParams.get('limit') ?? 20);
          if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new DomainError('INVALID_QUERY', '收单状态分页参数无效', 400);
          return json(res, wecomIntakeStatus ? wecomIntakeStatus.read({ offset, limit }) : {
            configured: false, checkedAt: new Date(now()).toISOString(), reason: '企业微信收单尚未配置，暂时无法读取平台收单状态。',
            counts: { readyText: 0, waitingMedia: 0, held: 0, blocked: 0, authorizationChanged: 0, timeBoundary: 0, notAuthorized: 0, unsupported: 0, delivered: 0 },
            total: 0, offset, limit, nextOffset: null, items: [],
          });
        }
        if (url.pathname === '/api/customers/match') {
          if (customerOnly) {
            const result = await cloudCustomers.list({ q: url.searchParams.get('q') ?? '', limit: '5' });
            return json(res, { candidates: result.items.map(row => ({ customerId: row.id, name: row.name, address: row.address ?? '', reason: 'CLOUD_SEARCH' })), ambiguous: result.total > 1 });
          }
          return json(res, masters.matchCustomer(url.searchParams.get('q')));
        }
        if (url.pathname === '/api/devices') return json(res, edge.listDevices());
        if (url.pathname === '/api/print-attempts') return json(res, printing.list());
        const review = /^\/api\/review-jobs\/([^/]+)$/.exec(url.pathname);
        if (review) return json(res, reviewDraft(pathId(review[1])));
        const document = /^\/api\/documents\/([a-f0-9-]{36})\.(png|pdf)$/.exec(url.pathname);
        if (document) {
          const state = store.read();
          const mimeType = document[2] === 'pdf' ? 'application/pdf' : 'image/png';
          const known = [...state.orders.flatMap(o => [o.document, ...(o.revisions ?? []).map(v => v.document)]),
            ...state.printAttempts.map(attempt => attempt.document)].find(value => value?.id === document[1] && value.mimeType === mimeType);
          if (!known) throw new DomainError('NOT_FOUND', '单据不存在', 404);
          const bytes = documents.read(document[1], document[2]);
          if (createHash('sha256').update(bytes).digest('hex') !== known.sha256) throw new DomainError('DOCUMENT_INTEGRITY_FAILED', '单据文件摘要不符，请检查存储', 503);
          res.writeHead(200, { 'Content-Type': mimeType, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
          return res.end(bytes);
        }
        const order = /^\/api\/orders\/([^/]+)$/.exec(url.pathname);
        if (order) return json(res, business.getOrder(pathId(order[1])));
        throw new DomainError('NOT_FOUND', '接口不存在', 404);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new DomainError('METHOD_NOT_ALLOWED', '请求方式不支持', 405);
      if (phoneAccess && url.pathname === '/mobile') phoneAccess.session(req.headers.cookie);
      const staticFiles = new Map([['/','index.html'],['/app.mjs','app.mjs'],['/style.css','style.css'],['/source-pairing.mjs','source-pairing.mjs'],['/intake-status.mjs','intake-status.mjs'],
        ['/mobile','mobile.html'], ['/mobile-app.mjs','mobile-app.mjs'], ['/mobile.css','mobile.css'], ['/cloud-customers.mjs','cloud-customers.mjs'], ['/test-workbench.mjs','test-workbench.mjs'], ['/app-recognition.mjs','app-recognition.mjs'],
        ['/mobile-test','mobile-test.html'], ['/mobile-test.mjs','mobile-test.mjs'], ['/mobile-test.css','mobile-test.css']]);
      const name = staticFiles.get(url.pathname);
      if (!name) throw new DomainError('NOT_FOUND', '页面不存在', 404);
      const content = readFileSync(join(projectRoot, 'web', name));
      const type = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' }[extname(name)];
      // Only the explicit phone test view may be embedded by this same origin.
      // The normal business page and the test shell remain protected against
      // framing by another origin; the shell can only load local frames.
      const phoneFrame = url.pathname === '/mobile' && url.searchParams.get('mobile-test') === '1';
      const frameSources = url.pathname === '/mobile-test' ? "; frame-src 'self'" : '';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': `default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors ${phoneFrame ? "'self'" : "'none'"}; base-uri 'none'; form-action 'self'${frameSources}` });
      res.end(req.method === 'HEAD' ? undefined : content);
    } catch (error) {
      const expected = error instanceof DomainError;
      const status = expected ? error.status : 500;
      if (!expected) console.error('Local request failure:', error.message);
      if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: { code: expected ? error.code : 'INTERNAL_ERROR', message: expected ? error.message : '处理失败，请保留原操作后重试', details: expected ? error.details : {} } }));
    }
  });
  return { server, store, business, directSales, intake, masters, edge, printing, diagnostics, wecom, sourcePairing, wecomIntake, wecomIntakeStatus, recognition,
    async start({ port = 0 } = {}) {
      if (!appDirect) intake.sealDue();
      if (!cloudCustomers && !testWorkbench && !phoneAccess) {
        printing.expireClaims();
        scheduler = setInterval(() => { try { if (!appDirect) intake.sealDue(); printing.expireClaims(); } catch (error) { console.error('Local scheduler:', error.message); } }, 1000);
        scheduler.unref();
      }
      await new Promise((ready, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', ready); });
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() { clearInterval(scheduler); await new Promise(resolveClose => server.listening ? server.close(resolveClose) : resolveClose()); store.close(); phoneAccess?.close(); },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mobileTest = process.argv.includes('--mobile-test');
  const port = Number(process.env.BILLING_PORT ?? (mobileTest ? '3213' : '3210'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('BILLING_PORT must be 1..65535');
  // Normal launches never load retired WeChat credentials or start its intake.
  const app = createApplication({ ...(mobileTest ? { dataDirectory: join(projectRoot, 'data', 'mobile-test') } : {}) });
  const address = await app.start({ port });
  console.log(mobileTest ? `手机端操作测试（独立测试数据）：http://localhost:${port}/mobile-test` : `本地开发版（合成样例）：${address}`);
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, async () => { await app.close(); process.exit(0); });
}
