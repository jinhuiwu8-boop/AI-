import http from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, openSync, closeSync, fstatSync, readSync } from 'node:fs';
import { resolve, dirname, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError } from '../shared/errors.mjs';
import { openWeComStageStore, validateWeComStageScope } from './stage-profile.mjs';
import { readWeComStageEvidence } from './stage-evidence.mjs';
import { readWeComCallbackConfiguration } from './config.mjs';
import { callbackQuery, callbackBody } from './http.mjs';
import { createWeComProtocol } from './protocol.mjs';
import { createWeComCallbackService } from './inbox.mjs';
import { readWeComTokenConfiguration, createWeComTokenProvider } from './token-provider.mjs';
import { createWeComSyncClient } from './client.mjs';
import { createWeComSyncService } from './sync.mjs';
import { createWeComKeyResolver } from './keyring.mjs';
import { normalizeControlledWeComMessage } from './control.mjs';
import { createIntakeService } from '../intake/index.mjs';
import { createWeComIntakeDeliveryService } from '../intake/delivery.mjs';
import { createWeComIntakeStatusService } from '../intake/status.mjs';
import { createSourcePairingService } from '../sources/pairing.mjs';

const fail = (code = 'CONFIG_INVALID', status = 503) => { throw new DomainError(`WECOM_STAGE_${code}`, '专用测试操作未完成，请核对本地配置和状态。', status); };
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const equal = (a, b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function readWeComStageConfiguration(filename) {
  let fd, value;
  try {
    fd = openSync(filename, 'r');
    if (!fstatSync(fd).isFile()) fail();
    const bytes = Buffer.alloc(16385); let size = 0, count;
    while (size < bytes.length && (count = readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += count;
    if (size > 16384) fail();
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
    const keys = ['profileVersion', 'batchId', 'dataDirectory', 'callbackConfigurationFile', 'tokenConfigurationFile', 'callbackPort', 'adminPort'];
    if (!plain(value) || Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key)) || value.profileVersion !== 1
      || typeof value.dataDirectory !== 'string' || !isAbsolute(value.dataDirectory)
      || ['callbackConfigurationFile', 'tokenConfigurationFile'].some(key => typeof value[key] !== 'string' || !value[key])
      || ['callbackPort', 'adminPort'].some(key => !Number.isSafeInteger(value[key]) || value[key] < 1 || value[key] > 65535) || value.callbackPort === value.adminPort) fail();
    const base = dirname(resolve(filename));
    const callbackFile = resolve(base, value.callbackConfigurationFile), tokenFile = resolve(base, value.tokenConfigurationFile);
    const callback = readWeComCallbackConfiguration(callbackFile);
    const token = readWeComTokenConfiguration(tokenFile);
    const database = join(value.dataDirectory, 'billing.sqlite');
    const paths = [resolve(filename), callbackFile, tokenFile, token.secretFile, token.accessTokenFile, `${token.accessTokenFile}.meta.json`,
      database, database + '-wal', database + '-shm', database + '-journal'].map(path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));
    if (new Set(paths).size !== paths.length) fail();
    if (!Array.isArray(callback.allowedOpenKfIds) || callback.allowedOpenKfIds.length !== 1 || callback.receiveId !== token.receiveId) fail();
    const scope = { batchId: value.batchId, receiveId: callback.receiveId, openKfId: callback.allowedOpenKfIds[0] };
    validateWeComStageScope(scope);
    createWeComProtocol(callback);
    if (callback.keyId !== undefined && !/^[A-Za-z0-9_.-]{1,128}$/.test(callback.keyId)) fail();
    return { ...value, callback, token, ...scope };
  } catch { fail(); }
  finally { if (fd !== undefined) closeSync(fd); }
}

function requestUrl(req) {
  const host = req.headers.host ?? '';
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/.test(host)) fail('LOCAL_ONLY', 403);
  if (typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.startsWith('//')) fail('PATH_INVALID', 400);
  if (req.headers['sec-fetch-site'] === 'cross-site') fail('CROSS_SITE', 403);
  return new URL(req.url, `http://${host}`);
}
function json(res, data) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify({ ok: true, data }));
}
function failure(res, error) {
  const status = error instanceof DomainError ? error.status : 503;
  res.writeHead(Number.isInteger(status) ? status : 503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  // Fixed stage errors only; neither platform nor filesystem error messages reach HTTP.
  res.end(JSON.stringify({ ok: false, error: { code: 'WECOM_STAGE_REQUEST_FAILED', message: '本次操作未完成，请核对配置、会话或当前状态。' } }));
}
async function jsonBody(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) fail('JSON_REQUIRED', 415);
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > 16384) fail('BODY_TOO_LARGE', 413); chunks.push(chunk); }
  try { const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); if (!plain(value)) fail(); return value; }
  catch { fail('JSON_INVALID', 400); }
}

