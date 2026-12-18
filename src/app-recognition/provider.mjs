import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { DomainError } from '../shared/errors.mjs';
import { bailianAudioMimeTypes, createBailianTranscriber } from './bailian-asr.mjs';
import { cloudRulesModel } from './candidates.mjs';
import { parseRecognitionText } from './rule-parser.mjs';

const failure = (code, message, status = 503) => new DomainError(code, message, status);
const publicFailures = Object.freeze({
  INPUT_INVALID: ['识别输入不符合模型协议，请保留原输入后核对。', 400],
  INPUT_TOO_LARGE: ['内容超出模型当前入口限制，请分段识别。', 413],
  JETSON_IDENTITY_REQUIRED: ['命令目标尚未核实为Jetson，未进行模型识别。', 503],
  CONFIG_INVALID: ['Jetson识别私有配置尚未就绪。', 503],
  MODEL_NOT_READY: ['Jetson离线模型或运行依赖尚未就绪。', 503],
  MODEL_INTEGRITY_FAILED: ['离线模型完整性校验未通过，未加载模型。', 503],
  MODEL_BACKEND_MISMATCH: ['Jetson模型运行依赖版本不匹配。', 503],
  MODEL_OUTPUT_INVALID: ['模型候选内容未通过校验，手工明细已保留。', 502],
  MODEL_OUTPUT_TRUNCATED: ['模型结果未完整生成，请缩短内容后识别。', 502],
  MODEL_INFERENCE_FAILED: ['Jetson模型推理失败，原输入已保留。', 503],
  MODEL_OUT_OF_MEMORY: ['Jetson模型可用内存不足，本次未取得识别结果。', 503],
  MODEL_TIMEOUT: ['Jetson模型推理超时，原输入已保留。', 504],
  MODEL_BUSY: ['Jetson仍在处理另一段识别，请稍后重试原请求。', 409],
  AUDIO_INVALID: ['音频容器或编码不符合当前模型入口。', 415],
  AUDIO_TOO_LONG: ['音频超过当前模型技术时长，请分段识别。', 413],
  AUDIO_DECODE_FAILED: ['Jetson未能解码这段音频，原录音已保留。', 422],
  AUDIO_NO_SPEECH: ['这段录音未取得可用语音文字，请回放核对或重录。', 422],
  ASR_NOT_CONFIGURED: ['Jetson语音模型或解码工具尚未配置。', 503],
});
function commandFailure(bytes) {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (value?.protocol === 'APP_RECOGNITION_V1' && Object.keys(value).every(key => ['protocol', 'error'].includes(key))
        && value.error && typeof value.error === 'object' && !Array.isArray(value.error) && Object.keys(value.error).length === 1
        && typeof value.error.code === 'string' && Object.hasOwn(publicFailures, value.error.code)) {
      return failure(value.error.code, ...publicFailures[value.error.code]);
    }
  } catch { /* Never expose untrusted process output. */ }
  return failure('RECOGNITION_UNAVAILABLE', 'Jetson识别未成功；请核对设备、离线模型与依赖。');
}
export const defaultRecognitionLimits = Object.freeze({ maxTextChars: 20000, maxAudioBytes: 10 * 1024 * 1024, maxAudioSeconds: 60 });
export const recognitionAudioMimeTypes = Object.freeze(['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/aac']);
function recognitionLimits(config) {
  const limits = { ...defaultRecognitionLimits };
  const maximum = { ...defaultRecognitionLimits, maxAudioSeconds: 300 };
  for (const key of Object.keys(limits)) if (config[key] !== undefined) {
    if (!Number.isSafeInteger(config[key]) || config[key] <= 0 || config[key] > maximum[key]) throw failure('RECOGNITION_CONFIG_INVALID', '识别入口预算无效');
    limits[key] = config[key];
  }
  return limits;
}
function configuredProductAliases(rows = []) {
  const invalid = () => failure('RECOGNITION_CONFIG_INVALID', '识别私有配置的商品俗称无效');
  const validText = value => typeof value === 'string' && value.length <= 200 && value.trim().length > 0;
  if (!Array.isArray(rows) || rows.length > 2000) throw invalid();
  const bySku = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== 3
      || !validText(row.skuId) || !validText(row.name) || !(row.customerId === null || validText(row.customerId))) throw invalid();
    const skuId = row.skuId.trim();
    const aliases = bySku.get(skuId) ?? [];
    aliases.push({ name: row.name.trim(), customerId: row.customerId?.trim() ?? null });
    bySku.set(skuId, aliases);
  }
  return bySku;
}
export function createCommandRecognitionProvider(config) {
  if (config === undefined) return null;
  if (!config || typeof config !== 'object' || Array.isArray(config) || Object.keys(config).some(key => !['executable', 'args', 'timeoutMs', 'maxTextChars', 'maxAudioBytes', 'maxAudioSeconds', 'productAliases'].includes(key)) || typeof config.executable !== 'string' || !isAbsolute(config.executable) || !Array.isArray(config.args) || config.args.length > 100 || config.args.some(arg => typeof arg !== 'string' || /[\0\r\n]/.test(arg) || arg.length > 4096)) throw failure('RECOGNITION_CONFIG_INVALID', '识别私有配置无效');
  const limits = recognitionLimits(config);
  const timeoutMs = config.timeoutMs ?? 300000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000) throw failure('RECOGNITION_CONFIG_INVALID', '识别超时配置无效');
  return { limits, productAliases: configuredProductAliases(config.productAliases),
    async recognize(request) {
      return new Promise((resolve, reject) => {
        let child, timer, settled = false, size = 0;
        const output = [];
        const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); if (error) { child?.kill(); reject(error); } else resolve(value); };
        try { child = spawn(config.executable, [...config.args], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
        catch { finish(failure('RECOGNITION_UNAVAILABLE', 'Jetson识别命令尚未可用；输入已保留。')); return; }
        timer = setTimeout(() => finish(failure('RECOGNITION_TIMEOUT', 'Jetson识别超时；请保留原输入后重试。', 504)), timeoutMs);
        child.on('error', () => finish(failure('RECOGNITION_UNAVAILABLE', 'Jetson连接或识别命令不可用；输入已保留。')));
        child.stdin.on('error', () => finish(failure('RECOGNITION_UNAVAILABLE', 'Jetson识别输入未完成；原输入已保留。')));
        child.stdout.on('data', chunk => { size += chunk.length; if (size > 2 * 1024 * 1024) finish(failure('RECOGNITION_INVALID_RESULT', '识别结果超出受控范围。', 502)); else output.push(chunk); });
        // Model/SSH diagnostics may contain private paths. Never copy them into a public error or ordinary log.
        child.stderr.on('data', () => {});
        child.on('close', code => {
          if (settled) return;
          if (code !== 0) return finish(commandFailure(Buffer.concat(output)));
          try { finish(null, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(output)))); }
          catch { finish(failure('RECOGNITION_INVALID_RESULT', '识别回执不是完整受控结果。', 502)); }
        });
        child.stdin.end(JSON.stringify(request));
      });
    },
  };
}

