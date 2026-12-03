import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 2000 && !/[\u0000-\u001f\u007f]/.test(value);
const fail = (code, message, status = 409) => { throw new DomainError(code, message, status); };
const knownCodes = new Set(['WECOM_MEDIA_LEASE_CONFLICT', 'WECOM_MEDIA_BINDING_CHANGED', 'WECOM_MEDIA_REFERENCE_INVALID',
  'WECOM_MEDIA_SCOPE_MISMATCH', 'WECOM_MEDIA_TOO_LARGE', 'WECOM_MEDIA_FORMAT_INVALID', 'WECOM_MEDIA_UNSUPPORTED',
  'WECOM_MEDIA_OBJECT_CORRUPT', 'WECOM_MEDIA_STORE_FAILED', 'WECOM_MEDIA_TIMEOUT', 'WECOM_MEDIA_TRANSPORT_FAILED',
  'WECOM_MEDIA_HTTP_FAILED', 'WECOM_MEDIA_API_REJECTED', 'WECOM_MEDIA_RESPONSE_INVALID', 'WECOM_MEDIA_RESPONSE_TOO_LARGE',
  'WECOM_MEDIA_ACCESS_TOKEN_INVALID', 'WECOM_MEDIA_ACCESS_TOKEN_UNAVAILABLE', 'WECOM_MEDIA_TOKEN_INVALID',
  'WECOM_MEDIA_TOKEN_UNAVAILABLE', 'WECOM_MEDIA_INPUT_INVALID', 'WECOM_MEDIA_REDIRECT_REJECTED']);
for (const code of ['WECOM_MEDIA_INVALID_FORMAT', 'WECOM_MEDIA_DECODE_LIMIT', 'WECOM_MEDIA_PATH_INVALID',
  'WECOM_MEDIA_STORAGE_FAILED', 'WECOM_MEDIA_INSPECT_FAILED', 'WECOM_MEDIA_INSPECT_UNAVAILABLE', 'WECOM_MEDIA_INSPECT_TIMEOUT']) knownCodes.add(code);
const blockingCodes = new Set(['WECOM_MEDIA_BINDING_CHANGED', 'WECOM_MEDIA_REFERENCE_INVALID', 'WECOM_MEDIA_SCOPE_MISMATCH',
  'WECOM_MEDIA_TOO_LARGE', 'WECOM_MEDIA_FORMAT_INVALID', 'WECOM_MEDIA_UNSUPPORTED', 'WECOM_MEDIA_OBJECT_CORRUPT',
  'WECOM_MEDIA_RESPONSE_INVALID', 'WECOM_MEDIA_RESPONSE_TOO_LARGE', 'WECOM_MEDIA_INPUT_INVALID', 'WECOM_MEDIA_REDIRECT_REJECTED']);
for (const code of ['WECOM_MEDIA_INVALID_FORMAT', 'WECOM_MEDIA_DECODE_LIMIT', 'WECOM_MEDIA_PATH_INVALID']) blockingCodes.add(code);
const codeOf = error => error instanceof DomainError && knownCodes.has(error.code) ? error.code : 'WECOM_MEDIA_FAILED';