/** No business service or document/print/model execution is constructed here. */
export function createWeComStageRuntime({ config, now = () => new Date().toISOString(), tokenBaseUrl, syncBaseUrl } = {}) {
  if (!plain(config) || config.callback?.receiveId !== config.receiveId || config.token?.receiveId !== config.receiveId
    || config.callback?.allowedOpenKfIds?.length !== 1 || config.callback.allowedOpenKfIds[0] !== config.openKfId) fail();
  const scope = { batchId: config.batchId, receiveId: config.receiveId, openKfId: config.openKfId };
  validateWeComStageScope(scope);
  const protocol = createWeComProtocol({ ...config.callback, now });
  const restoreNotification = createWeComKeyResolver({ keys: [{ keyId: config.callback.keyId ?? 'primary', protocol }] });
  const store = openWeComStageStore({ dataDirectory: config.dataDirectory, ...scope, now });
  const actor = Object.freeze({ id: 'stage-local-operator', active: true, role: 'boss' });
  const intake = createIntakeService({ store, now });
  const wecom = createWeComCallbackService({ store, protocol, keyId: config.callback.keyId, now });
  const options = { store, receiveId: config.receiveId, allowedOpenKfIds: [config.openKfId], now };
  const pairing = createSourcePairingService(options);
  const delivery = createWeComIntakeDeliveryService({ ...options, intake });
  const intakeStatus = createWeComIntakeStatusService(options);
  const csrf = randomBytes(32).toString('hex'), session = randomBytes(32).toString('hex');
  const cookieName = 'billing_stage_' + createHash('sha256').update(resolve(config.dataDirectory)).digest('hex').slice(0, 12);
  const pairingView = () => ({ configured: true, accounts: [{ openKfId: config.openKfId, label: '专用测试客服' }], registrations: pairing.list(actor) });
  const evidence = () => readWeComStageEvidence({ filename: store.filename, ...scope, now });
  let timer, closed = false, started = false;
  const callbackServer = http.createServer(async (req, res) => {
    try {
      const url = requestUrl(req);
      if (req.url.split('?')[0] !== '/callbacks/wecom/kf' || url.pathname !== '/callbacks/wecom/kf') fail('NOT_FOUND', 404);
      let reply;
      if (req.method === 'GET') reply = wecom.verifyUrl(callbackQuery(url, true));
      else if (req.method === 'POST') { const input = callbackQuery(url, false); wecom.receive({ ...input, xml: await callbackBody(req) }); reply = 'success'; }
      else fail('METHOD_NOT_ALLOWED', 405);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(reply);
    } catch (error) { failure(res, error); }
  });
  const assets = new Map([['/', ['stage.html', 'text/html']], ['/stage.html', ['stage.html', 'text/html']],
    ['/stage.mjs', ['stage.mjs', 'text/javascript']], ['/stage.css', ['stage.css', 'text/css']],
    ['/source-pairing.mjs', ['source-pairing.mjs', 'text/javascript']], ['/intake-status.mjs', ['intake-status.mjs', 'text/javascript']]]);
  const adminServer = http.createServer(async (req, res) => {
    try {
      const url = requestUrl(req);
      if (req.method === 'GET' && assets.has(url.pathname) && !url.search) {
        const [filename, type] = assets.get(url.pathname);
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'" });
        return res.end(readFileSync(join(projectRoot, 'web', filename)));
      }
      if (req.method === 'GET' && url.pathname === '/api/stage/bootstrap' && !url.search) {
        res.setHeader('Set-Cookie', `${cookieName}=${session}; HttpOnly; SameSite=Strict; Path=/`);
        return json(res, { mode: 'LOCAL_STAGE_OPERATOR', csrfToken: csrf, batchId: config.batchId });
      }
      const cookie = (req.headers.cookie ?? '').split(';').map(value => value.trim()).find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
      if (!equal(cookie, session)) fail('SESSION_REQUIRED', 401);
      if (req.method === 'GET' && url.pathname === '/api/stage/status' && !url.search) return json(res, evidence());
      if (req.method === 'GET' && url.pathname === '/api/source-pairing' && !url.search) return json(res, pairingView());
      if (req.method === 'GET' && url.pathname === '/api/intake/status') {
        for (const name of url.searchParams.keys()) if (!['offset', 'limit'].includes(name) || url.searchParams.getAll(name).length !== 1) fail('QUERY_INVALID', 400);
        const page = {};
        for (const name of ['offset', 'limit']) if (url.searchParams.has(name)) {
          if (!/^(?:0|[1-9][0-9]{0,8})$/.test(url.searchParams.get(name))) fail('QUERY_INVALID', 400);
          page[name] = Number(url.searchParams.get(name));
        }
        return json(res, intakeStatus.read(page));
      }
      const commands = new Set(['register', 'issue', 'confirm', 'revoke', 'observe']);
      const command = url.pathname.startsWith('/api/source-pairing/') ? url.pathname.slice('/api/source-pairing/'.length) : '';
      if (req.method !== 'POST' || !commands.has(command) || url.search) fail('NOT_FOUND', 404);
      if (!equal(req.headers['x-csrf-token'], csrf) || (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`)) fail('CSRF_REQUIRED', 403);
      const input = await jsonBody(req);
      if (command === 'observe') {
        if (Object.keys(input).length) fail('INPUT_INVALID', 400);
        const state = store.read();
        const hashes = new Set(state.sourcePairingChallenges.filter(row => ['WAITING', 'CANDIDATE'].includes(row.status)).map(row => row.challengeHash));
        const messages = state.wecomMessages.filter(row => row.classification === 'CONTROL' && row.controlType === 'SOURCE_PAIRING' && hashes.has(row.challengeHash)).slice(0, 100);
        for (const row of messages) pairing.observe({ messageKey: row.messageKey });
        return json(res, { ...pairingView(), scanned: messages.length });
      }
      return json(res, pairing[command](input, actor));
    } catch (error) { failure(res, error); }
  });
  const listen = (server, port) => new Promise((done, reject) => {
    const onError = () => { server.off('listening', onListen); reject(new DomainError('WECOM_STAGE_LISTEN_FAILED', '本地测试监听未启动。', 503)); };
    const onListen = () => { server.off('error', onError); done(`http://127.0.0.1:${server.address().port}`); };
    server.once('error', onError); server.once('listening', onListen); server.listen(port, '127.0.0.1');
  });
  const stopServer = server => new Promise(done => { server.closeAllConnections(); server.close(() => done()); });
  return Object.freeze({ store,
    status: evidence,
    deliverOnce: () => delivery.runOnce(),
    sealOnce: () => ({ sealedCount: intake.sealDue().sealedCount }),
    async syncOnce() {
      // Credentials are not even read until this explicit operation.
      const provider = createWeComTokenProvider({ ...config.token, now, ...(tokenBaseUrl ? { baseUrl: tokenBaseUrl } : {}) });
      const client = createWeComSyncClient({ receiveId: config.receiveId, getAccessToken: () => provider.getAccessToken(), ...(syncBaseUrl ? { baseUrl: syncBaseUrl } : {}) });
      return createWeComSyncService({ store, receiveId: config.receiveId, client, restoreNotification, normalizeMessage: normalizeControlledWeComMessage, now }).runOnce({ maxPages: 10 });
    },
    async start({ callbackPort = config.callbackPort, adminPort = config.adminPort, schedule = true } = {}) {
      if (closed || started) fail('LIFECYCLE_INVALID'); started = true;
      try {
        const callbackUrl = await listen(callbackServer, callbackPort);
        const adminUrl = await listen(adminServer, adminPort);
        if (schedule) { timer = setInterval(() => { try { intake.sealDue(); } catch { /* Guard failures stop writes; status will surface unreadable state. */ } }, 1000); timer.unref(); }
        return { callbackUrl, adminUrl, mode: 'LOCAL_STAGE_OPERATOR' };
      } catch (error) { await stopServer(callbackServer); await stopServer(adminServer); store.close(); closed = true; throw error; }
    },
    async close() {
      if (closed) return; closed = true; clearInterval(timer);
      await stopServer(callbackServer); await stopServer(adminServer); store.close();
    },
  });
}
