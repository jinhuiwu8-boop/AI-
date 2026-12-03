import { isAbsolute, basename, join } from 'node:path';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createEmptyState, createStore } from '../shared/store.mjs';
import { DomainError } from '../shared/errors.mjs';

export const STAGE_BUSINESS_KEYS = Object.freeze(['orders', 'salesEvents', 'prices', 'priceEvents', 'printAttempts', 'correctionSamples', 'edgeDevices']);
const customer = { id: 'R14-C01', name: '联调客户_01', aliases: ['联调一号店'] };
const product = { id: 'R14-P01', name: '联调饮料', units: ['箱', '瓶'], bottlesPerCase: 12 };
const fail = () => { throw new DomainError('WECOM_STAGE_STATE_INVALID', '专用测试数据或范围校验未通过。', 503); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && value.isWellFormed() && !/[\s\u0000-\u001f\u007f]/u.test(value);
export function validateWeComStageScope({ batchId, receiveId, openKfId } = {}) {
  if (typeof batchId !== 'string' || !/^STAGE-[A-Z0-9][A-Z0-9_-]{5,63}$/.test(batchId) || !identifier(receiveId) || !identifier(openKfId)) fail();
}
export function createWeComStageState({ batchId, receiveId, openKfId, now = () => new Date().toISOString() } = {}) {
  validateWeComStageScope({ batchId, receiveId, openKfId });
  let createdAt;
  try { createdAt = new Date(now()).toISOString(); } catch { fail(); }
  const state = createEmptyState();
  state.customers = [structuredClone(customer)]; state.products = [structuredClone(product)];
  state.wecomStageProfile = { schemaVersion: 1, kind: 'WECOM_TEXT_STAGE', batchId, receiveId, openKfId, createdAt };
  return state;
}
/** Shared by the write guard and the genuinely read-only evidence reader. */
export function validateWeComStageState(state, scope) {
  validateWeComStageScope(scope);
  const { batchId, receiveId, openKfId } = scope, marker = state?.wecomStageProfile;
  const empty = createEmptyState();
  if (!plain(state) || state.schemaVersion !== 1 || Object.keys(state).some(key => !Object.hasOwn(empty, key) && key !== 'wecomStageProfile')
    || !plain(marker) || Object.keys(marker).sort().join(',') !== 'batchId,createdAt,kind,openKfId,receiveId,schemaVersion'
    || marker.schemaVersion !== 1 || marker.kind !== 'WECOM_TEXT_STAGE' || marker.batchId !== batchId || marker.receiveId !== receiveId || marker.openKfId !== openKfId
    || typeof marker.createdAt !== 'string' || !Number.isFinite(Date.parse(marker.createdAt))
    || JSON.stringify(state.customers) !== JSON.stringify([customer]) || JSON.stringify(state.products) !== JSON.stringify([product])) fail();
  for (const [key, initial] of Object.entries(empty)) {
    if (Array.isArray(initial) && !Array.isArray(state[key])) fail();
  }
  if (!plain(state.prices) || !plain(state.operations) || STAGE_BUSINESS_KEYS.some(key => Object.keys(state[key]).length)
    || state.notifications.length || state.wecomMediaJobs.length) fail();
  for (const key of ['wecomCallbacks', 'wecomSyncStreams', 'wecomMessages', 'wecomIntakeDeliveries', 'sourcePairingChallenges']) {
    if (state[key].some(row => !plain(row) || row.receiveId !== receiveId || row.openKfId !== openKfId)) fail();
  }
  if (state.sourceRegistrations.some(row => !plain(row) || row.receiveId !== receiveId)) fail();
  if (state.sources.some(row => !plain(row) || row.provider !== 'WECOM_KF' || row.receiveId !== receiveId || row.openKfId !== openKfId
    || !state.sourceRegistrations.some(reg => reg.id === row.registrationId))) fail();
  if (Object.values(state.operations).some(row => !plain(row) || row.namespace !== 'SOURCE_PAIRING_V1' || row.receiveId !== receiveId)) fail();
  const sourceIds = new Set(state.sources.map(row => row.id));
  if (['messages', 'batches', 'edgeJobs'].some(key => state[key].some(row => !plain(row) || !sourceIds.has(row.sourceId)))) fail();
  if (state.messages.some(row => row.type !== 'TEXT' || !Array.isArray(row.media) || row.media.length)
    || state.batches.some(row => !['OPEN', 'SEALED'].includes(row.status))
    || state.edgeJobs.some(row => row.status !== 'WAITING_EDGE' || row.candidate || row.reviewOrderId
      || !state.batches.some(batch => batch.id === row.batchId && batch.status === 'SEALED'))) fail();
  return true;
}
export function readWeComStageState(filename, scope) {
  let db;
  try {
    db = new DatabaseSync(filename, { readOnly: true });
    db.exec('BEGIN');
    const row = db.prepare('SELECT schema_version, body FROM local_state WHERE id=1').get();
    if (row?.schema_version !== 1) fail();
    const state = JSON.parse(row.body); validateWeComStageState(state, scope);
    db.exec('COMMIT'); return state;
  } catch { fail(); }
  finally { db?.close(); }
}
export function openWeComStageStore({ dataDirectory, ...scope }) {
  validateWeComStageScope(scope);
  if (typeof dataDirectory !== 'string' || !isAbsolute(dataDirectory) || basename(dataDirectory) !== scope.batchId) fail();
  const filename = join(dataDirectory, 'billing.sqlite');
  if (existsSync(dataDirectory)) {
    if (!lstatSync(dataDirectory).isDirectory() || lstatSync(dataDirectory).isSymbolicLink()) fail();
    if (existsSync(filename)) {
      if (!lstatSync(filename).isFile() || lstatSync(filename).isSymbolicLink()) fail();
      readWeComStageState(filename, scope);
    } else if (readdirSync(dataDirectory).length) fail();
  }
  const underlying = createStore({ filename, initialState: createWeComStageState(scope) });
  const guard = state => { validateWeComStageState(state, scope); return state; };
  try { guard(underlying.read()); } catch (error) { underlying.close(); throw error; }
  return Object.freeze({ filename, read: () => guard(underlying.read()), close: () => underlying.close(),
    transact(fn) { return underlying.transact(state => { guard(state); const result = fn(state); guard(state); return result; }); } });
}
