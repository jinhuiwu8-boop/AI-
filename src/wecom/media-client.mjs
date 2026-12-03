import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { DomainError } from '../shared/errors.mjs';

const failure = (code, message, status = 502) => new DomainError(`WECOM_MEDIA_${code}`, message, status);
const configError = () => { throw failure('CONFIG_INVALID', '企微媒体客户端配置无效。', 503); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, maximum) => typeof value === 'string' && value.length > 0 && value.length <= maximum && value.isWellFormed();

function endpoint(baseUrl) {
  if (typeof baseUrl !== 'string' || !/^https?:\/\/[^/?#\s@]+\/?$/.test(baseUrl) || /[\\\u0000-\u0020\u007f]/.test(baseUrl)) configError();
  let url;
  try { url = new URL(baseUrl); } catch { configError(); }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') configError();
  if (url.origin === 'https://qyapi.weixin.qq.com') return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'http:' || !(host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.')))) configError();
  if (host === 'localhost') url.hostname = '127.0.0.1';
  return url;
}

function declaredMime(header) {
  if (header === undefined) return 'application/octet-stream';
  if (typeof header !== 'string' || header.length > 512) throw failure('RESPONSE_INVALID', '企微媒体响应头无效。');
  const mime = header.split(';', 1)[0].trim().toLowerCase();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime)) throw failure('RESPONSE_INVALID', '企微媒体响应头无效。');
  return mime;
}

function resultFrom(bytes, declaredMimeType) {
  if (!bytes.length) throw failure('RESPONSE_INVALID', '企微媒体响应为空。');
  // Do not treat an error document or a JSON URL result as attachment bytes,
  // even if the server labels it as an image or application/octet-stream.
  let body, parsed, isJson = false;
  try {
    body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    parsed = JSON.parse(body);
    isJson = true;
  } catch { /* Binary responses are validated by the separate private media store. */ }
  if (isJson && plain(parsed) && typeof parsed.errcode === 'number' && parsed.errcode !== 0) {
    throw failure('API_REJECTED', '企微接口未接受本次媒体请求。');
  }
  if (isJson || /(?:^|\+)json$/.test(declaredMimeType.split('/')[1]) || (body && /^\s*[\[{]/u.test(body))) {
    throw failure('RESPONSE_INVALID', '企微媒体响应不是可用附件。');
  }
  return { bytes, declaredMimeType };
}

/** Fixed-origin transport; this module never follows media URLs or writes files. */
export function createWeComMediaClient(config = {}) {
  if (!plain(config)) configError();
  const { receiveId, getAccessToken, baseUrl = 'https://qyapi.weixin.qq.com', timeoutMs = 10000,
    maxResponseBytes = 8 * 1024 * 1024 } = config;
  if (!text(receiveId, 512) || typeof getAccessToken !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647
    || !Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1) configError();
  const base = endpoint(baseUrl);
  return Object.freeze({
    receiveId,
    async download(input) {
      if (!plain(input) || input.receiveId !== receiveId || !text(input.mediaId, 4096)) {
        throw failure('INPUT_INVALID', '企微媒体请求范围或参数无效。', 400);
      }
      const mediaId = input.mediaId;
      return new Promise((resolve, reject) => {
        let settled = false, request, response;
        const deadline = performance.now() + timeoutMs;
        const timedOut = () => performance.now() >= deadline;
        const timeout = () => failure('TIMEOUT', '企微媒体请求超时，尚未完成。', 504);
        const finish = (error, result) => {
          if (settled) return;
          if (!error && timedOut()) error = timeout();
          settled = true; clearTimeout(timer);
          if (error) { response?.destroy(); request?.destroy(); reject(error); }
          else resolve(result);
        };
        const timer = setTimeout(() => finish(timeout()), timeoutMs);
        Promise.resolve().then(() => getAccessToken()).then(accessToken => {
          if (settled) return;
          if (timedOut()) { finish(timeout()); return; }
          if (!text(accessToken, 4096)) { finish(failure('TOKEN_INVALID', '企微媒体凭据暂不可用。', 503)); return; }
          const url = new URL('/cgi-bin/media/get', base);
          url.searchParams.set('access_token', accessToken);
          url.searchParams.set('media_id', mediaId);
          try {
            const transport = url.protocol === 'https:' ? https : http;
            request = transport.request(url, {
              method: 'GET', agent: false, rejectUnauthorized: true,
              headers: { Accept: '*/*', 'Accept-Encoding': 'identity' },
            }, incoming => {
              response = incoming;
              response.on('aborted', () => finish(failure('TRANSPORT_FAILED', '企微媒体连接中断。')));
              response.on('error', () => finish(failure('TRANSPORT_FAILED', '企微媒体连接中断。')));
              if (settled) { response.destroy(); return; }
              if (timedOut()) { finish(timeout()); return; }
              if (response.statusCode >= 300 && response.statusCode < 400) {
                finish(failure('REDIRECT_REJECTED', '企微媒体响应要求未支持的跳转。')); return;
              }
              if (response.statusCode !== 200) { finish(failure('HTTP_FAILED', '企微媒体服务未返回有效状态。')); return; }
              if (response.headers['content-encoding'] && response.headers['content-encoding'].toLowerCase() !== 'identity') {
                finish(failure('RESPONSE_INVALID', '企微媒体响应编码无效。')); return;
              }
              const declaredLength = response.headers['content-length'];
              if (declaredLength !== undefined && (!/^[0-9]+$/.test(declaredLength) || Number(declaredLength) > maxResponseBytes)) {
                finish(failure('RESPONSE_TOO_LARGE', '企微媒体响应超过技术上限。')); return;
              }
              let declaredMimeType;
              try { declaredMimeType = declaredMime(response.headers['content-type']); }
              catch (error) { finish(error); return; }
              const chunks = []; let size = 0;
              response.on('data', chunk => {
                if (settled) return;
                if (timedOut()) { finish(timeout()); return; }
                size += chunk.length;
                if (size > maxResponseBytes) { finish(failure('RESPONSE_TOO_LARGE', '企微媒体响应超过技术上限。')); return; }
                chunks.push(chunk);
              });
              response.on('end', () => {
                if (settled) return;
                try { finish(null, resultFrom(Buffer.concat(chunks, size), declaredMimeType)); }
                catch (error) { finish(error instanceof DomainError ? error : failure('RESPONSE_INVALID', '企微媒体响应格式无效。')); }
              });
            });
            request.on('error', () => finish(failure('TRANSPORT_FAILED', '企微媒体连接未完成。')));
            request.end();
          } catch { finish(failure('TRANSPORT_FAILED', '企微媒体连接未完成。')); }
        }, () => finish(failure('TOKEN_UNAVAILABLE', '企微媒体凭据暂不可用。', 503)));
      });
    },
  });
}
