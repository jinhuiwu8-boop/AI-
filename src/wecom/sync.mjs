import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';
import { captureWeComAdmissionIn } from './admission.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (code, message, status = 409) => { throw new DomainError(code, message, status); };
const safeCodes = new Set(['WECOM_KEY_NOT_AVAILABLE', 'WECOM_STORED_NOTIFICATION_INVALID', 'WECOM_MESSAGE_INVALID',
  'WECOM_MESSAGE_TOO_LARGE', 'WECOM_MESSAGE_SCOPE_MISMATCH', 'WECOM_MESSAGE_JSON_INVALID', 'WECOM_MESSAGE_CONFLICT',
  'WECOM_SYNC_PAGE_INVALID', 'WECOM_SYNC_CURSOR_NOT_ADVANCING', 'WECOM_SYNC_CURSOR_STALLED', 'WECOM_SYNC_RESPONSE_INVALID',
  'WECOM_SYNC_RESPONSE_TOO_LARGE', 'WECOM_SYNC_INPUT_INVALID', 'WECOM_SYNC_LEASE_CONFLICT', 'WECOM_SYNC_CHECKPOINT_CONFLICT',
  'WECOM_SYNC_TIMEOUT', 'WECOM_SYNC_TRANSPORT_FAILED', 'WECOM_SYNC_HTTP_FAILED', 'WECOM_SYNC_API_REJECTED',
  'WECOM_ACCESS_TOKEN_INVALID', 'WECOM_ACCESS_TOKEN_UNAVAILABLE']);
const codeOf = error => error instanceof DomainError && safeCodes.has(error.code) ? error.code : 'WECOM_SYNC_FAILED';
const blockingCodes = new Set(['WECOM_KEY_NOT_AVAILABLE', 'WECOM_STORED_NOTIFICATION_INVALID', 'WECOM_MESSAGE_INVALID',
  'WECOM_MESSAGE_TOO_LARGE', 'WECOM_MESSAGE_SCOPE_MISMATCH', 'WECOM_MESSAGE_JSON_INVALID', 'WECOM_MESSAGE_CONFLICT',
  'WECOM_SYNC_PAGE_INVALID', 'WECOM_SYNC_CURSOR_NOT_ADVANCING', 'WECOM_SYNC_CURSOR_STALLED',
  'WECOM_SYNC_RESPONSE_INVALID', 'WECOM_SYNC_RESPONSE_TOO_LARGE', 'WECOM_SYNC_INPUT_INVALID']);
const text = (value, max = 512) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const pending = ['PENDING_SYNC', 'PARTIAL_SYNC', 'SYNC_FAILED'];

