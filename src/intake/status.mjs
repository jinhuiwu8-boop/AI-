import { createHash } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 2000 && value.isWellFormed() && !/\s|[\u0000-\u001f\u007f]/u.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sha = value => createHash('sha256').update(value).digest('hex');
const fail = (code, status = 503) => { throw new DomainError(`WECOM_INTAKE_STATUS_${code}`, status === 400 ? '收单状态分页参数无效。' : '收单状态暂时无法读取，请稍后刷新。', status); };
const countKeys = Object.freeze({ READY_TEXT: 'readyText', WAITING_MEDIA: 'waitingMedia', HELD: 'held', BLOCKED: 'blocked',
  AUTHORIZATION_CHANGED: 'authorizationChanged', AUTH_TIME_BOUNDARY: 'timeBoundary', NOT_AUTHORIZED: 'notAuthorized', UNSUPPORTED: 'unsupported', DELIVERED: 'delivered' });
const labels = Object.freeze({ READY_TEXT: '等待收单', WAITING_MEDIA: '图片或语音待接入', HELD: '待人工归属', BLOCKED: '收单已暂停',
  AUTHORIZATION_CHANGED: '来源授权已变更', AUTH_TIME_BOUNDARY: '接收时间待核对', NOT_AUTHORIZED: '来源未授权', UNSUPPORTED: '暂不支持此消息' });
const general = Object.freeze({ reasonLabel: '消息尚需核对', advice: '请保留原消息，核对后再继续处理。' });
const invalidRecord = Object.freeze({ reasonLabel: '消息记录尚无法核对', advice: '请保留当前记录，核对接收信息后再处理。' });
const reasonGroups = [
  [['AUTHORIZED_NEW_TEXT'], '文字正在等待收单', '请稍后刷新查看收单结果。'],
  [['MEDIA_DELIVERY_NOT_CONNECTED'], '图片和语音收单尚未接完', '原消息已保留，请等待媒体接线完成。'],
  [['NO_ACTIVE_WINDOW'], '接收时尚无有效来源授权', '请到允许谁转单核对来源，历史消息不会自动补收。'],
  [['DIRECTION_OR_TYPE'], '消息方向或类型暂不支持', '请保留原消息，使用当前支持的方式重新发送。'],
  [['MESSAGE_OUTSIDE_AUTH_WINDOW'], '消息时间与来源授权时间需要核对', '请到允许谁转单核对来源和接收时间，原消息仍保留。'],
  [['WECOM_INTAKE_AUTHORIZATION_CHANGED'], '来源授权已经撤销或重新确认', '请到允许谁转单核对当前授权，旧消息不会自动改绑。'],
  [['WECOM_INTAKE_BINDING_INVALID'], '原消息与收单记录需要核对', '请保留原消息及当前记录，等待核对后处理。'],
  [['WECOM_INTAKE_BATCH_CONFLICT'], '当前收单批次需要核对', '请保留当前记录，核对批次后再继续处理。'],
  [['WECOM_INTAKE_CLASSIFICATION_INVALID', 'INVALID_STATE'], '客户或商品资料需要核对', '请核对客户与商品资料，原消息仍保留。'],
  [['CUSTOMER_AMBIGUOUS', 'OPEN_CUSTOMER_UNRESOLVED'], '客户名称或别名不能唯一对应', '请核对实际客户，避免接到其他客户的单中。'],
  [['CUSTOMER_PRODUCT_COLLISION'], '客户名称与商品名称重合', '请核对这条消息表示客户还是商品。'],
  [['COMPOSITE_CUSTOMER_PRODUCT', 'CUSTOMER_HEADER_NOT_ISOLATED'], '客户头与其他内容混在同一条消息', '请先核对客户归属，原文未被截断。'],
  [['PRODUCT_WITHOUT_CUSTOMER'], '商品消息缺少有效客户头', '请核对客户归属，避免接到上一客户的单中。'],
  [['UNRECOGNIZED_PRODUCT_LINE', 'UNKNOWN_TEXT'], '文字内容暂不能安全归属', '请核对客户和商品内容，原文仍保留。'],
  [['EMPTY_TEXT', 'INVALID_TEXT'], '文字内容不完整或无效', '请核对原消息的完整文字后再处理。'],
  [['TEXT_TOO_LONG'], '文字超过当前收单长度限制', '原文已保留，请核对完整内容，系统不会截断收单。'],
  [['EVENT_TIME_CONFLICT'], '消息接收顺序需要核对', '请保留当前记录，核对消息顺序后再处理。'],
];
const reasons = new Map(reasonGroups.flatMap(([codes, reasonLabel, advice]) => codes.map(code => [code, { reasonLabel, advice }])));

