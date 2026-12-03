import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { DomainError } from '../shared/errors.mjs';
import { validateWeComStageState } from './stage-profile.mjs';

const fail = () => { throw new DomainError('WECOM_STAGE_EVIDENCE_INVALID', '首段采证未完成，请核对专用测试库与范围。', 503); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const businessKeys = ['orders', 'salesEvents', 'prices', 'priceEvents', 'printAttempts', 'correctionSamples', 'edgeDevices'];
const statusCodes = Object.freeze({
  callbacks: ['PENDING_SYNC', 'SYNC_RUNNING', 'PARTIAL_SYNC', 'SYNC_FAILED', 'SYNC_BLOCKED', 'SYNCED'],
  syncStreams: ['IDLE', 'RUNNING', 'BLOCKED'],
  deliveries: ['CONTROL', 'READY_TEXT', 'WAITING_MEDIA', 'HELD', 'BLOCKED', 'AUTHORIZATION_CHANGED', 'AUTH_TIME_BOUNDARY', 'NOT_AUTHORIZED', 'UNSUPPORTED', 'DELIVERED'],
  batches: ['OPEN', 'SEALED'], edgeJobs: ['WAITING_EDGE'],
});
const collections = { callbacks: 'wecomCallbacks', syncStreams: 'wecomSyncStreams', archivedMessages: 'wecomMessages', deliveries: 'wecomIntakeDeliveries', businessMessages: 'messages', batches: 'batches', edgeJobs: 'edgeJobs' };

function iso(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const stamp = Date.parse(value), [hour, minute, second] = value.slice(11, 19).split(':').map(Number);
  if (!Number.isFinite(stamp) || hour > 23 || minute > 59 || second > 59) return null;
  const day = new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
  return new Date(stamp).toISOString();
}
function extrema(rows, field, earliest = false) {
  let selected = null;
  for (const row of rows) {
    const value = iso(row?.[field]);
    if (value && (selected === null || (earliest ? value < selected : value > selected))) selected = value;
  }
  return selected;
}
function statuses(rows, allowed) {
  const result = Object.fromEntries([...allowed, 'UNKNOWN'].map(code => [code, 0]));
  for (const row of rows) {
    const status = typeof row?.status === 'string' && allowed.includes(row.status) ? row.status : 'UNKNOWN';
    result[status] += 1;
  }
  return result;
}

/** Existing, marked test databases only. No writer, initialization or worker IO. */
export function readWeComStageEvidence(input) {
  let db, transaction = false;
  try {
    if (!plain(input) || Reflect.ownKeys(input).some(key => !['filename', 'batchId', 'receiveId', 'openKfId', 'now'].includes(key))) fail();
    const { filename, batchId, receiveId, openKfId, now = () => new Date().toISOString() } = input;
    if (typeof filename !== 'string' || !filename.trim() || filename.includes('\0') || filename === ':memory:' || /^file:/i.test(filename) || typeof now !== 'function') fail();
    db = new DatabaseSync(resolve(filename), { readOnly: true });
    db.exec('BEGIN'); transaction = true;
    const count = db.prepare('SELECT COUNT(*) AS total FROM local_state').get();
    const row = db.prepare('SELECT schema_version, body FROM local_state WHERE id=1').get();
    if (count?.total !== 1 || row?.schema_version !== 1 || typeof row.body !== 'string') fail();
    const state = JSON.parse(row.body);
    validateWeComStageState(state, { batchId, receiveId, openKfId });
    const checkedAt = iso(now());
    if (!checkedAt) fail();
    const businessState = Object.fromEntries(businessKeys.map(key => [key, state[key]]));
    const evidence = {
      evidenceVersion: 1, checkedAt, batchId, profileKind: 'WECOM_TEXT_STAGE',
      counts: Object.fromEntries(Object.entries(collections).map(([key, collection]) => [key, state[collection].length])),
      statuses: Object.fromEntries(Object.entries(statusCodes).map(([key, allowed]) => [key, statuses(state[collections[key]], allowed)])),
      timing: {
        earliestFirstSeenAt: extrema(state.wecomMessages, 'firstSeenAt', true), latestFirstSeenAt: extrema(state.wecomMessages, 'firstSeenAt'),
        latestProductAt: extrema(state.batches, 'lastProductAt'), latestDeadline: extrema(state.batches, 'deadline'),
      },
      business: {
        counts: Object.fromEntries(businessKeys.map(key => [key, Object.keys(state[key]).length])),
        sha256: createHash('sha256').update(JSON.stringify(businessState)).digest('hex'),
      },
    };
    db.exec('COMMIT'); transaction = false;
    return evidence;
  } catch { fail(); }
  finally {
    if (transaction) { try { db?.exec('ROLLBACK'); } catch { /* Do not expose SQLite details. */ } }
    try { db?.close(); } catch { fail(); }
  }
}
