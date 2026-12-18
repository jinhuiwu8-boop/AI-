import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DomainError } from '../shared/errors.mjs';

const model = 'fun-asr-flash-2026-06-15';
const maxAudioBytes = 10 * 1024 * 1024;
const maxResponseBytes = 2 * 1024 * 1024;
const maxTranscriptChars = 20000;
const maxCredentialBytes = 4096;
const audioFormats = new Map([
  ['audio/webm', ['webm', 'audio/webm']],
  ['audio/mp4', ['mp4', 'audio/mp4']],
  ['audio/m4a', ['m4a', 'audio/mp4']],
  ['audio/x-m4a', ['m4a', 'audio/mp4']],
  ['audio/wav', ['wav', 'audio/wav']],
  ['audio/x-wav', ['wav', 'audio/wav']],
  ['audio/mpeg', ['mp3', 'audio/mpeg']],
  ['audio/mp3', ['mp3', 'audio/mpeg']],
  ['audio/aac', ['aac', 'audio/aac']],
  ['audio/ogg', ['ogg', 'audio/ogg']],
]);
export const bailianAudioMimeTypes = Object.freeze([...audioFormats.keys()]);

function invalidConfig() {
  return new DomainError('RECOGNITION_CONFIG_INVALID', '百炼语音识别私有配置无效。', 503);
}

function invalidCredential() {
  return new DomainError('RECOGNITION_CONFIG_INVALID', '百炼语音识别服务凭据无法读取或格式无效。', 503);
}

function apiKeyFrom(env) {
  const { DASHSCOPE_API_KEY: key, CREDENTIALS_DIRECTORY: directory } = env;
  if (key !== undefined) return typeof key === 'string' && !key.trim() ? null : key;
  if (directory === undefined || directory === '') return null;
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw invalidCredential();

  try {
    if (!lstatSync(directory).isDirectory()) throw invalidCredential();
    const path = join(directory, 'dashscope-api-key');
    const expected = lstatSync(path);
    if (!expected.isFile() || expected.size > maxCredentialBytes) throw invalidCredential();
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const actual = fstatSync(fd);
      if (!actual.isFile() || actual.size > maxCredentialBytes || actual.ino !== expected.ino || actual.dev !== expected.dev) {
        throw invalidCredential();
      }
      const bytes = Buffer.alloc(maxCredentialBytes + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset);
        if (count === 0) break;
        offset += count;
      }
      const keyFromFile = bytes.subarray(0, offset).toString('utf8').trim();
      if (offset > maxCredentialBytes || !/^[\x21-\x7e]+$/.test(keyFromFile)) throw invalidCredential();
      return keyFromFile;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw invalidCredential();
  }
}

function requestError(error, signal, readingResponse = false) {
  if (signal.aborted || error?.name === 'TimeoutError') {
    return new DomainError('RECOGNITION_TIMEOUT', '语音转写超时，原录音已保留。', 504);
  }
  return readingResponse
    ? new DomainError('RECOGNITION_INVALID_RESULT', '语音转写未返回可用结果。', 502)
    : new DomainError('RECOGNITION_UNAVAILABLE', '语音转写服务暂不可用，原录音已保留。', 503);
}

async function readResult(body) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > maxResponseBytes) throw new Error('ASR_RESPONSE_TOO_LARGE');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
}

export function createBailianTranscriber(config, { fetchImplementation = globalThis.fetch, env = process.env } = {}) {
  if (config === undefined) return null;
  if (!config || typeof config !== 'object' || Array.isArray(config)
    || Object.keys(config).some(key => !['workspaceId', 'vocabularyId', 'timeoutMs'].includes(key))) throw invalidConfig();
  const { workspaceId, vocabularyId, timeoutMs = 30000 } = config;
  if (typeof workspaceId !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workspaceId)
    || (vocabularyId !== undefined && (typeof vocabularyId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(vocabularyId)))
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) throw invalidConfig();

  const apiKey = apiKeyFrom(env);
  if (apiKey === null) return null;
  if (typeof apiKey !== 'string' || apiKey.length > maxCredentialBytes || !/^[\x21-\x7e]+$/.test(apiKey)
    || typeof fetchImplementation !== 'function') throw invalidConfig();

  const endpoint = `https://${workspaceId}.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation`;
  return {
    model,
    async transcribe({ audioBase64, audioMimeType } = {}) {
      const mime = typeof audioMimeType === 'string' ? audioMimeType.split(';', 1)[0].trim().toLowerCase() : '';
      const audioFormat = audioFormats.get(mime);
      if (!audioFormat || typeof audioBase64 !== 'string' || !audioBase64) {
        throw new DomainError('AUDIO_INVALID', '录音格式或内容不符合当前语音入口要求。', 415);
      }
      if (audioBase64.length > Math.ceil(maxAudioBytes / 3) * 4) {
        throw new DomainError('INPUT_TOO_LARGE', '录音超出当前入口大小限制，请分段识别。', 413);
      }
      const audio = Buffer.from(audioBase64, 'base64');
      if (!audio.length || audio.toString('base64') !== audioBase64) {
        throw new DomainError('AUDIO_INVALID', '录音编码无效。', 415);
      }
      if (audio.length > maxAudioBytes) {
        throw new DomainError('INPUT_TOO_LARGE', '录音超出当前入口大小限制，请分段识别。', 413);
      }
      const [format, dataMime] = audioFormat;
      const parameters = { format };
      if (vocabularyId !== undefined) parameters.vocabulary_id = vocabularyId;
      const body = JSON.stringify({
        model,
        input: { messages: [{ role: 'user', content: [{
          type: 'input_audio',
          input_audio: { data: `data:${dataMime};base64,${audioBase64}` },
        }] }] },
        parameters,
      });
      const signal = AbortSignal.timeout(timeoutMs);
      let response;
      try {
        response = await fetchImplementation(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'X-DashScope-SSE': 'disable' },
          body,
          signal,
        });
      } catch (error) {
        throw requestError(error, signal);
      }
      if (!response?.ok) {
        response?.body?.cancel().catch(() => {});
        throw requestError(undefined, signal);
      }

      let result;
      try {
        result = await readResult(response.body);
      } catch (error) {
        throw requestError(error, signal, true);
      }
      if (result?.code) throw requestError(undefined, signal);
      const text = result?.output?.text;
      if (typeof text !== 'string' || text.length > maxTranscriptChars) throw requestError(undefined, signal, true);
      if (!text.trim()) throw new DomainError('AUDIO_NO_SPEECH', '这段录音未取得可用语音文字，请回放核对或重录。', 422);
      return text.trim();
    },
  };
}
