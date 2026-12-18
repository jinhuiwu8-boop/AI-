import { createHash } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';
import { recognitionCatalog, resolveRecognition } from './candidates.mjs';
import { defaultRecognitionLimits, recognitionAudioMimeTypes } from './provider.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const fail = (code, message, status = 400) => { throw new DomainError(code, message, status); };
export function createAppRecognitionService({ store, provider = null, integratedTrial, now = () => new Date().toISOString() }) {
  let transportBusy = false;
  const inflight = new Map();
  const limits = provider?.limits ?? defaultRecognitionLimits;
  const cloudRules = provider?.kind === 'CLOUD_RULES';
  const audioMimeTypes = provider?.audioMimeTypes ?? recognitionAudioMimeTypes;
  function scoped() {
    const state = store.read();
    const workspace = state.uiScope === 'FIRST_DEVICE_TEST' ? integratedTrial
      : state.uiScope === 'REAL_CUSTOMER_SOURCE_TEST' ? state.testWorkbench : null;
    if (!workspace?.workspaceId || !workspace.cloudInstanceId) fail('RECOGNITION_SCOPE_DISABLED', '当前入口未启用APP测试识别。', 409);
    return { state, workspace };
  }
  function authorize(actor) { if (actor?.role !== 'boss' || actor.active !== true) fail('FORBIDDEN', '仅当前授权老板可识别。', 403); }
  function prepare(input, actor) {
    authorize(actor); const { state, workspace } = scoped();
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['operationId', 'inputType', 'text', 'audio', 'audioMimeType', 'customerId'].includes(key)) || typeof input.operationId !== 'string' || !/^[A-Za-z0-9._:-]{1,150}$/.test(input.operationId) || !['TEXT', 'VOICE'].includes(input.inputType)) fail('INVALID_INPUT', '识别请求参数无效。');
    if (input.customerId !== undefined && input.customerId !== null && (typeof input.customerId !== 'string' || !state.customers.some(row => row.id === input.customerId))) fail('UNKNOWN_CUSTOMER', '请选择当前测试客户。', 409);
    let payload;
    if (input.inputType === 'TEXT') {
      if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > limits.maxTextChars || input.audio !== undefined || input.audioMimeType !== undefined) fail('INVALID_RECOGNITION_TEXT', '请填写入口范围内的开单文字。');
      payload = Buffer.from(input.text, 'utf8');
    } else {
      if (!Buffer.isBuffer(input.audio) || input.audio.length === 0 || input.audio.length > limits.maxAudioBytes || input.text !== undefined || !audioMimeTypes.includes(input.audioMimeType)) fail('INVALID_RECOGNITION_AUDIO', '录音格式或大小不符合当前入口要求。');
      payload = input.audio;
    }
    const inputSha256 = sha(payload);
    const customerId = input.customerId ?? null;
    const signature = sha(JSON.stringify({ workspaceId: workspace.workspaceId, inputType: input.inputType, inputSha256, audioMimeType: input.audioMimeType ?? null, customerId, actorId: actor.id }));
    return { state, workspace, signature, request: { protocol: 'APP_RECOGNITION_V1', operationId: input.operationId, inputType: input.inputType, inputSha256, selectedCustomerId: customerId,
      ...(input.inputType === 'TEXT' ? { text: input.text } : { audioBase64: payload.toString('base64'), audioMimeType: input.audioMimeType }),
      catalog: recognitionCatalog(state) }, customerId };
  }
  return {
    status() {
      const { state, workspace } = scoped();
      const lastVerifiedAt = (state.appRecognitions ?? []).filter(row => row.status === 'COMPLETED' && row.result?.testWorkspaceId === workspace.workspaceId).at(-1)?.result.createdAt ?? null;
      const reason = cloudRules ? (provider.voice ? '云端文字匹配和百炼语音转写已配置。' : '云端文字匹配可用，百炼语音转写尚未配置。')
        : (provider ? '已配置Jetson命令，实际模型与设备须以本次识别结果为准。' : 'Jetson真实识别尚未连接；文字、录音和手工明细可保留。');
      return { configured: Boolean(provider), provider: cloudRules ? 'CLOUD_RULES' : 'JETSON_COMMAND',
        text: Boolean(provider), voice: cloudRules ? provider.voice : Boolean(provider), reason,
        limits: { ...limits }, audioMimeTypes: [...audioMimeTypes], lastVerifiedAt };
    },
    async recognize(input, actor) {
      const value = prepare(input, actor); const { request, signature, customerId, workspace } = value;
      const previous = (value.state.appRecognitions ?? []).find(row => row.operationId === request.operationId);
      if (previous && previous.signature !== signature) fail('IDEMPOTENCY_CONFLICT', '同一识别编号不能改变输入或客户。', 409);
      if (previous?.result) return structuredClone(previous.result);
      if (inflight.has(request.operationId)) {
        if (inflight.get(request.operationId).signature !== signature) fail('IDEMPOTENCY_CONFLICT', '同一识别编号不能改变输入。', 409);
        return structuredClone(await inflight.get(request.operationId).promise);
      }
      if (!provider) fail('RECOGNITION_NOT_CONFIGURED', 'Jetson真实识别尚未连接；原输入和手工明细已保留。', 503);
      if (cloudRules && request.inputType === 'VOICE' && !provider.voice) fail('ASR_NOT_CONFIGURED', '百炼语音转写尚未配置，录音已保留。', 503);
      const usesTransport = !cloudRules || request.inputType === 'VOICE';
      if (usesTransport && transportBusy) fail('RECOGNITION_BUSY', cloudRules ? '另一段录音正在转写，请稍后重试。' : 'Jetson正在识别另一段内容，请保留输入后重试。', 409);
      // Freeze the actual request used by this attempt. Completed pre-W20 rows
      // are replayed above and never acquire guessed ownership retrospectively.
      const reviewBinding = { schemaVersion: 1,
        actorId: typeof actor.id === 'string' && actor.id.trim() ? actor.id : null,
        testWorkspaceId: workspace.workspaceId,
        sourceCloudInstanceId: workspace.cloudInstanceId,
        inputType: request.inputType, inputSha256: request.inputSha256,
        catalog: structuredClone(request.catalog), catalogSha256: sha(JSON.stringify(request.catalog)),
        ...(request.inputType === 'TEXT' ? { text: request.text } : {}) };
      store.transact(state => {
        state.appRecognitions ??= [];
        const record = state.appRecognitions.find(row => row.operationId === request.operationId);
        if (record && record.signature !== signature) fail('IDEMPOTENCY_CONFLICT', '识别输入已变化。', 409);
        if (record) Object.assign(record, { status: 'RUNNING', reviewBinding, updatedAt: now() });
        else state.appRecognitions.push({ operationId: request.operationId, signature, status: 'RUNNING', inputType: request.inputType, inputSha256: request.inputSha256, reviewBinding, createdAt: now() });
      });
      if (usesTransport) transportBusy = true;
      const promise = (async () => {
        try {
          const raw = await Promise.resolve().then(() => provider.recognize(request, value.state));
          const result = resolveRecognition(store.read(), raw, { ...request, customerId },
            { now, workspace, configuredAliases: provider.productAliases, expectedDevice: cloudRules ? 'CLOUD' : 'JETSON' });
          store.transact(state => {
            const record = state.appRecognitions.find(row => row.operationId === request.operationId);
            record.status = 'COMPLETED'; record.result = structuredClone(result); record.updatedAt = now();
          });
          return result;
        } catch (error) {
          store.transact(state => {
            const record = state.appRecognitions.find(row => row.operationId === request.operationId);
            record.status = 'FAILED'; record.code = error instanceof DomainError ? error.code : 'RECOGNITION_UNAVAILABLE'; record.updatedAt = now();
          });
          if (error instanceof DomainError) throw error;
          fail('RECOGNITION_UNAVAILABLE', cloudRules ? '云端识别未成功；输入和手工明细已保留。' : 'Jetson识别未成功；输入和手工明细已保留。', 503);
        } finally { if (usesTransport) transportBusy = false; inflight.delete(request.operationId); }
      })();
      inflight.set(request.operationId, { signature, promise });
      return structuredClone(await promise);
    },
  };
}
