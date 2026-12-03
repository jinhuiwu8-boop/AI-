import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

export const WECOM_XML_MAX_BYTES = 128 * 1024;
const ws = character => character === ' ' || character === '\t' || character === '\r' || character === '\n';
const fail = (code, message, status = 400) => { throw new DomainError(code, message, status); };
const invalidXml = () => fail('WECOM_INVALID_XML', '企微回调XML结构无效。');
const invalidPayload = () => fail('WECOM_PAYLOAD_INVALID', '企微加密回调内容无效。');
const xmlChar = point => point === 9 || point === 10 || point === 13 || (point >= 0x20 && point <= 0xd7ff)
  || (point >= 0xe000 && point <= 0xfffd) || (point >= 0x10000 && point <= 0x10ffff);
function validXmlCharacters(value) { return [...value].every(character => xmlChar(character.codePointAt(0))); }
const equal = (left, right) => left.length === right.length && timingSafeEqual(left, right);

function decodeUtf8(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { invalidPayload(); }
}

function textEntities(value) {
  const named = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]]);
  let output = '', offset = 0;
  while (offset < value.length) {
    const start = value.indexOf('&', offset);
    if (start === -1) return output + value.slice(offset);
    output += value.slice(offset, start);
    const end = value.indexOf(';', start + 1);
    if (end === -1 || end - start > 32) invalidXml();
    const entity = value.slice(start + 1, end);
    if (named.has(entity)) output += named.get(entity);
    else {
      let point;
      if (/^#[0-9]{1,7}$/.test(entity)) point = Number(entity.slice(1));
      else if (/^#x[0-9a-fA-F]{1,6}$/.test(entity)) point = Number.parseInt(entity.slice(2), 16);
      else invalidXml();
      if (!xmlChar(point)) invalidXml();
      output += String.fromCodePoint(point);
    }
    offset = end + 1;
  }
  return output;
}

function flatXml(input) {
  let xml;
  if (typeof input === 'string') {
    if (Buffer.byteLength(input, 'utf8') > WECOM_XML_MAX_BYTES) fail('WECOM_XML_TOO_LARGE', '企微回调XML超过技术上限。', 413);
    xml = input;
  } else if (input instanceof Uint8Array) {
    if (input.byteLength > WECOM_XML_MAX_BYTES) fail('WECOM_XML_TOO_LARGE', '企微回调XML超过技术上限。', 413);
    try { xml = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input); }
    catch { invalidXml(); }
  } else invalidXml();
  if (!validXmlCharacters(xml)) invalidXml();
  if (xml.startsWith('\ufeff')) xml = xml.slice(1);
  let position = 0;
  const skip = () => { while (position < xml.length && ws(xml[position])) position++; };
  skip();
  if (xml.startsWith('<?xml', position)) {
    const end = xml.indexOf('?>', position);
    if (end === -1 || end - position > 256) invalidXml();
    const declaration = xml.slice(position, end + 2);
    if (!/^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"[Uu][Tt][Ff]-8"|'[Uu][Tt][Ff]-8'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>$/.test(declaration)) invalidXml();
    position = end + 2; skip();
  }
  if (!xml.startsWith('<xml>', position)) invalidXml();
  position += 5;
  const fields = new Map();
  while (position < xml.length) {
    skip();
    if (xml.startsWith('</xml>', position)) {
      position += 6; skip();
      if (position !== xml.length) invalidXml();
      return fields;
    }
    const opening = /^<([A-Za-z_][A-Za-z0-9_]{0,63})>/.exec(xml.slice(position));
    if (!opening || fields.has(opening[1]) || fields.size >= 128) invalidXml();
    const tag = opening[1], closing = `</${tag}>`;
    position += opening[0].length;
    let value = '';
    while (!xml.startsWith(closing, position)) {
      if (position >= xml.length) invalidXml();
      if (xml.startsWith('<![CDATA[', position)) {
        const end = xml.indexOf(']]>', position + 9);
        if (end === -1) invalidXml();
        value += xml.slice(position + 9, end); position = end + 3;
      } else {
        if (xml[position] === '<') invalidXml();
        const end = xml.indexOf('<', position);
        if (end === -1) invalidXml();
        const text = xml.slice(position, end);
        if (text.includes(']]>')) invalidXml();
        value += textEntities(text); position = end;
      }
    }
    position += closing.length;
    fields.set(tag, value);
  }
  invalidXml();
}

function canonicalBase64(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > WECOM_XML_MAX_BYTES || value.length % 4 !== 0
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) invalidPayload();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value || bytes.length === 0 || bytes.length % 32 !== 0) invalidPayload();
  return bytes;
}

