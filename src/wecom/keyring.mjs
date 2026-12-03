import { DomainError } from '../shared/errors.mjs';

export function createWeComKeyResolver({ keys, legacyKeyId } = {}) {
  const valid = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(value);
  if (!Array.isArray(keys) || !keys.length || keys.length > 32 || (legacyKeyId !== undefined && !valid(legacyKeyId))) {
    throw new DomainError('WECOM_KEYRING_INVALID', '企微密钥集合配置无效', 503);
  }
  const registry = new Map();
  for (const entry of keys) {
    if (!entry || !valid(entry.keyId) || registry.has(entry.keyId) || typeof entry.protocol?.restoreStoredNotification !== 'function') {
      throw new DomainError('WECOM_KEYRING_INVALID', '企微密钥集合配置无效', 503);
    }
    registry.set(entry.keyId, entry.protocol);
  }
  if (legacyKeyId !== undefined && !registry.has(legacyKeyId)) throw new DomainError('WECOM_KEYRING_INVALID', '旧通知密钥映射无效', 503);
  return record => {
    const id = record?.keyId ?? legacyKeyId;
    if (!id || !registry.has(id)) throw new DomainError('WECOM_KEY_NOT_AVAILABLE', '持久通知所需密钥未配置', 503);
    try { return registry.get(id).restoreStoredNotification(record); }
    catch {
      throw new DomainError('WECOM_STORED_NOTIFICATION_INVALID', '持久通知与密钥或原校验信息不匹配', 409);
    }
  };
}