function iso(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}
function safeId(value, ordinal) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) && !digest(value) && !/DB-SOURCE-/i.test(value) ? value : `invalid-record-${ordinal + 1}`;
}
function boundMessage(messages, job, receiveId) {
  if (!digest(job.messageKey) || !digest(job.contentDigest)) return null;
  const row = messages.get(job.messageKey);
  if (!row) return null;
  if (row.receiveId !== receiveId || row.openKfId !== job.openKfId || row.contentDigest !== job.contentDigest || !identifier(row.platformMessageId)
    || row.messageKey !== sha(JSON.stringify([receiveId, job.openKfId, row.platformMessageId]))) return null;
  return row;
}
function control(message) {
  return message?.classification === 'CONTROL' || (typeof message?.text === 'string' && /DB-SOURCE-/i.test(message.text));
}
function sourceLabel(state, job, message, receiveId) {
  if (!message || !identifier(message.externalUserId) || !identifier(job.sourceId)) return '待核来源';
  const sources = (state.sources ?? []).filter(row => plain(row) && row.id === job.sourceId && row.provider === 'WECOM_KF'
    && row.receiveId === receiveId && row.openKfId === job.openKfId && row.externalUserId === message.externalUserId);
  if (sources.length !== 1 || !identifier(sources[0].registrationId)) return '待核来源';
  const registrations = (state.sourceRegistrations ?? []).filter(row => plain(row) && row.id === sources[0].registrationId && row.receiveId === receiveId);
  const label = registrations.length === 1 ? registrations[0].wechatId : null;
  return typeof label === 'string' && label.length <= 200 && label.trim().length > 0 && label.isWellFormed()
    && !/[\u0000-\u001f\u007f]/u.test(label) && !/DB-SOURCE-/i.test(label) ? label.trim() : '待核来源';
}

/** Read-only projection: no queue, authorization, media IO or business writes. */
export function createWeComIntakeStatusService(config = {}) {
  if (!plain(config)) fail('CONFIG_INVALID');
  const { store, receiveId, allowedOpenKfIds, now = () => new Date().toISOString() } = config;
  if (typeof store?.read !== 'function' || !identifier(receiveId) || !Array.isArray(allowedOpenKfIds) || !allowedOpenKfIds.length
    || !allowedOpenKfIds.every(identifier) || typeof now !== 'function') fail('CONFIG_INVALID');
  const allowed = new Set(allowedOpenKfIds);
  return Object.freeze({
    read(options = {}) {
      let offset, limit;
      try {
        if (!plain(options)) fail('INPUT_INVALID', 400);
        const properties = Object.getOwnPropertyDescriptors(options);
        if (Reflect.ownKeys(properties).some(key => !['offset', 'limit'].includes(key) || !Object.hasOwn(properties[key], 'value'))) fail('INPUT_INVALID', 400);
        offset = properties.offset?.value === undefined ? 0 : properties.offset.value;
        limit = properties.limit?.value === undefined ? 20 : properties.limit.value;
      } catch (error) { if (error instanceof DomainError) throw error; fail('INPUT_INVALID', 400); }
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('INPUT_INVALID', 400);
      let state, checkedAt;
      try { checkedAt = iso(now()); } catch { fail('CLOCK_INVALID'); }
      if (!checkedAt) fail('CLOCK_INVALID');
      try { state = store.read(); } catch { fail('READ_FAILED'); }
      if (!plain(state) || ['wecomIntakeDeliveries', 'wecomMessages', 'sources', 'sourceRegistrations'].some(name => state[name] !== undefined && !Array.isArray(state[name]))) fail('STATE_INVALID');
      const messages = new Map();
      for (const message of state.wecomMessages ?? []) if (plain(message)) {
        messages.set(message.messageKey, messages.has(message.messageKey) ? null : message);
      }
      const counts = { readyText: 0, waitingMedia: 0, held: 0, blocked: 0, authorizationChanged: 0, timeBoundary: 0, notAuthorized: 0, unsupported: 0, delivered: 0 };
      const rows = [];
      (state.wecomIntakeDeliveries ?? []).forEach((job, ordinal) => {
        if (!plain(job) || job.receiveId !== receiveId || !allowed.has(job.openKfId) || !Object.hasOwn(countKeys, job.status)) return;
        const message = boundMessage(messages, job, receiveId);
        if (control(message)) return;
        counts[countKeys[job.status]] += 1;
        if (job.status === 'DELIVERED') return;
        rows.push({ job, message, ordinal });
      });
      rows.sort((a, b) => {
        const sequence = row => Number.isSafeInteger(row.job.sequence) && row.job.sequence > 0 ? row.job.sequence : 0;
        return sequence(b) - sequence(a) || a.ordinal - b.ordinal;
      });
      const items = rows.slice(offset, offset + limit).map(({ job, message, ordinal }) => {
        const details = !message ? invalidRecord : reasons.get(job.reason) ?? general;
        const messageType = ['TEXT', 'IMAGE', 'VOICE'].includes(message?.messageType) ? message.messageType : 'UNKNOWN';
        const messagePreview = messageType === 'TEXT' && message.classification === 'CUSTOMER_SUPPORTED' && message.origin === 3
          && typeof message.text === 'string' && message.text.isWellFormed() ? Array.from(message.text.trim()).slice(0, 240).join('') : '';
        return { id: safeId(job.id, ordinal), status: job.status, statusLabel: labels[job.status], reasonLabel: details.reasonLabel, advice: details.advice,
          firstSeenAt: iso(job.firstSeenAt), sourceLabel: sourceLabel(state, job, message, receiveId), messageType, messagePreview };
      });
      return { configured: true, checkedAt, counts, total: rows.length, offset, limit, nextOffset: offset + items.length < rows.length ? offset + items.length : null, items };
    },
  });
}
