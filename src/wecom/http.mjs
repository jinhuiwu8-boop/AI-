import { DomainError } from '../shared/errors.mjs';
const MAX_CALLBACK_BODY = 128 * 1024;
export function callbackQuery(url, echo) {
  const required = ['msg_signature', 'timestamp', 'nonce', ...(echo ? ['echostr'] : [])];
  for (const name of url.searchParams.keys()) {
    if (!required.includes(name)) throw new DomainError('INVALID_CALLBACK_QUERY', '回调参数无效', 400);
  }
  for (const name of required) {
    if (url.searchParams.getAll(name).length !== 1 || !url.searchParams.get(name)) {
      throw new DomainError('INVALID_CALLBACK_QUERY', '回调参数缺失或重复', 400);
    }
  }
  return { signature: url.searchParams.get('msg_signature'), timestamp: url.searchParams.get('timestamp'),
    nonce: url.searchParams.get('nonce'), ...(echo ? { echostr: url.searchParams.get('echostr') } : {}) };
}

export function callbackBody(req) {
  if (!/^(?:text|application)\/xml(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(req.headers['content-type'] ?? '')) {
    throw new DomainError('XML_REQUIRED', '回调正文须为UTF-8 XML', 415);
  }
  return new Promise((resolveBody, reject) => {
    let size = 0, rejected = false;
    const chunks = [];
    req.on('data', chunk => {
      if (rejected) return;
      size += chunk.length;
      if (size > MAX_CALLBACK_BODY) {
        rejected = true; reject(new DomainError('CALLBACK_TOO_LARGE', '回调正文超过接入技术上限', 413)); return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => reject(new DomainError('INVALID_CALLBACK_BODY', '回调正文未完整接收', 400)));
    req.on('end', () => {
      if (rejected) return;
      try { resolveBody(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { reject(new DomainError('INVALID_CALLBACK_BODY', '回调正文编码无效', 400)); }
    });
  });
}

