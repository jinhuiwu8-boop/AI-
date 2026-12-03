import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

const namespace = 'SOURCE_PAIRING_V1';
const statuses = new Set(['UNPAIRED', 'WAITING', 'CANDIDATE', 'CONFLICT', 'ACTIVE', 'REVOKED']);
const challengeStatuses = new Set(['WAITING', 'CANDIDATE', 'CONFLICT', 'CONSUMED', 'EXPIRED', 'CANCELLED']);
const pending = new Set(['WAITING', 'CANDIDATE', 'CONFLICT']);
const sha = value => createHash('sha256').update(value).digest('hex');
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const text = (value, max = 512) => typeof value === 'string' && value.length > 0 && value.length <= max && value.isWellFormed() && !/[\u0000-\u001f\u007f]/u.test(value);
const identifier = value => text(value, 2000) && !/\s/u.test(value);
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 1;
const fail = (code, status = 409) => { throw new DomainError(`SOURCE_PAIRING_${code}`, code === 'FORBIDDEN' ? '仅当前授权老板可操作来源配对。' : code === 'CONFIG_INVALID' ? '来源配对尚未完成有效配置。' : code === 'STATE_INVALID' ? '来源配对记录无效，尚未执行。' : code === 'INPUT_INVALID' ? '来源配对请求参数无效。' : '来源配对状态已变化或不满足条件，请刷新后核对。', status); };
function input(value, keys) {
  try {
    if (!plain(value) || Reflect.ownKeys(value).some(key => typeof key !== 'string' || !keys.includes(key)
      || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) fail('INPUT_INVALID', 400);
  } catch (error) { if (error instanceof DomainError) throw error; fail('INPUT_INVALID', 400); }
  return value;
}
function arrays(state) {
  state.sourceRegistrations ??= []; state.sourcePairingChallenges ??= [];
  if (!Array.isArray(state.sourceRegistrations) || !Array.isArray(state.sourcePairingChallenges) || !Array.isArray(state.sources)
    || !Array.isArray(state.wecomMessages) || !plain(state.operations)) fail('STATE_INVALID', 503);
}
function safeResult(value) {
  if (!plain(value) || !text(value.registrationId) || !statuses.has(value.status) || !integer(value.version)
    || (value.sourceId !== null && !text(value.sourceId))) fail('STATE_INVALID', 503);
  return { registrationId: value.registrationId, status: value.status, version: value.version, sourceId: value.sourceId };
}

export function createSourcePairingService(config = {}) {
  if (!plain(config)) fail('CONFIG_INVALID', 503);
  const { store, receiveId, allowedOpenKfIds, now = () => new Date().toISOString(), challengeSeconds = 600, maxObservations = 100 } = config;
  if (!store || typeof store.transact !== 'function' || typeof store.read !== 'function' || !identifier(receiveId)
    || !Array.isArray(allowedOpenKfIds) || !allowedOpenKfIds.length || !allowedOpenKfIds.every(identifier)
    || typeof now !== 'function' || !integer(challengeSeconds) || challengeSeconds > 86400 || !integer(maxObservations) || maxObservations > 1000) fail('CONFIG_INVALID', 503);
  const allowed = new Set(allowedOpenKfIds);
  const boss = actor => {
    try {
      if (!plain(actor)) fail('FORBIDDEN', 403);
      const properties = Object.getOwnPropertyDescriptors(actor);
      if (properties.role?.value !== 'boss' || properties.active?.value !== true || !text(properties.id?.value)) fail('FORBIDDEN', 403);
      return properties.id.value;
    } catch (error) { if (error instanceof DomainError) throw error; fail('FORBIDDEN', 403); }
  };
  const time = () => {
    let at;
    try { at = new Date(now()); } catch { fail('CLOCK_INVALID', 503); }
    if (!Number.isFinite(at.getTime())) fail('CLOCK_INVALID', 503);
    return at;
  };
  const result = registration => safeResult({ registrationId: registration.id, status: registration.status, version: registration.version, sourceId: registration.activeSourceId ?? null });
  const registrationIn = (state, id) => {
    const rows = state.sourceRegistrations.filter(row => row.id === id && row.receiveId === receiveId);
    if (rows.length !== 1) fail('REGISTRATION_NOT_FOUND', 404);
    const row = rows[0];
    if (!statuses.has(row.status) || !integer(row.version) || !Array.isArray(row.events)) fail('STATE_INVALID', 503);
    return row;
  };
  const version = (registration, expected) => { if (!integer(expected) || registration.version !== expected) fail('VERSION_CONFLICT'); };
  function touch(registration, status, at, type, actorId = null) {
    if (!integer(registration.version + 1)) fail('STATE_INVALID', 503);
    const previousStatus = registration.status, previousVersion = registration.version;
    registration.status = status; registration.version += 1; registration.updatedAt = at.toISOString();
    registration.events.push({ id: randomUUID(), type, previousStatus, status, previousVersion, version: registration.version, at: at.toISOString(), actorId });
  }
  const current = (state, registration) => {
    if (!registration.currentChallengeId) return null;
    const rows = state.sourcePairingChallenges.filter(row => row.id === registration.currentChallengeId && row.registrationId === registration.id && row.receiveId === receiveId);
    if (rows.length !== 1 || !challengeStatuses.has(rows[0].status) || !allowed.has(rows[0].openKfId) || !hex(rows[0].challengeHash)
      || !Number.isFinite(Date.parse(rows[0].createdAt)) || !Number.isFinite(Date.parse(rows[0].expiresAt)) || !Array.isArray(rows[0].observedMessageKeys)) fail('STATE_INVALID', 503);
    return rows[0];
  };
  function expire(registration, challenge, at) {
    if (!challenge || !pending.has(challenge.status) || Date.parse(challenge.expiresAt) > at.getTime()) return false;
    challenge.status = 'EXPIRED'; challenge.finishedAt = at.toISOString(); challenge.reason = 'EXPIRED';
    if (!['ACTIVE', 'REVOKED'].includes(registration.status)) touch(registration, 'UNPAIRED', at, 'CHALLENGE_EXPIRED');
    return true;
  }
  function evidence(row, at) {
    if (!plain(row) || row.receiveId !== receiveId || !allowed.has(row.openKfId) || row.origin !== 3 || row.messageType !== 'TEXT'
      || row.classification !== 'CONTROL' || row.controlType !== 'SOURCE_PAIRING' || row.sourceState !== 'UNVERIFIED' || row.intakeEligible !== false
      || !identifier(row.externalUserId) || !identifier(row.platformMessageId) || !hex(row.challengeHash) || !hex(row.messageKey) || !hex(row.contentDigest)
      || Object.hasOwn(row, 'text') || !Array.isArray(row.media) || row.media.length || !Number.isFinite(Date.parse(row.firstSeenAt))
      || Date.parse(row.firstSeenAt) > at.getTime() || row.messageKey !== sha(JSON.stringify([row.receiveId, row.openKfId, row.platformMessageId]))) return null;
    return row;
  }
  function applyEvidence(registration, challenge, row, at) {
    if (challenge.status === 'CONFLICT' || challenge.observedMessageKeys.includes(row.messageKey)) return;
    if (challenge.observedMessageKeys.length >= maxObservations) {
      challenge.status = 'CONFLICT'; challenge.reason = 'OBSERVATION_LIMIT'; touch(registration, 'CONFLICT', at, 'OBSERVATION_LIMIT'); return;
    }
    challenge.observedMessageKeys.push(row.messageKey);
    if (!challenge.candidateExternalUserId) {
      challenge.candidateExternalUserId = row.externalUserId; challenge.candidateMessageKey = row.messageKey;
      challenge.status = 'CANDIDATE'; touch(registration, 'CANDIDATE', at, 'CANDIDATE_OBSERVED');
    } else if (challenge.candidateExternalUserId !== row.externalUserId) {
      challenge.status = 'CONFLICT'; challenge.reason = 'MULTIPLE_IDENTITIES'; touch(registration, 'CONFLICT', at, 'IDENTITY_CONFLICT');
    }
  }
  function write(type, command, actorId, execute) {
    if (!text(command.operationId, 200)) fail('INPUT_INVALID', 400);
    const signature = sha(JSON.stringify({ type, command, actorId, receiveId }));
    const key = `source-pairing:v1:${sha(JSON.stringify([receiveId, actorId, command.operationId]))}`;
    const outcome = store.transact(state => {
      arrays(state);
      if (Object.hasOwn(state.operations, key)) {
        const old = state.operations[key];
        if (!plain(old) || old.namespace !== namespace || old.type !== type || old.receiveId !== receiveId || old.actorId !== actorId || old.signature !== signature) fail('IDEMPOTENCY_CONFLICT');
        return safeResult(old.result);
      }
      const value = execute(state, time());
      if (value?.rejection) return value;
      const safe = safeResult(value);
      Object.defineProperty(state.operations, key, { configurable: true, enumerable: true, writable: true,
        value: { namespace, type, receiveId, actorId, signature, result: safe } });
      return safe;
    });
    if (outcome?.rejection) fail(outcome.rejection);
    return outcome;
  }
  const service = {
    register(value, actor) {
      const actorId = boss(actor); input(value, ['operationId', 'wechatId']);
      if (!text(value.wechatId, 200) || !value.wechatId.trim()) fail('INPUT_INVALID', 400);
      const command = { operationId: value.operationId, wechatId: value.wechatId.trim() };
      return write('REGISTER', command, actorId, (state, at) => {
        if (state.sourceRegistrations.some(row => row.receiveId === receiveId && row.wechatId === command.wechatId)) fail('REGISTRATION_EXISTS');
        const registration = { id: randomUUID(), receiveId, wechatId: command.wechatId, status: 'UNPAIRED', version: 1,
          currentChallengeId: null, activeSourceId: null, createdAt: at.toISOString(), updatedAt: at.toISOString(),
          events: [{ id: randomUUID(), type: 'REGISTER', previousStatus: null, status: 'UNPAIRED', previousVersion: 0, version: 1, actorId, at: at.toISOString() }] };
        state.sourceRegistrations.push(registration); return result(registration);
      });
    },
    issue(value, actor) {
      const actorId = boss(actor); input(value, ['registrationId', 'openKfId', 'expectedVersion']);
      if (!text(value.registrationId) || !allowed.has(value.openKfId) || !integer(value.expectedVersion)) fail('INPUT_INVALID', 400);
      const command = { registrationId: value.registrationId, openKfId: value.openKfId, expectedVersion: value.expectedVersion };
      return store.transact(state => {
        arrays(state); const at = time(), registration = registrationIn(state, command.registrationId); version(registration, command.expectedVersion);
        if (registration.status === 'ACTIVE') fail('ACTIVE_REQUIRES_REVOKE');
        const prior = current(state, registration); expire(registration, prior, at);
        if (prior && pending.has(prior.status)) { prior.status = 'CANCELLED'; prior.reason = 'ROTATED'; prior.finishedAt = at.toISOString(); }
        let challengeToken, challengeHash;
        do { challengeToken = `DB-SOURCE-${randomBytes(32).toString('base64url')}`; challengeHash = sha(challengeToken); }
        while (state.sourcePairingChallenges.some(row => row.challengeHash === challengeHash));
        const challenge = { id: randomUUID(), registrationId: registration.id, receiveId, openKfId: command.openKfId, challengeHash,
          status: 'WAITING', createdAt: at.toISOString(), expiresAt: new Date(at.getTime() + challengeSeconds * 1000).toISOString(), observedMessageKeys: [] };
        state.sourcePairingChallenges.push(challenge); registration.currentChallengeId = challenge.id;
        touch(registration, 'WAITING', at, 'CHALLENGE_ISSUED', actorId);
        return { ...result(registration), challenge: { id: challenge.id, status: challenge.status, expiresAt: challenge.expiresAt }, challengeToken };
      });
    },
    observe(value) {
      input(value, ['messageKey']); if (!hex(value.messageKey)) fail('INPUT_INVALID', 400);
      const messageKey = value.messageKey;
      return store.transact(state => {
        arrays(state); const at = time(), rows = state.wecomMessages.filter(row => row.messageKey === messageKey);
        const row = rows.length === 1 && evidence(rows[0], at);
        if (!row) return { status: 'IGNORED' };
        const matches = state.sourcePairingChallenges.filter(challenge => challenge.receiveId === receiveId && challenge.openKfId === row.openKfId && challenge.challengeHash === row.challengeHash);
        if (matches.length !== 1) return { status: 'IGNORED' };
        const challenge = matches[0], registration = registrationIn(state, challenge.registrationId);
        if (registration.currentChallengeId !== challenge.id || !pending.has(challenge.status) || ['ACTIVE', 'REVOKED'].includes(registration.status)) return { status: 'IGNORED' };
        current(state, registration);
        if (Date.parse(row.firstSeenAt) < Date.parse(challenge.createdAt)) return { status: 'IGNORED' };
        if (!expire(registration, challenge, at)) applyEvidence(registration, challenge, row, at);
        return result(registration);
      });
    },
    confirm(value, actor) {
      const actorId = boss(actor); input(value, ['operationId', 'registrationId', 'challengeId', 'expectedVersion', 'personVerified']);
      if (!text(value.registrationId) || !text(value.challengeId) || !integer(value.expectedVersion) || value.personVerified !== true) fail('INPUT_INVALID', 400);
      const command = { operationId: value.operationId, registrationId: value.registrationId, challengeId: value.challengeId, expectedVersion: value.expectedVersion, personVerified: true };
      return write('CONFIRM', command, actorId, (state, at) => {
        const registration = registrationIn(state, command.registrationId); version(registration, command.expectedVersion);
        const challenge = current(state, registration);
        if (!challenge || challenge.id !== command.challengeId || !pending.has(challenge.status) || ['ACTIVE', 'REVOKED'].includes(registration.status)) fail('CHALLENGE_INVALID');
        if (expire(registration, challenge, at)) return { rejection: 'CHALLENGE_EXPIRED' };
        const evidenceRows = state.wecomMessages.map(row => evidence(row, at)).filter(row => row && row.openKfId === challenge.openKfId
          && row.challengeHash === challenge.challengeHash && Date.parse(row.firstSeenAt) >= Date.parse(challenge.createdAt))
          .sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt) || a.messageKey.localeCompare(b.messageKey));
        for (const row of evidenceRows) {
          if (state.wecomMessages.filter(item => item.messageKey === row.messageKey).length !== 1) return { rejection: 'EVIDENCE_CONFLICT' };
          applyEvidence(registration, challenge, row, at);
          if (challenge.status === 'CONFLICT') break;
        }
        if (challenge.status === 'CONFLICT') return { rejection: 'CHALLENGE_CONFLICT' };
        if (registration.version !== command.expectedVersion) return { rejection: 'VERSION_CONFLICT' };
        if (challenge.status !== 'CANDIDATE' || !identifier(challenge.candidateExternalUserId)) fail('CHALLENGE_INVALID');
        if (!challenge.observedMessageKeys.includes(challenge.candidateMessageKey) || !evidenceRows.some(row => row.messageKey === challenge.candidateMessageKey
          && row.externalUserId === challenge.candidateExternalUserId)) return { rejection: 'EVIDENCE_CONFLICT' };
        const finalAt = time();
        if (expire(registration, challenge, finalAt)) return { rejection: 'CHALLENGE_EXPIRED' };
        if (state.sources.some(source => source.provider === 'WECOM_KF' && source.receiveId === receiveId
          && source.registrationId === registration.id && source.active === true)) fail('STATE_INVALID', 503);
        const matches = state.sources.filter(source => source.provider === 'WECOM_KF' && source.receiveId === receiveId
          && source.openKfId === challenge.openKfId && source.externalUserId === challenge.candidateExternalUserId);
        if (matches.length > 1) fail('STATE_INVALID', 503);
        let source = matches[0];
        if (source && (source.registrationId !== registration.id || source.active === true)) fail('IDENTITY_ALREADY_BOUND');
        if (source) {
          if (!integer(source.authorizationVersion) || !integer(source.authorizationVersion + 1)) fail('STATE_INVALID', 503);
          source.active = true; source.authorizationVersion += 1; source.updatedAt = finalAt.toISOString(); source.activatedAt = finalAt.toISOString();
        } else {
          source = { id: randomUUID(), provider: 'WECOM_KF', receiveId, openKfId: challenge.openKfId, externalUserId: challenge.candidateExternalUserId,
            registrationId: registration.id, active: true, authorizationVersion: 1, activatedAt: finalAt.toISOString(), createdAt: finalAt.toISOString(), updatedAt: finalAt.toISOString() };
          state.sources.push(source);
        }
        challenge.status = 'CONSUMED'; challenge.finishedAt = finalAt.toISOString(); registration.activeSourceId = source.id;
        touch(registration, 'ACTIVE', finalAt, 'CONFIRMED', actorId); return result(registration);
      });
    },
    revoke(value, actor) {
      const actorId = boss(actor); input(value, ['operationId', 'registrationId', 'expectedVersion']);
      if (!text(value.registrationId) || !integer(value.expectedVersion)) fail('INPUT_INVALID', 400);
      const command = { operationId: value.operationId, registrationId: value.registrationId, expectedVersion: value.expectedVersion };
      return write('REVOKE', command, actorId, (state, at) => {
        const registration = registrationIn(state, command.registrationId); version(registration, command.expectedVersion);
        if (registration.activeSourceId && !state.sources.some(source => source.id === registration.activeSourceId && source.registrationId === registration.id
          && source.provider === 'WECOM_KF' && source.receiveId === receiveId)) fail('STATE_INVALID', 503);
        for (const source of state.sources.filter(source => source.provider === 'WECOM_KF' && source.receiveId === receiveId && source.registrationId === registration.id && source.active === true)) {
          if (!integer(source.authorizationVersion) || !integer(source.authorizationVersion + 1)) fail('STATE_INVALID', 503);
          source.active = false; source.authorizationVersion += 1; source.updatedAt = at.toISOString();
        }
        for (const challenge of state.sourcePairingChallenges.filter(row => row.receiveId === receiveId && row.registrationId === registration.id && pending.has(row.status))) {
          challenge.status = 'CANCELLED'; challenge.reason = 'REVOKED'; challenge.finishedAt = at.toISOString();
        }
        registration.activeSourceId = null; touch(registration, 'REVOKED', at, 'REVOKED', actorId); return result(registration);
      });
    },
    list(actor) {
      boss(actor); const state = store.read(), at = time();
      const rows = state.sourceRegistrations ?? [];
      if (!Array.isArray(rows)) fail('STATE_INVALID', 503);
      return rows.filter(row => row.receiveId === receiveId).map(registration => {
        const view = { ...result(registration), wechatId: registration.wechatId };
        const challenge = current({ ...state, sourcePairingChallenges: state.sourcePairingChallenges ?? [] }, registration);
        if (challenge) view.challenge = { id: challenge.id, status: challenge.status, effectiveStatus: pending.has(challenge.status)
          && Date.parse(challenge.expiresAt) <= at.getTime() ? 'EXPIRED' : challenge.status, expiresAt: challenge.expiresAt };
        return view;
      });
    },
  };
  return Object.freeze(service);
}