export function createRecognitionProvider(config) {
  if (config?.provider !== 'CLOUD_RULES') return createCommandRecognitionProvider(config);
  if (Array.isArray(config) || Object.keys(config).some(key => !['provider', 'bailian', 'productAliases', ...Object.keys(defaultRecognitionLimits)].includes(key))) {
    throw failure('RECOGNITION_CONFIG_INVALID', '云端识别配置无效。');
  }
  const limits = recognitionLimits(config);
  const productAliases = configuredProductAliases(config.productAliases);
  const transcriber = createBailianTranscriber(config.bailian);
  return {
    kind: 'CLOUD_RULES', limits, productAliases, voice: Boolean(transcriber), audioMimeTypes: bailianAudioMimeTypes,
    async recognize(request, state) {
      const isVoice = request.inputType === 'VOICE';
      if (isVoice && !transcriber) throw failure('ASR_NOT_CONFIGURED', '百炼语音转写尚未配置，录音已保留。');
      const transcript = isVoice ? await transcriber.transcribe(request) : request.text;
      if (typeof transcript !== 'string' || !transcript.trim() || transcript.length > limits.maxTextChars) {
        throw failure('RECOGNITION_INVALID_RESULT', '语音转写结果无效或超出长度限制，录音已保留。', 502);
      }
      const candidate = parseRecognitionText(transcript, state, { configuredAliases: productAliases, selectedCustomerId: request.selectedCustomerId });
      return { protocol: request.protocol, operationId: request.operationId, inputType: request.inputType,
        inputSha256: request.inputSha256, transcript, candidate,
        model: { device: 'CLOUD', text: cloudRulesModel, ...(isVoice ? { asr: transcriber.model } : {}) } };
    },
  };
}
