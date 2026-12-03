import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

const unavailable = () => { throw new DomainError('WECOM_NOT_CONFIGURED', '企微回调尚未配置', 503); };

// This is a durable wake-up inbox, deliberately disconnected from order intake.
export function createWeComCallbackService({ store, protocol, keyId = 'primary', now = () => new Date().toISOString() }) {
  if (typeof keyId !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(keyId)) throw new DomainError('WECOM_CONFIG_INVALID', '企微密钥标识无效', 503);
  function verified(method, input) {
    if (!protocol) unavailable();
    try { return protocol[method](input); }
    catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError('CALLBACK_VERIFICATION_FAILED', '回调验证失败', 400);
    }
  }
  return {
    verifyUrl(input) { return verified('verifyUrl', input); },
    receive(input) {
      const event = verified('parseNotification', input);
      if (!event.supported) return { queued: false, unsupported: true };
      const date = new Date(now());
      if (!Number.isFinite(date.getTime())) throw new DomainError('INVALID_CLOCK', '回调时钟无效', 503);
      const eventKey = createHash('sha256').update(JSON.stringify([
        event.receiveId, event.openKfId, event.event, event.createTime, event.syncToken,
      ])).digest('hex');
      try {
        return store.transact(state => {
          state.wecomCallbacks ??= [];
          const existing = state.wecomCallbacks.find(value => value.eventKey === eventKey);
          if (existing) return { queued: true, duplicate: true, eventId: existing.id };
          const record = { id: randomUUID(), eventKey, receiveId: event.receiveId, openKfId: event.openKfId,
            event: event.event, createTime: event.createTime, receivedAt: date.toISOString(),
            status: 'PENDING_SYNC', encrypted: event.encrypted, keyId };
          state.wecomCallbacks.push(record);
          return { queued: true, duplicate: false, eventId: record.id };
        });
      } catch {
        // Never acknowledge before commit or leak the decrypted callback via a storage error.
        throw new DomainError('CALLBACK_PERSISTENCE_FAILED', '通知暂未持久保存，请稍后重试', 503);
      }
    },
    summary() {
      const state = store.read();
      const rows = state.wecomCallbacks ?? [];
      return { configured: Boolean(protocol), queued: rows.length,
        pendingSync: rows.filter(value => value.status === 'PENDING_SYNC').length };
    },
  };
}