export function createWeComSyncService({ store, receiveId, client, restoreNotification, normalizeMessage,
  now = () => new Date().toISOString(), leaseSeconds = 120 }) {
  if (!text(receiveId) || client?.receiveId !== receiveId || typeof client?.syncPage !== 'function'
    || typeof restoreNotification !== 'function' || typeof normalizeMessage !== 'function'
    || !Number.isSafeInteger(leaseSeconds) || leaseSeconds <= 0 || leaseSeconds > 3600) {
    fail('WECOM_SYNC_CONFIG_INVALID', '企微同步运行配置无效', 503);
  }
  function time() {
    const value = new Date(now());
    if (!Number.isFinite(value.getTime())) fail('WECOM_SYNC_CLOCK_INVALID', '企微同步时钟无效', 503);
    return value;
  }
  function arrays(state) {
    state.wecomCallbacks ??= []; state.wecomSyncStreams ??= []; state.wecomMessages ??= [];
  }
  function clearLease(stream) {
    delete stream.callbackId; delete stream.leaseTokenHash; delete stream.leaseUntil;
  }
  function streamFor(state, notification) {
    let stream = state.wecomSyncStreams.find(value => value.receiveId === receiveId && value.openKfId === notification.openKfId);
    if (!stream) {
      stream = { id: randomUUID(), receiveId, openKfId: notification.openKfId, cursor: '', version: 0, status: 'IDLE' };
      state.wecomSyncStreams.push(stream);
    }
    return stream;
  }
  function active(state, input, at) {
    arrays(state);
    const notification = state.wecomCallbacks.find(value => value.id === input?.callbackId && value.receiveId === receiveId);
    const stream = notification && state.wecomSyncStreams.find(value => value.receiveId === receiveId && value.openKfId === notification.openKfId);
    const proof = typeof input?.leaseToken === 'string' && input.leaseToken.length <= 512 ? hash(input.leaseToken) : null;
    if (!notification || !stream || notification.status !== 'SYNC_RUNNING' || stream.callbackId !== notification.id
      || stream.status !== 'RUNNING' || !proof || typeof stream.leaseTokenHash !== 'string'
      || !/^[a-f0-9]{64}$/.test(stream.leaseTokenHash)
      || !timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(stream.leaseTokenHash, 'hex'))
      || !Number.isFinite(Date.parse(stream.leaseUntil)) || Date.parse(stream.leaseUntil) <= at.getTime()) {
      fail('WECOM_SYNC_LEASE_CONFLICT', '同步任务租约已失效，旧执行器不能写入');
    }
    return { notification, stream };
  }
  function blockedError(code) {
    return blockingCodes.has(code);
  }
  const service = {
    claim() {
      return store.transact(state => {
        const at = time();
        arrays(state);
        for (const stream of state.wecomSyncStreams.filter(value => value.receiveId === receiveId && value.status === 'RUNNING')) {
          if (!Number.isFinite(Date.parse(stream.leaseUntil)) || Date.parse(stream.leaseUntil) <= at.getTime()) {
            const old = state.wecomCallbacks.find(value => value.id === stream.callbackId);
            if (old?.status === 'SYNC_RUNNING') { old.status = 'PARTIAL_SYNC'; old.lastErrorCode = 'WECOM_SYNC_LEASE_EXPIRED'; }
            stream.status = 'IDLE'; clearLease(stream);
          }
        }
        const candidates = state.wecomCallbacks.filter(value => value.receiveId === receiveId && pending.includes(value.status))
          .sort((a, b) => (a.receivedAt ?? '').localeCompare(b.receivedAt ?? '') || a.id.localeCompare(b.id));
        for (const notification of candidates) {
          const stream = streamFor(state, notification);
          if (stream.status !== 'IDLE') continue;
          const leaseToken = randomBytes(32).toString('base64url');
          stream.callbackId = notification.id; stream.leaseTokenHash = hash(leaseToken);
          stream.leaseUntil = new Date(at.getTime() + leaseSeconds * 1000).toISOString(); stream.status = 'RUNNING';
          notification.status = 'SYNC_RUNNING'; notification.claimedAt = at.toISOString();
          return { notification: structuredClone(notification), leaseToken, leaseUntil: stream.leaseUntil,
            cursor: stream.cursor, version: stream.version };
        }
        return null;
      });
    },
    renew(input) {
      return store.transact(state => {
        const at = time();
        const { stream } = active(state, input, at);
        stream.leaseUntil = new Date(at.getTime() + leaseSeconds * 1000).toISOString();
        return { leaseUntil: stream.leaseUntil };
      });
    },
    commitPage(input) {
      const page = input?.page;
      if (!page || typeof page !== 'object' || typeof page.hasMore !== 'boolean'
        || typeof page.nextCursor !== 'string' || page.nextCursor.length > 8192
        || !Array.isArray(page.messages) || page.messages.length > 1000
        || typeof input.expectedCursor !== 'string' || !Number.isSafeInteger(input.expectedVersion)) {
        fail('WECOM_SYNC_PAGE_INVALID', '企微同步页结构无效', 400);
      }
      const result = store.transact(state => {
        const at = time();
        const { notification, stream } = active(state, input, at);
        if (input.expectedVersion !== stream.version || input.expectedCursor !== stream.cursor) {
          fail('WECOM_SYNC_CHECKPOINT_CONFLICT', '同步页不属于当前游标版本');
        }
        if (page.hasMore && (!page.nextCursor || page.nextCursor === stream.cursor)) {
          fail('WECOM_SYNC_CURSOR_NOT_ADVANCING', '同步游标未前进', 400);
        }
        const normalized = page.messages.map(raw => normalizeMessage(raw, { receiveId, openKfId: notification.openKfId,
          callbackEventId: notification.id, receivedAt: at.toISOString() }));
        const newRows = [], inPage = new Map(); let duplicates = 0;
        for (const message of normalized) {
          const messageKey = hash(JSON.stringify([receiveId, notification.openKfId, message.platformMessageId]));
          const prior = inPage.get(messageKey) ?? state.wecomMessages.find(value => value.messageKey === messageKey);
          if (prior && prior.contentDigest !== message.contentDigest) {
            active(state, input, time());
            notification.conflict = { messageKey, existingDigest: prior.contentDigest, incomingDigest: message.contentDigest, detectedAt: at.toISOString() };
            notification.status = 'SYNC_BLOCKED'; notification.lastErrorCode = 'WECOM_MESSAGE_CONFLICT';
            stream.status = 'BLOCKED'; stream.lastErrorCode = 'WECOM_MESSAGE_CONFLICT'; clearLease(stream);
            return { conflict: true };
          }
          if (prior) { duplicates++; continue; }
          const record = { ...message, id: randomUUID(), messageKey, firstCallbackId: notification.id, firstSeenAt: at.toISOString() };
          inPage.set(messageKey, record); newRows.push(record);
        }
        // Parsing, deduplication or waiting for the SQLite write lock may consume the lease.
        // Recheck at the last write boundary; a failed check rolls back the entire page.
        active(state, input, time());
        state.wecomMessages.push(...newRows);
        for (const record of newRows) captureWeComAdmissionIn(state, record, { at: at.toISOString() });
        stream.cursor = page.nextCursor; stream.version += 1; stream.updatedAt = at.toISOString();
        notification.pagesCommitted = (notification.pagesCommitted ?? 0) + 1;
        delete notification.lastErrorCode;
        if (!page.hasMore) {
          notification.status = 'SYNCED'; notification.syncedAt = at.toISOString();
          stream.status = 'IDLE'; clearLease(stream);
        }
        return { stored: newRows.length, duplicates, cursor: stream.cursor, version: stream.version, synced: !page.hasMore };
      });
      if (result.conflict) fail('WECOM_MESSAGE_CONFLICT', '同一平台消息编号内容冲突，已保留原记录并暂停同步');
      return result;
    },
    fail(input) {
      const code = /^[A-Z0-9_]{1,80}$/.test(input?.code ?? '') ? input.code : 'WECOM_SYNC_FAILED';
      return store.transact(state => {
        const at = time();
        const { notification, stream } = active(state, input, at);
        notification.status = input.blocked ? 'SYNC_BLOCKED' : 'SYNC_FAILED';
        notification.lastErrorCode = code; stream.lastErrorCode = code;
        stream.status = input.blocked ? 'BLOCKED' : 'IDLE'; clearLease(stream);
        return { blocked: Boolean(input.blocked), code };
      });
    },
    release(input) {
      return store.transact(state => {
        const at = time();
        const { notification, stream } = active(state, input, at);
        notification.status = 'PARTIAL_SYNC'; stream.status = 'IDLE'; clearLease(stream);
        return { partial: true };
      });
    },
    async runOnce({ maxPages = 10 } = {}) {
      if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) fail('WECOM_SYNC_BUDGET_INVALID', '同步分页预算无效', 400);
      const report = { claimed: 0, pages: 0, stored: 0, duplicates: 0, synced: 0, partial: 0, blocked: 0, errors: [] };
      const claim = service.claim();
      if (!claim) return report;
      report.claimed = 1;
      const proof = { callbackId: claim.notification.id, leaseToken: claim.leaseToken };
      try {
        const notification = restoreNotification(claim.notification);
        let cursor = claim.cursor, version = claim.version;
        for (let count = 0; count < maxPages; count++) {
          service.renew(proof);
          const page = await client.syncPage({ receiveId, openKfId: notification.openKfId, syncToken: notification.syncToken, cursor });
          const result = service.commitPage({ ...proof, expectedCursor: cursor, expectedVersion: version, page });
          report.pages++; report.stored += result.stored; report.duplicates += result.duplicates;
          cursor = result.cursor; version = result.version;
          if (result.synced) { report.synced = 1; return report; }
        }
        service.release(proof); report.partial = 1;
      } catch (error) {
        const code = codeOf(error), blocked = blockedError(code);
        let persistedBlocked = false;
        try { persistedBlocked = service.fail({ ...proof, code, blocked }).blocked; }
        catch {
          // A durable message conflict clears the lease before throwing; a stale worker
          // must never report another worker's state transition as its own.
          if (code === 'WECOM_MESSAGE_CONFLICT') {
            try { persistedBlocked = store.read().wecomCallbacks.some(row => row.id === proof.callbackId
              && row.receiveId === receiveId && row.status === 'SYNC_BLOCKED' && row.lastErrorCode === code); }
            catch { /* Reporting cannot alter the original failure. */ }
          }
        }
        report.errors.push(code); if (persistedBlocked) report.blocked = 1;
      }
      return report;
    },
    summary() {
      const state = store.read(), callbacks = (state.wecomCallbacks ?? []).filter(value => value.receiveId === receiveId);
      const messages = (state.wecomMessages ?? []).filter(value => value.receiveId === receiveId);
      return { callbacks: callbacks.length, pending: callbacks.filter(value => pending.includes(value.status)).length,
        running: callbacks.filter(value => value.status === 'SYNC_RUNNING').length,
        blocked: callbacks.filter(value => value.status === 'SYNC_BLOCKED').length,
        synced: callbacks.filter(value => value.status === 'SYNCED').length, storedMessages: messages.length,
        unverifiedMessages: messages.filter(value => value.sourceState === 'UNVERIFIED').length,
        pendingMedia: messages.reduce((sum, value) => sum + value.media.filter(item => item.status === 'PENDING_DOWNLOAD').length, 0) };
    },
  };
  return service;
}
