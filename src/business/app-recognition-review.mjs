import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';
import { validRecognitionModel } from '../app-recognition/candidates.mjs';

const SCOPE = 'REAL_CUSTOMER_SOURCE_TEST';
const copy = value => structuredClone(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (code, message, status = 409) => { throw new DomainError(code, message, status); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, maximum = 20000) => typeof value === 'string' && value.trim().length > 0 && value.length <= maximum;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const keys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
const issues = value => Array.isArray(value) && value.length <= 100 && value.every(row => typeof row === 'string' && row.length <= 500);
const bindingInvalid = () => fail('APP_RECOGNITION_BINDING_INVALID', '识别记录不完整或绑定不符，请保留本单并重新识别。');
const sameScope = (value, trusted) => value?.testOnly === true && value.testWorkspaceId === trusted.testWorkspaceId
  && value.sourceCloudInstanceId === trusted.sourceCloudInstanceId;

export function rejectAppRecognitionField(input) {
  if (object(input) && Object.hasOwn(input, 'appRecognition')) {
    fail('APP_RECOGNITION_SOURCE_FORBIDDEN', 'APP识别关联仅用于本页新销售，不能用于调价、更正或退货。');
  }
}

function catalogValid(catalog) {
  if (!keys(catalog, ['customers', 'products']) || !Array.isArray(catalog.customers) || !Array.isArray(catalog.products)) return false;
  const customerIds = new Set(), productIds = new Set();
  for (const row of catalog.customers) {
    if (!keys(row, ['id', 'name', 'aliases']) || !text(row.id, 200) || !text(row.name, 300)
      || !Array.isArray(row.aliases) || row.aliases.some(alias => !text(alias, 300)) || customerIds.has(row.id)) return false;
    customerIds.add(row.id);
  }
  for (const row of catalog.products) {
    if (!keys(row, ['id', 'name', 'units']) || !text(row.id, 200) || !text(row.name, 300)
      || !Array.isArray(row.units) || !row.units.length || row.units.some(unit => !text(unit, 20))
      || new Set(row.units).size !== row.units.length || productIds.has(row.id)) return false;
    productIds.add(row.id);
  }
  return true;
}

function resultValid(result, binding) {
  if (!keys(result, ['id', 'operationId', 'inputType', 'inputSha256', 'version', 'transcript', 'customerId', 'customerText',
    'customerCandidates', 'items', 'issues', 'model', 'createdAt', 'testOnly', 'testWorkspaceId', 'sourceCloudInstanceId'])
    || !text(result.id, 200) || !text(result.operationId, 150) || !text(result.transcript)
    || !digest(result.version) || !digest(result.inputSha256) || !issues(result.issues)
    || typeof result.createdAt !== 'string' || !Number.isFinite(Date.parse(result.createdAt))
    || !(result.customerText === null || typeof result.customerText === 'string' && result.customerText.length <= 300)
    || !(result.customerId === null || binding.catalog.customers.some(row => row.id === result.customerId))
    || !Array.isArray(result.customerCandidates) || result.customerCandidates.length > 100
    || !result.customerCandidates.every(row => keys(row, ['id', 'name']) && text(row.name, 300)
      && binding.catalog.customers.some(customer => customer.id === row.id))
    || !validRecognitionModel(result.model, result.inputType)
    || (result.model.asr !== undefined && !text(result.model.asr, 500))
    || !Array.isArray(result.items) || !result.items.length || result.items.length > 100) return false;
  if (!result.items.every(row => {
    if (!keys(row, ['skuId', 'productName', 'unit', 'quantity', 'issues']) || !text(row.productName, 300) || !issues(row.issues)
      || !(row.quantity === null || Number.isSafeInteger(row.quantity) && row.quantity > 0)) return false;
    if (row.skuId === null) return row.unit === null;
    const product = binding.catalog.products.find(product => product.id === row.skuId);
    return product && (row.unit === null || product.units.includes(row.unit));
  })) return false;
  // W19 hashes its DTO before appending version, using the original JSON order.
  const { version, ...unsigned } = result;
  return hash(JSON.stringify(unsigned)) === version;
}

/** Read/validate only. The caller supplies the current write transaction's state
 * and metadata from its trusted workspacePolicy, never request-body flags. */
export function prepareAppRecognitionReviewIn(state, input, actor, workspaceMetadata, integratedTrial) {
  if (!Object.hasOwn(input, 'appRecognition')) return null;
  const reference = input.appRecognition;
  if (!keys(reference, ['id', 'version']) || !text(reference.id, 200) || !text(reference.version, 200)) {
    fail('APP_RECOGNITION_REFERENCE_INVALID', '识别关联须仅包含完整的候选编号和版本。', 400);
  }
  if (Object.hasOwn(input, 'sourceJobId') || Object.hasOwn(input, 'candidateVersion')) {
    fail('APP_RECOGNITION_SOURCE_FORBIDDEN', 'APP识别不能同时关联历史转发任务。');
  }
  const scope = state.uiScope === 'FIRST_DEVICE_TEST' ? integratedTrial
    : state.uiScope === SCOPE && state.testWorkbench?.scope === SCOPE ? state.testWorkbench : null;
  if (!workspaceMetadata || workspaceMetadata.testOnly !== true || !text(workspaceMetadata.testWorkspaceId, 100)
    || !text(workspaceMetadata.sourceCloudInstanceId, 100) || scope?.workspaceId !== workspaceMetadata.testWorkspaceId
    || scope.cloudInstanceId !== workspaceMetadata.sourceCloudInstanceId) {
    fail('APP_RECOGNITION_SCOPE_MISMATCH', '此识别关联不属于已启用的测试工作区。');
  }
  if (actor?.role !== 'boss' || actor.active !== true || !text(actor.id, 200)) {
    fail('APP_RECOGNITION_ACTOR_MISMATCH', '识别关联缺少当前明确的老板身份。', 403);
  }
  const records = (state.appRecognitions ?? []).filter(row => row.result?.id === reference.id);
  if (records.length !== 1 || records[0].status !== 'COMPLETED' || records[0].result.version !== reference.version
    || records[0].reviewOrderId != null) {
    fail('APP_RECOGNITION_REVIEW_CONFLICT', '识别候选已失效、版本变化或已被其他销售使用，请重新识别。');
  }
  const record = records[0], result = record.result, binding = record.reviewBinding;
  if (binding == null) fail('APP_RECOGNITION_BINDING_REQUIRED', '旧识别回执缺少可信确认绑定，请保留本单并重新识别。');
  if (!keys(binding, ['schemaVersion', 'actorId', 'testWorkspaceId', 'sourceCloudInstanceId', 'inputType', 'inputSha256', 'catalog', 'catalogSha256', 'text'])
    || binding.schemaVersion !== 1 || !text(binding.actorId, 200)) bindingInvalid();
  if (binding.actorId !== actor.id) fail('APP_RECOGNITION_ACTOR_MISMATCH', '识别候选不属于当前老板身份。', 403);
  if (binding.testWorkspaceId !== workspaceMetadata.testWorkspaceId || binding.sourceCloudInstanceId !== workspaceMetadata.sourceCloudInstanceId
    || !sameScope(result, workspaceMetadata)) fail('APP_RECOGNITION_SCOPE_MISMATCH', '识别候选的工作区或来源实例不符。');
  if (!['TEXT', 'VOICE'].includes(binding.inputType) || !digest(binding.inputSha256)
    || !catalogValid(binding.catalog) || !digest(binding.catalogSha256) || hash(JSON.stringify(binding.catalog)) !== binding.catalogSha256
    || result.inputType !== binding.inputType || record.inputType !== binding.inputType
    || result.inputSha256 !== binding.inputSha256 || record.inputSha256 !== binding.inputSha256
    || result.operationId !== record.operationId) bindingInvalid();
  if (binding.inputType === 'TEXT') {
    if (!text(binding.text) || hash(Buffer.from(binding.text, 'utf8')) !== binding.inputSha256) bindingInvalid();
  } else if (Object.hasOwn(binding, 'text')) bindingInvalid();
  if (!resultValid(result, binding)) bindingInvalid();
  return record;
}

const itemStructure = rows => rows.map(row => ({ skuId: row.skuId, unit: row.unit, quantity: row.quantity }));
const itemKey = rows => JSON.stringify(itemStructure(rows).map(row => JSON.stringify(row)).sort());
const changesFor = (result, confirmed) => ({ customer: !(result.customerText === null && result.customerId !== null) && result.customerId !== confirmed.customerId,
  items: itemKey(result.items) !== itemKey(confirmed.items) });

/** Validate only fields that would become correction targets, after normal line
 * validation but before PNG persistence. Unrelated catalog changes are harmless. */
export function validateAppRecognitionTargetsIn(record, confirmed) {
  if (!record) return;
  const changes = changesFor(record.result, confirmed), catalog = record.reviewBinding.catalog;
  if (changes.customer && !catalog.customers.some(row => row.id === confirmed.customerId)
    || changes.items && confirmed.items.some(row => !catalog.products.some(product => product.id === row.skuId && product.units.includes(row.unit)))) {
    fail('APP_RECOGNITION_CATALOG_CONFLICT', '本单纠错目标超出识别时的客户或商品单位目录，请保留填写并重新识别。');
  }
}

/** No nested transaction or I/O: order, sample and consumption commit together. */
export function consumeAppRecognitionReviewIn(state, record, order, { now = () => new Date().toISOString() } = {}) {
  if (!record) return;
  const result = record.result, binding = record.reviewBinding;
  if (order.type !== 'SALE' || order.revision !== 1 || !sameScope(order, { testWorkspaceId: binding.testWorkspaceId, sourceCloudInstanceId: binding.sourceCloudInstanceId })) {
    fail('APP_RECOGNITION_SCOPE_MISMATCH', '销售与识别候选的测试归属不符。');
  }
  const confirmed = { customerId: order.customerId, items: itemStructure(order.items) };
  const changes = changesFor(result, confirmed);
  let sampleId = null;
  if (changes.customer || changes.items) {
    const inputText = binding.inputType === 'TEXT' ? binding.text : result.transcript;
    sampleId = randomUUID();
    const sample = { id: sampleId, source: 'APP_RECOGNITION', task: 'ORDER_EXTRACTION',
      recognitionId: result.id, recognitionVersion: result.version, orderId: order.id, orderRevision: order.revision,
      originalCandidate: { customerId: result.customerId, customerText: result.customerText,
        items: result.items.map(row => ({ skuId: row.skuId, productName: row.productName, unit: row.unit, quantity: row.quantity })) },
      confirmed, changes, targetFields: { customer: changes.customer, items: changes.items },
      input: { inputType: binding.inputType, inputSha256: binding.inputSha256, text: inputText,
        textSha256: hash(Buffer.from(inputText, 'utf8')), textSource: binding.inputType === 'TEXT' ? 'REQUEST_TEXT' : 'ASR_TRANSCRIPT' },
      catalog: copy(binding.catalog), catalogSha256: binding.catalogSha256, model: copy(result.model), actorId: binding.actorId,
      status: 'RECORDED', createdAt: now(), testOnly: true, testWorkspaceId: binding.testWorkspaceId,
      sourceCloudInstanceId: binding.sourceCloudInstanceId, trainingEligible: false, trainingExclusionReason: 'TEST_WORKSPACE' };
    state.correctionSamples ??= [];
    state.correctionSamples.push(sample);
  }
  record.reviewOrderId = order.id; record.reviewOrderRevision = order.revision;
  record.reviewSampleId = sampleId; record.reviewedAt = now();
}
