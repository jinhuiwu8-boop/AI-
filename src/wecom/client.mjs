import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { DomainError } from '../shared/errors.mjs';

const error = (code, message, status = 502) => new DomainError(code, message, status);
const configError = () => { throw error('WECOM_SYNC_CONFIG_INVALID', '企微同步客户端配置无效。', 503); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, maximum, empty = false) => typeof value === 'string' && (empty || value.length > 0)
  && value.length <= maximum && value.isWellFormed();

function endpoint(baseUrl) {
  if (typeof baseUrl !== 'string' || !/^https?:\/\/[^/?#\s@]+\/?$/.test(baseUrl) || /[\\\u0000-\u0020\u007f]/.test(baseUrl)) configError();
  let url;
  try { url = new URL(baseUrl); } catch { configError(); }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') configError();
  if (url.origin === 'https://qyapi.weixin.qq.com') return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'http:' || !(host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.')))) configError();
  // Do not let a changed hosts/DNS entry send fixture credentials outside loopback.
  if (host === 'localhost') url.hostname = '127.0.0.1';
  return url;
}

function pageFrom(bytes, cursor, pageSize) {
  let payload;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw error('WECOM_SYNC_RESPONSE_INVALID', '企微同步响应格式无效。'); }
  if (!plain(payload) || typeof payload.errcode !== 'number') throw error('WECOM_SYNC_RESPONSE_INVALID', '企微同步响应格式无效。');
  if (payload.errcode !== 0) throw error('WECOM_SYNC_API_REJECTED', '企微接口未接受本次同步请求。');
  if ((payload.has_more !== 0 && payload.has_more !== 1) || !text(payload.next_cursor, 8192, true)
    || !Array.isArray(payload.msg_list) || payload.msg_list.length > pageSize || !payload.msg_list.every(plain)) {
    throw error('WECOM_SYNC_RESPONSE_INVALID', '企微同步分页结构无效。');
  }
  if (payload.has_more === 1 && (!payload.next_cursor || payload.next_cursor === cursor)) {
    throw error('WECOM_SYNC_CURSOR_STALLED', '企微同步分页未取得有效进展。');
  }
  return { messages: payload.msg_list, nextCursor: payload.next_cursor, hasMore: payload.has_more === 1 };
}

/** Fixed-origin transport only; credentials and page contents are never logged or cached. */
export function createWeComSyncClient(config = {}) {
  if (!plain(config)) configError();
  const { receiveId, getAccessToken, baseUrl = 'https://qyapi.weixin.qq.com', timeoutMs = 10000,
    maxResponseBytes = 4 * 1024 * 1024, pageSize = 100 } = config;
  if (!text(receiveId, 512) || typeof getAccessToken !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647
    || !Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1000) configError();
  const base = endpoint(baseUrl);
  return Object.freeze({
    receiveId,
    async syncPage(input) {
      if (!plain(input) || input.receiveId !== receiveId || !text(input.openKfId, 200)
        || !text(input.syncToken, 4096) || !text(input.cursor, 8192, true)) {
        throw error('WECOM_SYNC_INPUT_INVALID', '企微同步请求范围或参数无效。', 400);
      }
      // Snapshot caller-owned input before waiting for the credential provider.
      const openKfId = input.openKfId, syncToken = input.syncToken, cursor = input.cursor;
      return new Promise((resolve, reject) => {
        let settled = false, request, response;
        const finish = (failure, result) => {
          if (settled) return;
          settled = true; clearTimeout(timer);
          if (failure) {
            response?.destroy(); request?.destroy(); reject(failure);
          } else resolve(result);
        };
        const timer = setTimeout(() => finish(error('WECOM_SYNC_TIMEOUT', '企微同步请求超时，尚未完成。', 504)), timeoutMs);
        Promise.resolve().then(() => getAccessToken()).then(accessToken => {
          if (settled) return;
          if (!text(accessToken, 4096)) {
            finish(error('WECOM_ACCESS_TOKEN_INVALID', '企微同步凭据暂不可用。', 503)); return;
          }
          const url = new URL('/cgi-bin/kf/sync_msg', base);
          url.searchParams.set('access_token', accessToken);
          const bytes = Buffer.from(JSON.stringify({ open_kfid: openKfId, token: syncToken, cursor, limit: pageSize }), 'utf8');
          try {
            const transport = url.protocol === 'https:' ? https : http;
            request = transport.request(url, {
              method: 'POST', agent: false, rejectUnauthorized: true,
              headers: { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json',
                'Accept-Encoding': 'identity', 'Content-Length': bytes.length },
            }, incoming => {
              response = incoming;
              if (settled) { response.destroy(); return; }
              if (response.statusCode !== 200) {
                finish(error('WECOM_SYNC_HTTP_FAILED', '企微同步服务未返回有效状态。')); return;
              }
              if (response.headers['content-encoding'] && response.headers['content-encoding'].toLowerCase() !== 'identity') {
                finish(error('WECOM_SYNC_RESPONSE_INVALID', '企微同步响应编码无效。')); return;
              }
              const declared = response.headers['content-length'];
              if (declared !== undefined && (!/^[0-9]+$/.test(declared) || Number(declared) > maxResponseBytes)) {
                finish(error('WECOM_SYNC_RESPONSE_TOO_LARGE', '企微同步响应超过技术上限。')); return;
              }
              const chunks = []; let size = 0;
              response.on('data', chunk => {
                if (settled) return;
                size += chunk.length;
                if (size > maxResponseBytes) { finish(error('WECOM_SYNC_RESPONSE_TOO_LARGE', '企微同步响应超过技术上限。')); return; }
                chunks.push(chunk);
              });
              response.on('aborted', () => finish(error('WECOM_SYNC_TRANSPORT_FAILED', '企微同步连接中断。')));
              response.on('error', () => finish(error('WECOM_SYNC_TRANSPORT_FAILED', '企微同步连接中断。')));
              response.on('end', () => {
                if (settled) return;
                try { finish(null, pageFrom(Buffer.concat(chunks, size), cursor, pageSize)); }
                catch (failure) { finish(failure instanceof DomainError ? failure : error('WECOM_SYNC_RESPONSE_INVALID', '企微同步响应格式无效。')); }
              });
            });
            request.on('error', () => finish(error('WECOM_SYNC_TRANSPORT_FAILED', '企微同步连接未完成。')));
            request.end(bytes);
          } catch {
            finish(error('WECOM_SYNC_TRANSPORT_FAILED', '企微同步连接未完成。'));
          }
        }, () => finish(error('WECOM_ACCESS_TOKEN_UNAVAILABLE', '企微同步凭据暂不可用。', 503)));
      });
    },
  });
}