export function createWeComMediaService({ store, receiveId, client, mediaStore,
  now = () => new Date().toISOString(), leaseSeconds = 120, retrySeconds = 30 }) {
  if (!text(receiveId) || client?.receiveId !== receiveId || typeof client.download !== 'function'
    || typeof mediaStore?.save !== 'function' || typeof mediaStore?.verify !== 'function'
    || !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600
    || !Number.isSafeInteger(retrySeconds) || retrySeconds < 0 || retrySeconds > 3600) {
    fail('WECOM_MEDIA_CONFIG_INVALID', '媒体收件配置无效', 503);
  }
  function time() {
    const at = new Date(now());
    if (!Number.isFinite(at.getTime())) fail('WECOM_MEDIA_CLOCK_INVALID', '媒体收件时钟无效', 503);
    return at;
  }
  function arrays(state) { state.wecomMessages ??= []; state.wecomMediaJobs ??= []; }
  function clearLease(job) { delete job.leaseTokenHash; delete job.leaseUntil; }
  function permitted(message) {
    return message.receiveId === receiveId && message.classification === 'CUSTOMER_SUPPORTED'
      && message.origin === 3 && message.sourceState === 'UNVERIFIED' && message.intakeEligible === false
      && text(message.externalUserId) && text(message.id) && text(message.openKfId) && digest(message.messageKey) && digest(message.contentDigest);
  }
  function binding(state, job) {
    const message = state.wecomMessages.find(row => row.id === job.messageId && row.receiveId === receiveId);
    const item = message?.media?.[job.mediaIndex];
    if (!message || !permitted(message) || message.openKfId !== job.openKfId || message.messageKey !== job.messageKey
      || message.contentDigest !== job.contentDigest || !item || item.id !== job.mediaId || item.kind !== job.kind
      || item.status !== 'PENDING_DOWNLOAD') fail('WECOM_MEDIA_BINDING_CHANGED', '媒体消息绑定已变化，未挂接下载结果');
    return { message, item };
  }
  function active(state, input, at) {
    arrays(state);
    const job = state.wecomMediaJobs.find(row => row.id === input?.jobId && row.receiveId === receiveId);
    const proof = typeof input?.leaseToken === 'string' && input.leaseToken.length <= 512 ? hash(input.leaseToken) : null;
    if (!job || job.status !== 'RUNNING' || !digest(job.leaseTokenHash) || !proof
      || !timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(job.leaseTokenHash, 'hex'))
      || !Number.isFinite(Date.parse(job.leaseUntil)) || Date.parse(job.leaseUntil) <= at.getTime()) {
      fail('WECOM_MEDIA_LEASE_CONFLICT', '媒体任务租约已失效，旧执行器不能写入');
    }
    return job;
  }
  const service = {
    claim() {
      return store.transact(state => {
        arrays(state); const at = time();
        for (const job of state.wecomMediaJobs.filter(row => row.receiveId === receiveId && row.status === 'RUNNING')) {
          if (!Number.isFinite(Date.parse(job.leaseUntil)) || Date.parse(job.leaseUntil) <= at.getTime()) {
            job.status = 'FAILED'; job.lastErrorCode = 'WECOM_MEDIA_LEASE_EXPIRED'; job.retryAt = at.toISOString(); clearLease(job);
          }
        }
        for (const message of state.wecomMessages) {
          if (!permitted(message) || !Array.isArray(message.media)) continue;
          for (const [mediaIndex, item] of message.media.entries()) {
            if (item?.status !== 'PENDING_DOWNLOAD' || !['IMAGE', 'VOICE'].includes(item.kind)
              || item.kind !== message.messageType || !text(item.id)) continue;
            const jobKey = hash(JSON.stringify([receiveId, message.openKfId, message.messageKey, message.contentDigest, mediaIndex, item.id, item.kind]));
            let job = state.wecomMediaJobs.find(row => row.jobKey === jobKey);
            if (!job) {
              job = { id: randomUUID(), jobKey, receiveId, openKfId: message.openKfId, messageId: message.id,
                messageKey: message.messageKey, contentDigest: message.contentDigest, mediaIndex, mediaId: item.id,
                kind: item.kind, status: 'PENDING', attempts: 0, createdAt: at.toISOString() };
              state.wecomMediaJobs.push(job);
            }
            if (!['PENDING', 'FAILED'].includes(job.status) || (job.retryAt && Date.parse(job.retryAt) > at.getTime())) continue;
            const leaseToken = randomBytes(32).toString('base64url');
            job.status = 'RUNNING'; job.attempts++; job.claimedAt = at.toISOString(); job.leaseTokenHash = hash(leaseToken);
            job.leaseUntil = new Date(at.getTime() + leaseSeconds * 1000).toISOString(); delete job.retryAt;
            return { job: structuredClone(job), leaseToken, leaseUntil: job.leaseUntil };
          }
        }
        return null;
      });
    },
    renew(input) {
      return store.transact(state => {
        const at = time(), job = active(state, input, at); binding(state, job);
        job.leaseUntil = new Date(at.getTime() + leaseSeconds * 1000).toISOString();
        return { leaseUntil: job.leaseUntil };
      });
    },
    complete(input) {
      // Verify real bytes before entering the state transaction; a slow verifier cannot backdate a lease.
      const reference = mediaStore.verify(input?.reference);
      return store.transact(state => {
        const at = time(), job = active(state, input, at), { item } = binding(state, job);
        const expectedScope = hash(JSON.stringify([receiveId, job.openKfId]));
        const expectedKey = hash(JSON.stringify([receiveId, job.openKfId, job.messageKey, job.mediaId, job.kind, reference.sha256]));
        if (reference.kind !== job.kind || !digest(reference.sha256) || reference.objectKey !== expectedKey
          || typeof reference.relativePath !== 'string' || !reference.relativePath.startsWith(expectedScope + '/' + expectedKey + '.')) {
          fail('WECOM_MEDIA_REFERENCE_INVALID', '媒体文件引用不属于当前消息');
        }
        active(state, input, time());
        item.status = 'STORED'; item.reference = structuredClone(reference);
        job.status = 'STORED'; job.storedAt = at.toISOString(); job.reference = structuredClone(reference);
        delete job.lastErrorCode; delete job.retryAt; clearLease(job);
        return { stored: true };
      });
    },
    fail(input) {
      const code = knownCodes.has(input?.code) || input?.code === 'WECOM_MEDIA_FAILED' ? input.code : 'WECOM_MEDIA_FAILED';
      return store.transact(state => {
        const at = time(), job = active(state, input, at);
        job.status = input.blocked ? 'BLOCKED' : 'FAILED'; job.lastErrorCode = code; job.updatedAt = at.toISOString();
        if (!input.blocked) job.retryAt = new Date(at.getTime() + retrySeconds * 1000).toISOString();
        clearLease(job); return { blocked: Boolean(input.blocked), failed: !input.blocked };
      });
    },
    async runOnce() {
      const report = { claimed: 0, stored: 0, blocked: 0, failed: 0, errors: [] }, claim = service.claim();
      if (!claim) return report;
      report.claimed = 1; const proof = { jobId: claim.job.id, leaseToken: claim.leaseToken };
      try {
        service.renew(proof);
        const downloaded = await client.download({ receiveId, mediaId: claim.job.mediaId });
        const reference = mediaStore.save({ receiveId, openKfId: claim.job.openKfId, messageKey: claim.job.messageKey,
          mediaId: claim.job.mediaId, kind: claim.job.kind, bytes: downloaded.bytes, declaredMimeType: downloaded.declaredMimeType });
        service.complete({ ...proof, reference }); report.stored = 1;
      } catch (error) {
        const code = codeOf(error);
        try { const saved = service.fail({ ...proof, code, blocked: blockingCodes.has(code) });
          report.blocked = Number(saved.blocked); report.failed = Number(saved.failed); }
        catch { /* A stale result cannot modify or claim the replacement worker's state. */ }
        report.errors.push(code);
      }
      return report;
    },
    summary() {
      const state = store.read(), jobs = (state.wecomMediaJobs ?? []).filter(row => row.receiveId === receiveId);
      const pendingAttachments = (state.wecomMessages ?? []).filter(permitted)
        .reduce((sum, row) => sum + (row.media ?? []).filter(item => item.status === 'PENDING_DOWNLOAD').length, 0);
      return { jobs: jobs.length, pendingAttachments, running: jobs.filter(row => row.status === 'RUNNING').length,
        stored: jobs.filter(row => row.status === 'STORED').length, blocked: jobs.filter(row => row.status === 'BLOCKED').length,
        failed: jobs.filter(row => row.status === 'FAILED').length };
    },
  };
  return service;
}
