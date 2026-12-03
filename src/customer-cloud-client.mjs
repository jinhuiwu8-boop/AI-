import { DomainError } from './shared/errors.mjs';

const fail = (code, message, status = 503) => { throw new DomainError(code, message, status); };
const safeCodes = new Set(['INVALID_CUSTOMER', 'INVALID_REQUEST', 'INVALID_OPERATION', 'OPERATION_CONFLICT', 'VERSION_CONFLICT', 'MASTER_VERSION_CONFLICT', 'NOT_FOUND', 'INVALID_QUERY', 'DUPLICATE_CUSTOMER', 'INVALID_MASTER',
  'INVALID_INPUT', 'IDEMPOTENCY_CONFLICT', 'CUSTOMER_VERSION_CONFLICT', 'CUSTOMER_NOT_FOUND']);
const maxBytes = 2 * 1024 * 1024;
export function createCustomerCloudClient({ baseUrl, instanceId, token, allowLoopbackHttp = false, timeoutMs = 8000, fetchImpl = fetch } = {}) {
  let base;
  try { base = new URL(baseUrl); } catch { fail('CUSTOMER_CLOUD_CONFIG_INVALID', '客户云连接配置无效'); }
  if (base.username || base.password || base.search || base.hash || !base.pathname.endsWith('/') ||
      (base.protocol !== 'https:' && !(allowLoopbackHttp === true && base.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(base.hostname))) ||
      typeof instanceId !== 'string' || !/^[A-Za-z0-9._-]{8,100}$/.test(instanceId) ||
      typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) {
    fail('CUSTOMER_CLOUD_CONFIG_INVALID', '客户云连接配置无效');
  }
  async function call(path, input) {
    const target = new URL(path, base);
    if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) fail('CUSTOMER_CLOUD_CONFIG_INVALID', '客户云连接路径无效');
    let response, result;
    try {
      response = await fetchImpl(target, { method: input === undefined ? 'GET' : 'POST', redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs), headers: { Authorization: `Bearer ${token}`, 'X-Customer-Instance': instanceId,
          Accept: 'application/json', ...(input === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
      if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) throw new Error('Invalid response type');
      const reader = response.body.getReader(); let bytes = 0; const chunks = [];
      try { while (true) { const { value, done } = await reader.read(); if (done) break; bytes += value.length; if (bytes > maxBytes) throw new Error('Response too large'); chunks.push(value); } }
      finally { await reader.cancel().catch(() => {}); }
      result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch { fail('CUSTOMER_CLOUD_UNAVAILABLE', '云端客户资料暂不可用，请保留原请求后重试'); }
    if (!response.ok) {
      if ([400, 404, 409, 413, 415].includes(response.status) && result?.ok === false && safeCodes.has(result.error?.code)) {
        fail(result.error.code, response.status === 409 ? '客户资料或原保存请求已变化，请核对后处理' : response.status === 404 ? '客户资料不存在，请刷新列表' : '客户资料或查询参数无效，请检查填写', response.status);
      }
      fail('CUSTOMER_CLOUD_UNAVAILABLE', '云端客户资料连接校验失败，请保留原请求后重试');
    }
    if (result?.ok !== true || result.instanceId !== instanceId || !result.data || typeof result.data !== 'object') {
      fail('CUSTOMER_CLOUD_RESPONSE_INVALID', '云端客户资料回执不完整，请保留原请求后重试');
    }
    return result.data;
  }
  const pagination = input => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(input ?? {})) {
      if (!['q', 'offset', 'limit'].includes(key)) fail('INVALID_QUERY', '客户查询参数无效', 400);
      if (key === 'q') { if (typeof value !== 'string' || value.length > 500) fail('INVALID_QUERY', '客户查询参数无效', 400); }
      else if (!/^(0|[1-9][0-9]{0,8})$/.test(String(value))) fail('INVALID_QUERY', '客户查询参数无效', 400);
      query.set(key, value);
    }
    return query.toString();
  };
  const id = value => { if (typeof value !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(value)) fail('INVALID_QUERY', '客户编号无效', 400); return value; };
  return Object.freeze({
    status: () => call('status'),
    list: input => call(`customers?${pagination(input)}`),
    get: customerId => call(`customers/${id(customerId)}`),
    prices: (customerId, input) => call(`customers/${id(customerId)}/prices?${pagination(input)}`),
    save: input => call('customers', input),
  });
}
