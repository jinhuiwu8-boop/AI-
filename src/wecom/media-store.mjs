import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError } from '../shared/errors.mjs';

export const WECOM_MEDIA_MAX_BYTES = 8 * 1024 * 1024;
const pythonDefault = 'C:/Users/Administrator/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe';
const persistence = fileURLToPath(new URL('../../tools/persist_wecom_media.py', import.meta.url));
const extensions = Object.freeze({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'audio/amr': 'amr', 'audio/amr-wb': 'awb' });
const helperCodes = new Set(['WECOM_MEDIA_UNSUPPORTED', 'WECOM_MEDIA_INVALID_FORMAT', 'WECOM_MEDIA_DECODE_LIMIT', 'WECOM_MEDIA_TOO_LARGE', 'WECOM_MEDIA_INPUT_INVALID', 'WECOM_MEDIA_CONFIG_INVALID', 'WECOM_MEDIA_PATH_INVALID', 'WECOM_MEDIA_REFERENCE_INVALID', 'WECOM_MEDIA_OBJECT_CORRUPT', 'WECOM_MEDIA_STORAGE_FAILED']);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hashText = values => digest(Buffer.from(JSON.stringify(values), 'utf8'));
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fail = (code, status = 400) => { throw new DomainError(code, '企微媒体尚未通过私有收件校验，请保留原任务。', status); };
const identity = value => typeof value === 'string' && value.length > 0 && value.length <= 2000 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value) && value.isWellFormed();

