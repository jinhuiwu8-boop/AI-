import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const validText = value => typeof value === 'string' && value.length > 0 && value.length <= 2000;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const invalid = () => { throw new DomainError('WECOM_INTAKE_STATE_INVALID', '平台收单准入状态无效，未保存本页。', 503); };

// Called only for a newly persisted, trusted sync record, in that same write
// transaction. A replay never calls this function and cannot acquire permission.
export function captureWeComAdmissionIn(state, message, { at } = {}) {
  state.wecomIntakeDeliveries ??= [];
  if (!Array.isArray(state.wecomIntakeDeliveries) || !Array.isArray(state.sources)
    || !Array.isArray(state.sourceRegistrations) || !validTime(at)
    || !message || !validText(message.receiveId) || !validText(message.openKfId)
    || !validText(message.platformMessageId) || !/^[a-f0-9]{64}$/.test(message.contentDigest ?? '')
    || message.firstSeenAt !== at
    || message.messageKey !== hash(JSON.stringify([message.receiveId, message.openKfId, message.platformMessageId]))) invalid();
  const previous = state.wecomIntakeDeliveries;
  if (previous.some(row => row.messageKey === message.messageKey || !positiveInteger(row.sequence))
    || new Set(previous.map(row => row.sequence)).size !== previous.length) invalid();
  const sequence = previous.reduce((maximum, row) => Math.max(maximum, row.sequence), 0) + 1;
  if (!positiveInteger(sequence)) invalid();
  const task = { id: randomUUID(), messageKey: message.messageKey, contentDigest: message.contentDigest,
    receiveId: message.receiveId, openKfId: message.openKfId, sequence, firstSeenAt: at,
    status: 'NOT_AUTHORIZED', reason: 'NO_ACTIVE_WINDOW' };
  if (message.classification === 'CONTROL') { task.status = 'CONTROL'; task.reason = 'CONTROL_ISOLATED'; }
  else if (message.classification !== 'CUSTOMER_SUPPORTED' || message.origin !== 3
    || !['TEXT', 'IMAGE', 'VOICE'].includes(message.messageType)) { task.status = 'UNSUPPORTED'; task.reason = 'DIRECTION_OR_TYPE'; }
  else if (message.messageType === 'TEXT' && /DB-SOURCE-/i.test(message.text ?? '')) {
    task.status = 'CONTROL'; task.reason = 'CONTROL_ISOLATED';
  } else {
    const candidates = state.sources.filter(source => source.provider === 'WECOM_KF' && source.active === true
      && source.receiveId === message.receiveId && source.openKfId === message.openKfId
      && validText(message.externalUserId) && source.externalUserId === message.externalUserId);
    const source = candidates.length === 1 ? candidates[0] : null;
    const registrations = source && state.sourceRegistrations.filter(row => row.id === source.registrationId
      && row.receiveId === message.receiveId && row.status === 'ACTIVE' && row.activeSourceId === source.id);
    if (source && validText(source.id) && positiveInteger(source.authorizationVersion)
      && validTime(source.activatedAt) && registrations.length === 1) {
      Object.assign(task, { sourceId: source.id, authorizationVersion: source.authorizationVersion,
        activatedAt: source.activatedAt, conversationId: 'wecom:' + hash(JSON.stringify([source.id, source.authorizationVersion, source.activatedAt])) });
      const activated = Date.parse(source.activatedAt), firstSeen = Date.parse(at);
      if (activated > firstSeen || !positiveInteger(message.sendTimeSeconds)
        || message.sendTimeSeconds <= Math.floor(activated / 1000)
        || message.sendTimeSeconds > Math.floor(firstSeen / 1000)) {
        task.status = 'AUTH_TIME_BOUNDARY'; task.reason = 'MESSAGE_OUTSIDE_AUTH_WINDOW';
      } else {
        task.status = message.messageType === 'TEXT' ? 'READY_TEXT' : 'WAITING_MEDIA';
        task.reason = message.messageType === 'TEXT' ? 'AUTHORIZED_NEW_TEXT' : 'MEDIA_DELIVERY_NOT_CONNECTED';
      }
    }
  }
  previous.push(task);
  return structuredClone(task);
}
