import { createHash } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

export const WECOM_MESSAGE_MAX_BYTES = 128 * 1024;
export const WECOM_MESSAGE_MAX_DEPTH = 32;
const fail = (code = 'WECOM_MESSAGE_INVALID', status = 400) => {
  throw new DomainError(code, code === 'WECOM_MESSAGE_TOO_LARGE' ? '同步消息超过本地技术限制，尚未接收。' : code === 'WECOM_MESSAGE_SCOPE_MISMATCH' ? '同步消息所属客服不符，尚未接收。' : '同步消息结构无效，尚未接收。', status);
};
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
function identifier(value) {
  if (typeof value !== 'string' || !value.length || value.length > 2000 || /\s|[\u0000-\u001f\u007f]/u.test(value)) fail();
  return value;
}

/** Hash all original JSON fields, including fields that must never be persisted. */
function contentDigest(raw) {
  const hash = createHash('sha256');
  let bytes = 0;
  const ancestors = new Set();
  function append(text) {
    bytes += Buffer.byteLength(text, 'utf8');
    if (bytes > WECOM_MESSAGE_MAX_BYTES) fail('WECOM_MESSAGE_TOO_LARGE', 413);
    hash.update(text, 'utf8');
  }
  function visit(value, depth) {
    if (depth > WECOM_MESSAGE_MAX_DEPTH) fail('WECOM_MESSAGE_JSON_INVALID');
    if (value === null || typeof value === 'boolean') { append(JSON.stringify(value)); return; }
    if (typeof value === 'string') {
      if (Buffer.byteLength(value, 'utf8') > WECOM_MESSAGE_MAX_BYTES) fail('WECOM_MESSAGE_TOO_LARGE', 413);
      append(JSON.stringify(value)); return;
    }
    if (typeof value === 'number') { if (!Number.isFinite(value)) fail('WECOM_MESSAGE_JSON_INVALID'); append(JSON.stringify(value)); return; }
    if (typeof value !== 'object' || ancestors.has(value)) fail('WECOM_MESSAGE_JSON_INVALID');
    if (!Array.isArray(value) && !plain(value)) fail('WECOM_MESSAGE_JSON_INVALID');
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.some(key => typeof key !== 'string')) fail('WECOM_MESSAGE_JSON_INVALID');
    ancestors.add(value);
    if (Array.isArray(value)) {
      if (keys.length !== value.length + 1) fail('WECOM_MESSAGE_JSON_INVALID');
      append('[');
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = descriptors[String(index)];
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) fail('WECOM_MESSAGE_JSON_INVALID');
        if (index) append(',');
        visit(descriptor.value, depth + 1);
      }
      append(']');
    } else {
      append('{');
      keys.sort().forEach((key, index) => {
        const descriptor = descriptors[key];
        if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail('WECOM_MESSAGE_JSON_INVALID');
        if (index) append(',');
        if (Buffer.byteLength(key, 'utf8') > WECOM_MESSAGE_MAX_BYTES) fail('WECOM_MESSAGE_TOO_LARGE', 413);
        append(JSON.stringify(key)); append(':'); visit(descriptor.value, depth + 1);
      });
      append('}');
    }
    ancestors.delete(value);
  }
  visit(raw, 0);
  return hash.digest('hex');
}

/** Normalize trusted sync_msg results only; this method never authorizes intake. */
export function normalizeSyncedMessage(raw, context) {
  try {
    if (!plain(raw) || !plain(context)) fail();
    // Validate JSON before reading fields, so accessors and toJSON are never run.
    const digest = contentDigest(raw);
    const receiveId = identifier(context.receiveId), openKfId = identifier(context.openKfId);
    identifier(context.callbackEventId);
    if (typeof context.receivedAt !== 'string' || !Number.isFinite(Date.parse(context.receivedAt))) fail();
    const platformMessageId = identifier(raw.msgid);
    if (identifier(raw.open_kfid) !== openKfId) fail('WECOM_MESSAGE_SCOPE_MISMATCH', 403);
    if (!Number.isSafeInteger(raw.send_time) || raw.send_time <= 0 || !Number.isSafeInteger(raw.send_time * 1000) || !Number.isFinite(new Date(raw.send_time * 1000).getTime())) fail();
    if (!Number.isSafeInteger(raw.origin) || raw.origin < 0) fail();
    if (typeof raw.msgtype !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,49}$/.test(raw.msgtype)) fail();
    const messageType = raw.msgtype.toUpperCase();
    const customerDirection = raw.origin === 3 && messageType !== 'EVENT';
    const absentNonCustomer = !customerDirection && [undefined, null, ''].includes(raw.external_userid);
    const externalUserId = absentNonCustomer ? undefined : identifier(raw.external_userid);
    const classification = !customerDirection ? 'NON_CUSTOMER' : ['TEXT', 'IMAGE', 'VOICE'].includes(messageType) ? 'CUSTOMER_SUPPORTED' : 'UNSUPPORTED';
    const result = {
      receiveId, openKfId, platformMessageId, ...(externalUserId === undefined ? {} : { externalUserId }),
      origin: raw.origin, sendTimeSeconds: raw.send_time, messageType, classification,
      sourceState: 'UNVERIFIED', intakeEligible: false, media: [], contentDigest: digest,
    };
    if (classification !== 'CUSTOMER_SUPPORTED') return result;
    if (messageType === 'TEXT') {
      if (!plain(raw.text) || typeof raw.text.content !== 'string' || !raw.text.content.length) fail();
      result.text = raw.text.content;
    } else {
      const content = raw[messageType.toLowerCase()];
      if (!plain(content)) fail();
      result.media.push({ id: identifier(content.media_id), kind: messageType, status: 'PENDING_DOWNLOAD' });
    }
    return result;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    // Never expose getters, proxy failures, raw content or other internal errors.
    fail('WECOM_MESSAGE_JSON_INVALID');
  }
}
