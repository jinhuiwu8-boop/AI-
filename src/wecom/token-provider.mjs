import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { constants, openSync, fstatSync, readSync, closeSync, mkdirSync, writeFileSync, fsyncSync, renameSync, unlinkSync } from 'node:fs';
import { resolve, dirname, isAbsolute } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

const MAX_CONFIG = 16 * 1024, MAX_SECRET = 4 * 1024, MAX_TOKEN = 4 * 1024;
const HTTP_TIMEOUT_MS = 10000, MAX_RESPONSE = 16 * 1024, REFRESH_MARGIN_MS = 60000, MAX_EXPIRY_SECONDS = 86400;
const sha = value => createHash('sha256').update(value).digest('hex');
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = (value, maximum = 512) => typeof value === 'string' && value.length > 0 && value.length <= maximum && value.isWellFormed() && !/\s|[\u0000-\u001f\u007f]/u.test(value);
const validPath = value => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
const failure = (code, status = 503) => new DomainError(`WECOM_TOKEN_${code}`, '企微接口凭据暂不可用，请保留配置并核对供应状态。', status);
const fail = (code, status) => { throw failure(code, status); };

function readBytes(filename, maximum, { optional = false } = {}) {
  let descriptor;
  try {
    descriptor = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > maximum) fail('FILE_INVALID');
    const bytes = Buffer.alloc(maximum + 1); let length = 0, count;
    while (length < bytes.length && (count = readSync(descriptor, bytes, length, bytes.length - length, null)) > 0) length += count;
    if (length > maximum) fail('FILE_INVALID');
    return bytes.subarray(0, length);
  } catch (error) {
    if (optional && error?.code === 'ENOENT') return null;
    if (error instanceof DomainError) throw error;
    fail('FILE_UNAVAILABLE');
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
}
function decode(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { fail('FILE_INVALID'); }
}
function json(bytes) {
  try { return JSON.parse(decode(bytes)); } catch { fail('FILE_INVALID'); }
}
function opaque(value, maximum) {
  return identifier(value, maximum) && Buffer.byteLength(value, 'utf8') <= maximum;
}
function endpoint(baseUrl) {
  if (typeof baseUrl !== 'string' || !/^https?:\/\/[^/?#\s@]+\/?$/.test(baseUrl) || /[\\\u0000-\u0020\u007f]/.test(baseUrl)) fail('CONFIG_INVALID');
  let url;
  try { url = new URL(baseUrl); } catch { fail('CONFIG_INVALID'); }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') fail('CONFIG_INVALID');
  if (url.origin === 'https://qyapi.weixin.qq.com') return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'http:' || !(host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.')))) fail('CONFIG_INVALID');
  if (host === 'localhost') url.hostname = '127.0.0.1';
  return url;
}

/** Reads only explicitly selected configuration, never the Secret itself. */
export function readWeComTokenConfiguration(filename) {
  if (!validPath(filename)) fail('CONFIG_INVALID');
  const configFilename = resolve(filename);
  let value;
  try { value = json(readBytes(configFilename, MAX_CONFIG)); } catch { fail('CONFIG_INVALID'); }
  if (!plain(value) || Object.keys(value).length !== 3 || Object.keys(value).some(key => !['receiveId', 'secretFile', 'accessTokenFile'].includes(key))
    || !identifier(value.receiveId) || !validPath(value.secretFile) || !validPath(value.accessTokenFile)) fail('CONFIG_INVALID');
  const secretFile = resolve(dirname(configFilename), value.secretFile), accessTokenFile = resolve(dirname(configFilename), value.accessTokenFile);
  const paths = [configFilename, secretFile, accessTokenFile, `${accessTokenFile}.meta.json`].map(pathKey);
  if (new Set(paths).size !== paths.length) fail('CONFIG_INVALID');
  return { receiveId: value.receiveId, secretFile, accessTokenFile };
}

function requestToken(base, receiveId, secret) {
  return new Promise((resolveResult, reject) => {
    let settled = false, request, response;
    const deadline = performance.now() + HTTP_TIMEOUT_MS;
    const finish = (error, value) => {
      if (settled) return;
      if (!error && performance.now() >= deadline) error = failure('TIMEOUT', 504);
      settled = true; clearTimeout(timer);
      if (error) { response?.destroy(); request?.destroy(); reject(error); } else resolveResult(value);
    };
    const timer = setTimeout(() => finish(failure('TIMEOUT', 504)), HTTP_TIMEOUT_MS);
    const url = new URL('/cgi-bin/gettoken', base);
    url.searchParams.set('corpid', receiveId); url.searchParams.set('corpsecret', secret);
    try {
      request = (url.protocol === 'https:' ? https : http).request(url, { method: 'GET', agent: false, rejectUnauthorized: true,
        headers: { Accept: 'application/json', 'Accept-Encoding': 'identity' } }, incoming => {
        response = incoming;
        response.on('aborted', () => finish(failure('TRANSPORT_FAILED', 502)));
        response.on('error', () => finish(failure('TRANSPORT_FAILED', 502)));
        if (settled) { response.destroy(); return; }
        if (response.statusCode >= 300 && response.statusCode < 400) { finish(failure('REDIRECT_REJECTED', 502)); return; }
        if (response.statusCode !== 200) { finish(failure('HTTP_FAILED', 502)); return; }
        if (response.headers['content-encoding'] && response.headers['content-encoding'].toLowerCase() !== 'identity') { finish(failure('RESPONSE_INVALID', 502)); return; }
        const declared = response.headers['content-length'];
        if (declared !== undefined && (!/^[0-9]+$/.test(declared) || Number(declared) > MAX_RESPONSE)) { finish(failure('RESPONSE_TOO_LARGE', 502)); return; }
        const chunks = []; let length = 0;
        response.on('data', chunk => {
          if (settled) return;
          if (performance.now() >= deadline) { finish(failure('TIMEOUT', 504)); return; }
          length += chunk.length;
          if (length > MAX_RESPONSE) { finish(failure('RESPONSE_TOO_LARGE', 502)); return; }
          chunks.push(chunk);
        });
        response.on('end', () => {
          if (settled) return;
          try {
            const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length)));
            if (!plain(value) || typeof value.errcode !== 'number') throw failure('RESPONSE_INVALID', 502);
            if (value.errcode !== 0) throw failure('API_REJECTED', 502);
            if (!opaque(value.access_token, MAX_TOKEN) || !Number.isSafeInteger(value.expires_in) || value.expires_in < 1 || value.expires_in > MAX_EXPIRY_SECONDS) throw failure('RESPONSE_INVALID', 502);
            finish(null, { token: value.access_token, expiresIn: value.expires_in });
          } catch (error) { finish(error instanceof DomainError ? error : failure('RESPONSE_INVALID', 502)); }
        });
      });
      request.on('error', () => finish(failure('TRANSPORT_FAILED', 502))); request.end();
    } catch { finish(failure('TRANSPORT_FAILED', 502)); }
  });
}