/** All directory pinning, file IO and atomic publication occur in one helper. */
export function createWeComMediaStore({ directory, pythonPath = pythonDefault, maxBytes = WECOM_MEDIA_MAX_BYTES } = {}) {
  if (typeof directory !== 'string' || !directory || directory.includes('\0') || typeof pythonPath !== 'string' || !pythonPath || pythonPath.includes('\0') || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > WECOM_MEDIA_MAX_BYTES) fail('WECOM_MEDIA_CONFIG_INVALID', 503);
  const root = resolve(directory);
  function run(request, bytes = Buffer.alloc(0)) {
    const metadata = Buffer.from(JSON.stringify({ root, maxBytes, ...request }), 'utf8');
    if (metadata.length > 16384) fail('WECOM_MEDIA_INPUT_INVALID');
    const size = Buffer.alloc(4); size.writeUInt32BE(metadata.length);
    let result;
    try { result = spawnSync(pythonPath, ['-X', 'utf8', persistence], { input: Buffer.concat([size, metadata, bytes]), timeout: 15000, maxBuffer: 16 * 1024, encoding: 'utf8', windowsHide: true }); }
    catch { fail('WECOM_MEDIA_INSPECT_FAILED', 503); }
    if (result.error) fail(result.error.code === 'ENOENT' ? 'WECOM_MEDIA_INSPECT_UNAVAILABLE' : result.error.code === 'ETIMEDOUT' ? 'WECOM_MEDIA_INSPECT_TIMEOUT' : 'WECOM_MEDIA_INSPECT_FAILED', 503);
    let output;
    try { output = JSON.parse(result.stdout); } catch { fail('WECOM_MEDIA_INSPECT_FAILED', 503); }
    if (result.status !== 0 || output?.ok !== true) {
      if (!helperCodes.has(output?.errorCode)) fail('WECOM_MEDIA_INSPECT_FAILED', 503);
      fail(output.errorCode, ['WECOM_MEDIA_TOO_LARGE', 'WECOM_MEDIA_DECODE_LIMIT'].includes(output.errorCode) ? 413 : output.errorCode === 'WECOM_MEDIA_PATH_INVALID' ? 403 : output.errorCode === 'WECOM_MEDIA_OBJECT_CORRUPT' ? 409 : ['WECOM_MEDIA_STORAGE_FAILED', 'WECOM_MEDIA_CONFIG_INVALID'].includes(output.errorCode) ? 503 : 422);
    }
    if (!plain(output)) fail('WECOM_MEDIA_INSPECT_FAILED', 503);
    return output;
  }
  const initialized = run({ mode: 'init' });
  if (Object.keys(initialized).length !== 2 || typeof initialized.rootIdentity !== 'string' || !/^[0-9]+:[0-9]+$/.test(initialized.rootIdentity)) fail('WECOM_MEDIA_INSPECT_FAILED', 503);
  const rootIdentity = initialized.rootIdentity;
  function validateReference(reference) {
    const fields = ['objectKey', 'relativePath', 'sha256', 'sizeBytes', 'mimeType', 'kind', 'width', 'height', 'durationMs'];
    if (!plain(reference) || Object.keys(reference).some(key => !fields.includes(key)) || !validHash(reference.objectKey) || !validHash(reference.sha256)
      || !Number.isSafeInteger(reference.sizeBytes) || reference.sizeBytes < 1 || reference.sizeBytes > maxBytes || !Object.hasOwn(extensions, reference.mimeType) || !['IMAGE', 'VOICE'].includes(reference.kind)
      || typeof reference.relativePath !== 'string' || !new RegExp(`^[a-f0-9]{64}/${reference.objectKey}\\.${extensions[reference.mimeType]}$`).test(reference.relativePath)) fail('WECOM_MEDIA_REFERENCE_INVALID');
    if (reference.kind === 'IMAGE') {
      if (!reference.mimeType.startsWith('image/') || !Number.isSafeInteger(reference.width) || !Number.isSafeInteger(reference.height) || reference.width < 1 || reference.height < 1 || reference.width * reference.height > 40_000_000 || Object.hasOwn(reference, 'durationMs')) fail('WECOM_MEDIA_REFERENCE_INVALID');
    } else if (!reference.mimeType.startsWith('audio/') || !Number.isSafeInteger(reference.durationMs) || reference.durationMs < 20 || reference.durationMs % 20 || Object.hasOwn(reference, 'width') || Object.hasOwn(reference, 'height')) fail('WECOM_MEDIA_REFERENCE_INVALID');
  }
  function returnedReference(output) {
    if (Object.keys(output).length !== 2) fail('WECOM_MEDIA_INSPECT_FAILED', 503);
    validateReference(output.reference);
    return output.reference;
  }
  function verify(reference) {
    validateReference(reference);
    const expected = structuredClone(reference);
    const result = returnedReference(run({ mode: 'verify', rootIdentity, reference: expected }));
    if (Object.keys(result).length !== Object.keys(expected).length || Object.keys(result).some(key => result[key] !== expected[key])) fail('WECOM_MEDIA_OBJECT_CORRUPT', 409);
    return result;
  }
  function save(input) {
    if (!plain(input) || !['receiveId', 'openKfId', 'messageKey', 'mediaId'].every(key => identity(input[key])) || !['IMAGE', 'VOICE'].includes(input.kind)
      || !(input.bytes instanceof Uint8Array) || (input.declaredMimeType !== undefined && (typeof input.declaredMimeType !== 'string' || input.declaredMimeType.length > 2000))) fail('WECOM_MEDIA_INPUT_INVALID');
    if (!input.bytes.byteLength) fail('WECOM_MEDIA_INVALID_FORMAT', 422);
    if (input.bytes.byteLength > maxBytes) fail('WECOM_MEDIA_TOO_LARGE', 413);
    const bytes = Buffer.from(input.bytes), sha256 = digest(bytes);
    const scopeHash = hashText([input.receiveId, input.openKfId]);
    const objectKey = hashText([input.receiveId, input.openKfId, input.messageKey, input.mediaId, input.kind, sha256]);
    const reference = returnedReference(run({ mode: 'save', rootIdentity, scopeHash, objectKey, sha256, kind: input.kind, sizeBytes: bytes.length }, bytes));
    if (reference.objectKey !== objectKey || reference.sha256 !== sha256 || reference.sizeBytes !== bytes.length || reference.kind !== input.kind || reference.relativePath !== `${scopeHash}/${objectKey}.${extensions[reference.mimeType]}`) fail('WECOM_MEDIA_OBJECT_CORRUPT', 409);
    return reference;
  }
  const controlled = fn => value => {
    try { return fn(value); }
    catch (error) { if (error instanceof DomainError) throw error; fail('WECOM_MEDIA_STORAGE_FAILED', 503); }
  };
  return Object.freeze({ save: controlled(save), verify: controlled(verify) });
}
