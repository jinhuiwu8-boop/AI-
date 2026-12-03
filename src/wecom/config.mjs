import { openSync, readSync, closeSync } from 'node:fs';
import { DomainError } from '../shared/errors.mjs';

export function readWeComCallbackConfiguration(filename) {
  let descriptor;
  try {
    descriptor = openSync(filename, 'r');
    const bytes = Buffer.alloc(16 * 1024 + 1);
    let length = 0, count;
    while (length < bytes.length && (count = readSync(descriptor, bytes, length, bytes.length - length, null)) > 0) length += count;
    if (length > 16 * 1024) throw new Error();
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['token', 'encodingAesKey', 'receiveId', 'allowedOpenKfIds', 'maxAgeSeconds', 'keyId'].includes(key))) throw new Error();
    return value;
  } catch {
    throw new DomainError('INVALID_WECOM_CONFIGURATION', '企微回调私有配置无法读取或格式无效', 503);
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
}