function publish(accessTokenFile, token, metadata) {
  const metaFile = `${accessTokenFile}.meta.json`, temporary = [];
  try {
    mkdirSync(dirname(accessTokenFile), { recursive: true, mode: 0o700 });
    for (const [target, contents] of [[accessTokenFile, Buffer.from(token, 'utf8')], [metaFile, Buffer.from(JSON.stringify(metadata), 'utf8')]]) {
      const filename = `${target}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`;
      let descriptor;
      try {
        descriptor = openSync(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600); temporary.push({ filename, target });
        writeFileSync(descriptor, contents); fsyncSync(descriptor);
      } finally { if (descriptor !== undefined) closeSync(descriptor); }
    }
    // Each replace is atomic; the pair intentionally is not represented as a transaction.
    for (const file of temporary) renameSync(file.filename, file.target);
  } catch { fail('CACHE_WRITE_FAILED'); }
  finally { for (const file of temporary) { try { unlinkSync(file.filename); } catch { /* Only this call's temporary file, never the target. */ } } }
}

export function createWeComTokenProvider(config = {}) {
  if (!plain(config)) fail('CONFIG_INVALID');
  const { receiveId, secretFile, accessTokenFile, now = () => new Date().toISOString(), baseUrl = 'https://qyapi.weixin.qq.com' } = config;
  if (!identifier(receiveId) || !validPath(secretFile) || !isAbsolute(secretFile) || !validPath(accessTokenFile) || !isAbsolute(accessTokenFile) || typeof now !== 'function') fail('CONFIG_INVALID');
  const source = resolve(secretFile), target = resolve(accessTokenFile), metaFile = `${target}.meta.json`;
  if (new Set([source, target, metaFile].map(pathKey)).size !== 3) fail('CONFIG_INVALID');
  const base = endpoint(baseUrl);
  function time() {
    let at;
    try { at = new Date(now()); } catch { fail('CLOCK_INVALID'); }
    if (!Number.isFinite(at.getTime())) fail('CLOCK_INVALID');
    return at;
  }
  function cached(at) {
    let tokenBytes, metaBytes;
    try { tokenBytes = readBytes(target, MAX_TOKEN, { optional: true }); metaBytes = readBytes(metaFile, MAX_CONFIG, { optional: true }); }
    catch (error) { if (error.code === 'WECOM_TOKEN_FILE_INVALID') return null; fail('CACHE_UNAVAILABLE'); }
    if (!tokenBytes || !metaBytes) return null;
    let token, metadata;
    try { token = decode(tokenBytes).trim(); metadata = json(metaBytes); } catch { return null; }
    if (!opaque(token, MAX_TOKEN) || !plain(metadata) || Object.keys(metadata).length !== 4
      || Object.keys(metadata).some(key => !['schemaVersion', 'receiveId', 'expiresAt', 'tokenSha256'].includes(key))
      || metadata.schemaVersion !== 1 || metadata.receiveId !== receiveId || metadata.tokenSha256 !== sha(token)
      || typeof metadata.expiresAt !== 'string' || !Number.isFinite(Date.parse(metadata.expiresAt))
      || new Date(metadata.expiresAt).toISOString() !== metadata.expiresAt || Date.parse(metadata.expiresAt) - at.getTime() <= REFRESH_MARGIN_MS
      || Date.parse(metadata.expiresAt) - at.getTime() > MAX_EXPIRY_SECONDS * 1000) return null;
    return { token, expiresAt: metadata.expiresAt, refreshed: false };
  }
  let inFlight = null;
  function supply() {
    if (inFlight) return inFlight;
    inFlight = Promise.resolve().then(async () => {
      const at = time(), prior = cached(at);
      if (prior) {
        const remaining = Date.parse(prior.expiresAt) - time().getTime();
        if (remaining > REFRESH_MARGIN_MS && remaining <= MAX_EXPIRY_SECONDS * 1000) return prior;
      }
      let secret;
      try { secret = decode(readBytes(source, MAX_SECRET)).trim(); } catch { fail('SECRET_UNAVAILABLE'); }
      if (!opaque(secret, MAX_SECRET)) fail('SECRET_INVALID');
      const startedAt = time(), result = await requestToken(base, receiveId, secret);
      const milliseconds = startedAt.getTime() + result.expiresIn * 1000;
      if (!Number.isSafeInteger(milliseconds) || !Number.isFinite(new Date(milliseconds).getTime()) || milliseconds <= time().getTime()) fail('EXPIRED_RESPONSE');
      const expiresAt = new Date(milliseconds).toISOString();
      publish(target, result.token, { schemaVersion: 1, receiveId, expiresAt, tokenSha256: sha(result.token) });
      if (milliseconds <= time().getTime()) fail('EXPIRED_RESPONSE');
      return { token: result.token, expiresAt, refreshed: true };
    }).then(value => { inFlight = null; return value; }, error => { inFlight = null; throw error; });
    return inFlight;
  }
  return Object.freeze({
    async getAccessToken() { return (await supply()).token; },
    async refreshOnce() { const result = await supply(); return { refreshed: result.refreshed, expiresAt: result.expiresAt }; },
  });
}
