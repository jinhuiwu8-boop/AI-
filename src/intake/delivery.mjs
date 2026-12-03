import { createHash } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';
import { classifyCustomerHeaderIn } from './customer-header.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 2000 && value.isWellFormed();
const identifier = value => text(value) && !/\s|[\u0000-\u001f\u007f]/u.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const timeValue = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const positive = value => Number.isSafeInteger(value) && value > 0;
const pending = new Set(['READY_TEXT', 'WAITING_MEDIA', 'HELD', 'BLOCKED']);
const report = () => ({ claimed: 0, delivered: 0, waiting: 0, unassigned: 0, blocked: 0, errors: [] });
const fail = code => { throw new DomainError(`WECOM_INTAKE_${code}`, '平台消息尚未通过本地收单校验，请保留原记录。', 503); };

/** Internal bridge: only persisted admission snapshots can enter the intake kernel. */
export function createWeComIntakeDeliveryService(config = {}) {
  if (!plain(config)) fail('CONFIG_INVALID');
  const { store, receiveId, allowedOpenKfIds, intake, now = () => new Date().toISOString() } = config;
  if (!store || typeof store.transact !== 'function' || typeof store.read !== 'function' || !identifier(receiveId)
    || !Array.isArray(allowedOpenKfIds) || !allowedOpenKfIds.length || !allowedOpenKfIds.every(identifier)
    || typeof intake?.receiveIn !== 'function' || typeof now !== 'function') fail('CONFIG_INVALID');
  const allowed = new Set(allowedOpenKfIds);
  function time() {
    let at;
    try { at = new Date(now()); } catch { fail('CLOCK_INVALID'); }
    if (!Number.isFinite(at.getTime())) fail('CLOCK_INVALID');
    return at;
  }
  function binding(state, job, at) {
    if (!identifier(job.id) || !hash(job.messageKey) || !hash(job.contentDigest) || !positive(job.sequence) || !timeValue(job.firstSeenAt)
      || !allowed.has(job.openKfId) || !identifier(job.sourceId) || !positive(job.authorizationVersion) || !timeValue(job.activatedAt)
      || !text(job.conversationId) || job.conversationId !== 'wecom:' + sha(JSON.stringify([job.sourceId, job.authorizationVersion, job.activatedAt]))
      || state.wecomIntakeDeliveries.filter(row => row.messageKey === job.messageKey || row.id === job.id || row.sequence === job.sequence).length !== 1) return null;
    const rows = state.wecomMessages.filter(row => row.messageKey === job.messageKey);
    if (rows.length !== 1) return null;
    const message = rows[0];
    if (!plain(message) || message.receiveId !== receiveId || message.openKfId !== job.openKfId || !identifier(message.externalUserId) || !identifier(message.platformMessageId)
      || message.contentDigest !== job.contentDigest || message.firstSeenAt !== job.firstSeenAt || message.classification !== 'CUSTOMER_SUPPORTED'
      || message.origin !== 3 || message.sourceState !== 'UNVERIFIED' || message.intakeEligible !== false || !['TEXT', 'IMAGE', 'VOICE'].includes(message.messageType)
      || message.messageKey !== sha(JSON.stringify([receiveId, job.openKfId, message.platformMessageId])) || !positive(message.sendTimeSeconds)
      || message.sendTimeSeconds <= Math.floor(Date.parse(job.activatedAt) / 1000) || message.sendTimeSeconds > Math.floor(Date.parse(job.firstSeenAt) / 1000)
      || Date.parse(job.activatedAt) > Date.parse(job.firstSeenAt) || Date.parse(job.firstSeenAt) > at.getTime()) return null;
    if (message.messageType === 'TEXT') {
      if (!Array.isArray(message.media) || message.media.length || typeof message.text !== 'string' || /DB-SOURCE-/i.test(message.text)) return null;
      if (job.status === 'WAITING_MEDIA') return null;
    } else if (job.status === 'READY_TEXT' || !Array.isArray(message.media) || !message.media.length
      || !message.media.every(item => plain(item) && identifier(item.id) && item.kind === message.messageType)) return null;
    return message;
  }
  function authorized(state, job, message) {
    const matches = state.sources.filter(source => source.provider === 'WECOM_KF' && source.receiveId === receiveId
      && source.openKfId === message.openKfId && source.externalUserId === message.externalUserId);
    if (matches.length !== 1) return false;
    const source = matches[0];
    if (source.id !== job.sourceId || source.active !== true || source.authorizationVersion !== job.authorizationVersion || source.activatedAt !== job.activatedAt) return false;
    return state.sourceRegistrations.filter(row => row.id === source.registrationId && row.receiveId === receiveId
      && row.status === 'ACTIVE' && row.activeSourceId === source.id).length === 1;
  }
  const service = {
    runOnce() {
      const output = report();
      try {
        return store.transact(state => {
          state.wecomIntakeDeliveries ??= [];
          if (!['wecomIntakeDeliveries', 'wecomMessages', 'sources', 'sourceRegistrations', 'batches'].every(name => Array.isArray(state[name]))) fail('STATE_INVALID');
          const at = time();
          const candidates = state.wecomIntakeDeliveries.filter(row => row.receiveId === receiveId && allowed.has(row.openKfId) && pending.has(row.status))
            .sort((a, b) => (positive(a.sequence) ? a.sequence : -1) - (positive(b.sequence) ? b.sequence : -1));
          const heads = new Map();
          for (const job of candidates) {
            const key = text(job.conversationId) ? job.conversationId : `invalid:${job.id}`;
            if (!heads.has(key)) heads.set(key, job);
          }
          for (const job of heads.values()) {
            if (job.status === 'BLOCKED') { output.waiting += 1; continue; }
            const message = binding(state, job, at);
            const block = (status, reason) => {
              output.claimed = 1; output.blocked = 1; output.errors.push(reason);
              job.status = status; job.reason = reason; job.updatedAt = at.toISOString(); return output;
            };
            if (!message) return block('BLOCKED', 'WECOM_INTAKE_BINDING_INVALID');
            if (!authorized(state, job, message)) return block('AUTHORIZATION_CHANGED', 'WECOM_INTAKE_AUTHORIZATION_CHANGED');
            if (job.status !== 'READY_TEXT') { output.waiting += 1; continue; }
            output.claimed = 1;
            const hold = reason => { job.status = 'HELD'; job.reason = reason; job.updatedAt = at.toISOString(); output.unassigned = 1; return output; };
            if (!message.text.isWellFormed() || !message.text.trim()) return hold('INVALID_TEXT');
            if (message.text.length > 2000) return hold('TEXT_TOO_LONG');
            const batches = state.batches.filter(batch => batch.sourceId === job.sourceId && batch.conversationId === job.conversationId && batch.status === 'OPEN');
            if (batches.length > 1) return block('BLOCKED', 'WECOM_INTAKE_BATCH_CONFLICT');
            const current = batches[0];
            if (current && (!timeValue(current.createdAt) || (current.deadline != null && !timeValue(current.deadline)))) return block('BLOCKED', 'WECOM_INTAKE_BATCH_CONFLICT');
            if (current && Date.parse(job.firstSeenAt) < Date.parse(current.lastProductAt ?? current.createdAt)) return hold('EVENT_TIME_CONFLICT');
            const openBatch = current && (!current.deadline || Date.parse(current.deadline) > Date.parse(job.firstSeenAt)) ? current : null;
            const route = classifyCustomerHeaderIn(state, { text: message.text, openBatch });
            if (!plain(route) || !['customer', 'product', 'unassigned'].includes(route.kind) || typeof route.reason !== 'string' || !/^[A-Z0-9_]{1,80}$/.test(route.reason)) {
              return block('BLOCKED', 'WECOM_INTAKE_CLASSIFICATION_INVALID');
            }
            if (route.kind === 'unassigned') return hold(route.reason);
            const received = intake.receiveIn(state, { sourceId: job.sourceId, conversationId: job.conversationId, messageId: job.messageKey,
              type: 'TEXT', kind: route.kind, text: message.text, customerHint: route.customerHint ?? '', media: [] }, { eventAt: job.firstSeenAt });
            job.status = 'DELIVERED'; job.reason = route.reason; job.deliveredAt = at.toISOString();
            job.result = { messageId: received.messageId, batchId: received.batchId, status: received.status };
            output.delivered = 1; return output;
          }
          return output;
        });
      } catch {
        // The whole transaction has rolled back, including any kernel writes.
        return { ...output, delivered: 0, unassigned: 0, blocked: 0, errors: ['WECOM_INTAKE_TRANSACTION_FAILED'] };
      }
    },
    summary() {
      const rows = (store.read().wecomIntakeDeliveries ?? []).filter(row => row.receiveId === receiveId && allowed.has(row.openKfId));
      const count = status => rows.filter(row => row.status === status).length;
      return { total: rows.length, readyText: count('READY_TEXT'), waitingMedia: count('WAITING_MEDIA'), held: count('HELD'),
        delivered: count('DELIVERED'), blocked: count('BLOCKED'), authorizationChanged: count('AUTHORIZATION_CHANGED') };
    },
  };
  return Object.freeze(service);
}
