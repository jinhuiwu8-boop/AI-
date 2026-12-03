import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../shared/errors.mjs';

export const APP_COOKIE = '__Host-billing_app';
const legacyOrigin = 'https://yunjiuzhang-ai-cashier.jinhuiwu8.chatgpt.site';
const challengeLifetime = 300;
const sessionLifetime = 2700;
const requestIdShape = /^[a-f0-9]{32}$/;
const digestShape = /^[a-f0-9]{64}$/;
const subjectShape = /^[A-Za-z0-9._:-]{1,128}$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function invalid(code, message, status) {
  throw new DomainError(code, message, status);
}

function decode(value, maximum) {
  if (typeof value !== 'string' || value.length > maximum || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.toString('base64url') === value ? decoded : null;
}

function deviceKey(value) {
  const encoded = decode(value, 150);
  try {
    const key = createPublicKey({ key: encoded, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails.namedCurve !== 'prime256v1' ||
        !key.export({ format: 'der', type: 'spki' }).equals(encoded)) throw new Error('Invalid key');
    return key;
  } catch {
    invalid('APP_KEY_INVALID', '手机授权密钥无效', 400);
  }
}

function httpsOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && value === url.origin) return value;
  } catch { /* handled below */ }
  invalid('APP_ACCESS_CONFIG_INVALID', '手机授权服务地址无效', 503);
}

function ownerAccess(device, key) {
  if (device && device.revokedAt !== null) {
    invalid('APP_DEVICE_REVOKED', '手机授权已撤销，请走授权恢复', 403);
  }
  if (device && device.publicKey !== key) {
    invalid('APP_DEVICE_ALREADY_BOUND', '此账号已授权另一台手机', 409);
  }
}