export function createWeComProtocol(config = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) fail('WECOM_CONFIG_INVALID', '企微回调配置无效或尚未完成。', 503);
  const { token, encodingAesKey, receiveId, allowedOpenKfIds, now = () => new Date().toISOString(), maxAgeSeconds = 300 } = config;
  const configText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value) && validXmlCharacters(value);
  if (!configText(token, 512) || !/^[\x21-\x7e]+$/.test(token)
    || typeof encodingAesKey !== 'string' || !/^[A-Za-z0-9+/]{43}$/.test(encodingAesKey)
    || !configText(receiveId, 512) || !Array.isArray(allowedOpenKfIds) || allowedOpenKfIds.length === 0 || allowedOpenKfIds.length > 1000
    || allowedOpenKfIds.some(value => !configText(value, 200)) || typeof now !== 'function'
    || !Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 0) {
    fail('WECOM_CONFIG_INVALID', '企微回调配置无效或尚未完成。', 503);
  }
  const key = Buffer.from(encodingAesKey + '=', 'base64');
  if (key.length !== 32 || key.toString('base64').slice(0, -1) !== encodingAesKey) fail('WECOM_CONFIG_INVALID', '企微回调配置无效或尚未完成。', 503);
  const receiver = Buffer.from(receiveId, 'utf8'), allowed = new Set(allowedOpenKfIds);

  function decrypt(input, encrypted) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.signature !== 'string' || !/^[a-fA-F0-9]{40}$/.test(input.signature)
      || typeof input.timestamp !== 'string' || !/^[1-9][0-9]{0,15}$/.test(input.timestamp)
      || !Number.isSafeInteger(Number(input.timestamp))
      || typeof input.nonce !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(input.nonce)) {
      fail('WECOM_PARAMETERS_INVALID', '企微回调参数无效。');
    }
    let time;
    try { const value = now(); time = typeof value === 'string' ? Date.parse(value) : NaN; } catch { time = NaN; }
    if (!Number.isFinite(time)) fail('WECOM_CONFIG_INVALID', '企微回调时钟无效。', 503);
    if (Math.abs(Math.floor(time / 1000) - Number(input.timestamp)) > maxAgeSeconds) fail('WECOM_TIMESTAMP_STALE', '企微回调超出本地接收时间窗。', 403);
    canonicalBase64(encrypted);
    const signature = createHash('sha1').update([token, input.timestamp, input.nonce, encrypted].sort().join(''), 'utf8').digest();
    if (!equal(signature, Buffer.from(input.signature, 'hex'))) fail('WECOM_SIGNATURE_INVALID', '企微回调签名无效。', 403);
    return decryptStored(encrypted);
  }
  function decryptStored(encrypted) {
    const ciphertext = canonicalBase64(encrypted);
    let padded;
    try {
      const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
      decipher.setAutoPadding(false);
      padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch { invalidPayload(); }
    const padding = padded.at(-1);
    if (!padding || padding > 32 || padding > padded.length) invalidPayload();
    let difference = 0;
    for (let index = padded.length - padding; index < padded.length; index++) difference |= padded[index] ^ padding;
    if (difference) invalidPayload();
    const payload = padded.subarray(0, padded.length - padding);
    if (payload.length < 20) invalidPayload();
    const end = 20 + payload.readUInt32BE(16);
    if (end > payload.length) invalidPayload();
    const actualReceiver = payload.subarray(end);
    // Validate both UTF-8 ranges before checking exact recipient bytes.
    const message = decodeUtf8(payload.subarray(20, end));
    decodeUtf8(actualReceiver);
    if (!equal(actualReceiver, receiver)) fail('WECOM_RECEIVE_ID_MISMATCH', '企微回调接收方不匹配。', 403);
    return message;
  }
  function checkRecipient(value) {
    if (typeof value !== 'string' || !equal(Buffer.from(value, 'utf8'), receiver)) fail('WECOM_RECEIVE_ID_MISMATCH', '企微回调接收方不匹配。', 403);
  }
  function parseDecrypted(message, encrypted) {
      const fields = flatXml(message);
      if (!fields.has('ToUserName')) fail('WECOM_EVENT_INVALID', '企微回调事件字段不完整。');
      checkRecipient(fields.get('ToUserName'));
      const type = fields.get('MsgType'), event = fields.get('Event');
      if (!type || (type === 'event' && !event)) fail('WECOM_EVENT_INVALID', '企微回调事件字段不完整。');
      if (event !== 'kf_msg_or_event') return { supported: false };
      const openKfId = fields.get('OpenKfId'), syncToken = fields.get('Token'), time = fields.get('CreateTime');
      if (type !== 'event' || !openKfId || openKfId.length > 200 || !syncToken || !syncToken.trim() || syncToken.length > 4096
        || typeof time !== 'string' || !/^[1-9][0-9]{0,15}$/.test(time) || !Number.isSafeInteger(Number(time))) {
        fail('WECOM_EVENT_INVALID', '企微回调事件字段不完整或无效。');
      }
      if (!allowed.has(openKfId)) fail('WECOM_KF_FORBIDDEN', '企微客服不属于已配置接入范围。', 403);
      return { supported: true, receiveId, openKfId, event: 'kf_msg_or_event', createTime: Number(time), syncToken, encrypted };
  }
  return Object.freeze({
    verifyUrl(input) { return decrypt(input, input?.echostr); },
    parseNotification(input) {
      const envelope = flatXml(input?.xml), encrypted = envelope.get('Encrypt');
      const message = decrypt(input, encrypted);
      if (envelope.has('ToUserName')) checkRecipient(envelope.get('ToUserName'));
      return parseDecrypted(message, encrypted);
    },
    restoreStoredNotification(record) {
      if (!record || typeof record !== 'object' || Array.isArray(record)
        || typeof record.eventKey !== 'string' || !/^[a-f0-9]{64}$/.test(record.eventKey)) {
        fail('WECOM_STORED_NOTIFICATION_INVALID', '持久通知校验失败。', 409);
      }
      const event = parseDecrypted(decryptStored(record.encrypted), record.encrypted);
      if (!event.supported || ['receiveId', 'openKfId', 'event', 'createTime'].some(name => event[name] !== record[name])) {
        fail('WECOM_STORED_NOTIFICATION_INVALID', '持久通知校验失败。', 409);
      }
      const digest = createHash('sha256').update(JSON.stringify([
        event.receiveId, event.openKfId, event.event, event.createTime, event.syncToken,
      ])).digest();
      if (!equal(digest, Buffer.from(record.eventKey, 'hex'))) fail('WECOM_STORED_NOTIFICATION_INVALID', '持久通知校验失败。', 409);
      return event;
    },
  });
}