export function openFirstDeviceAccess({ filename, serviceOrigin, ownerSubject, handoffKey, now }) {
  const origin = httpsOrigin(serviceOrigin);
  const handoffSecret = decode(handoffKey, 43);
  if (typeof ownerSubject !== 'string' || !subjectShape.test(ownerSubject) || handoffSecret?.length !== 32) {
    invalid('APP_ACCESS_CONFIG_INVALID', '旧账号交接配置无效', 503);
  }
  const db = new DatabaseSync(filename);
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS app_access_config (id INTEGER PRIMARY KEY CHECK (id=1), origin TEXT NOT NULL, owner_subject TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_device (id INTEGER PRIMARY KEY CHECK (id=1), public_key TEXT NOT NULL, revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS app_device_challenge (id TEXT PRIMARY KEY, public_key TEXT NOT NULL, expires_at INTEGER NOT NULL, approved INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS app_device_session (id INTEGER PRIMARY KEY CHECK (id=1), token_digest TEXT NOT NULL, csrf TEXT NOT NULL, expires_at INTEGER NOT NULL);`);
    db.prepare('INSERT OR IGNORE INTO app_access_config VALUES (1, ?, ?)').run(origin, ownerSubject);
    const config = db.prepare('SELECT origin, owner_subject AS ownerSubject FROM app_access_config WHERE id=1').get();
    if (config.origin !== origin || config.ownerSubject !== ownerSubject) {
      invalid('APP_ACCESS_CONFIG_INVALID', '此授权库已绑定其他业务地址或账号', 503);
    }
  } catch (error) {
    db.close();
    throw error;
  }

  const time = () => Math.floor(new Date(now()).valueOf() / 1000);
  const deviceRow = db.prepare('SELECT public_key AS publicKey, revoked_at AS revokedAt FROM app_device WHERE id=1');
  const challengeRow = db.prepare('SELECT public_key AS publicKey, expires_at AS expiresAt, approved FROM app_device_challenge WHERE id=?');
  const sessionRow = db.prepare('SELECT token_digest AS tokenDigest, csrf, expires_at AS expiresAt FROM app_device_session WHERE id=1');
  const cookieValue = random => randomBytes(random).toString('hex');

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function pending(requestId, currentTime) {
    if (typeof requestId !== 'string' || !requestIdShape.test(requestId)) {
      invalid('APP_CHALLENGE_INVALID', '授权请求无效', 400);
    }
    const challenge = challengeRow.get(requestId);
    if (!challenge || challenge.expiresAt <= currentTime) {
      invalid('APP_CHALLENGE_EXPIRED', '授权请求已过期，请重新开始', 410);
    }
    return challenge;
  }

  function authorize(cookieHeader, currentTime) {
    const prefix = `${APP_COOKIE}=`;
    const matches = (cookieHeader ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(prefix));
    const token = matches.length === 1 ? matches[0].slice(prefix.length) : '';
    const saved = sessionRow.get();
    const device = deviceRow.get();
    if (!digestShape.test(token) || !device || device.revokedAt !== null || !saved || saved.expiresAt <= currentTime ||
        !timingSafeEqual(Buffer.from(saved.tokenDigest, 'hex'), Buffer.from(hash(token), 'hex'))) {
      invalid('APP_SESSION_REQUIRED', '请先在获授权的手机上登录', 401);
    }
    return saved;
  }

  return {
    origin,
    actor: Object.freeze({ id: ownerSubject, role: 'boss', active: true }),
    challenge({ publicKey }) {
      deviceKey(publicKey);
      return transaction(() => {
        const currentTime = time();
        db.prepare('DELETE FROM app_device_challenge WHERE expires_at <= ?').run(currentTime);
        const device = deviceRow.get();
        ownerAccess(device, publicKey);
        const count = db.prepare('SELECT COUNT(*) AS count FROM app_device_challenge').get().count;
        if (count >= 256) invalid('APP_CHALLENGE_LIMIT', '授权请求过多，请稍后再试', 429);
        const requestId = cookieValue(16);
        db.prepare('INSERT INTO app_device_challenge (id,public_key,expires_at) VALUES (?,?,?)')
          .run(requestId, publicKey, currentTime + challengeLifetime);
        return { requestId, approvalUrl: device ? null : `${legacyOrigin}/api/app-device/approve?requestId=${requestId}` };
      });
    },
    approve({ requestId, subject, issuedAt, proof }) {
      const currentTime = time();
      if (typeof requestId !== 'string' || !requestIdShape.test(requestId) || subject !== ownerSubject ||
          !Number.isSafeInteger(issuedAt) || Math.abs(currentTime - issuedAt) > 60 ||
          typeof proof !== 'string' || !digestShape.test(proof)) {
        invalid('APP_APPROVAL_INVALID', '旧账号授权校验失败', 403);
      }
      const expected = createHmac('sha256', handoffSecret)
        .update(`W33-LEGACY-APP-APPROVAL/1\n${origin}\n${requestId}\n${subject}\n${issuedAt}`).digest();
      if (!timingSafeEqual(expected, Buffer.from(proof, 'hex'))) invalid('APP_APPROVAL_INVALID', '旧账号授权校验失败', 403);
      return transaction(() => {
        const challenge = pending(requestId, currentTime);
        ownerAccess(deviceRow.get(), challenge.publicKey);
        db.prepare('UPDATE app_device_challenge SET approved=1 WHERE id=?').run(requestId);
        return { approved: true };
      });
    },
    claim({ requestId, signature }) {
      return transaction(() => {
        const currentTime = time();
        const challenge = pending(requestId, currentTime);
        const proof = decode(signature, 100);
        const message = Buffer.from(`W33-APP-DEVICE-CLAIM/1\n${origin}\n${requestId}`);
        if (!proof || !verify('sha256', message, deviceKey(challenge.publicKey), proof)) {
          invalid('APP_SIGNATURE_INVALID', '手机授权签名校验失败', 403);
        }
        const device = deviceRow.get();
        ownerAccess(device, challenge.publicKey);
        if (!device && challenge.approved !== 1) {
          invalid('APP_APPROVAL_REQUIRED', '请先在旧云酒账确认授权', 409);
        }
        if (!device) db.prepare('INSERT INTO app_device (id,public_key) VALUES (1,?)').run(challenge.publicKey);
        db.prepare('DELETE FROM app_device_challenge WHERE id=?').run(requestId);
        const token = cookieValue(32);
        db.prepare('INSERT OR REPLACE INTO app_device_session VALUES (1,?,?,?)')
          .run(hash(token), cookieValue(32), currentTime + sessionLifetime);
        return `${APP_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${sessionLifetime}`;
      });
    },
    session(cookieHeader) { return authorize(cookieHeader, time()); },
    revoke(cookieHeader, presentedCsrf) {
      transaction(() => {
        const currentTime = time();
        const session = authorize(cookieHeader, currentTime);
        if (typeof presentedCsrf !== 'string' || !digestShape.test(presentedCsrf) ||
            !timingSafeEqual(Buffer.from(session.csrf, 'hex'), Buffer.from(presentedCsrf, 'hex'))) {
          invalid('CSRF_REQUIRED', '页面验证已失效，请重新登录', 403);
        }
        db.prepare('UPDATE app_device SET revoked_at=? WHERE id=1').run(currentTime);
        db.prepare('DELETE FROM app_device_session').run();
        db.prepare('DELETE FROM app_device_challenge').run();
      });
    },
    close() { db.close(); },
  };
}
