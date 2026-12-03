import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

const fail = () => { throw new DomainError('RECOGNITION_INVALID_RESULT', '识别结果不完整或绑定不符；原输入和手工明细已保留。', 502); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, allowed) => { if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) fail(); };
const string = (value, max = 20000) => typeof value === 'string' && value.length <= max;
const normalized = value => value.normalize('NFKC').toLowerCase().replace(/[\s·・,，。:：;；、_-]+/gu, '');
function matches(rows, name, aliases = false) {
  if (name === null || !normalized(name)) return [];
  const target = normalized(name);
  return rows.filter(row => [row.name, ...(aliases ? row.aliases ?? [] : [])].some(value => normalized(value) === target));
}

export function recognitionCatalog(state) {
  return { customers: state.customers.map(({ id, name, aliases = [] }) => ({ id, name, aliases: [...aliases] })),
    products: state.products.filter(row => row.active !== false).map(({ id, name, units }) => ({ id, name, units: [...units] })) };
}

export function resolveRecognition(state, raw, request, { now = () => new Date().toISOString() } = {}) {
  keys(raw, ['protocol', 'operationId', 'inputType', 'inputSha256', 'transcript', 'candidate', 'model']);
  if (raw.protocol !== 'APP_RECOGNITION_V1' || raw.operationId !== request.operationId || raw.inputType !== request.inputType || raw.inputSha256 !== request.inputSha256 || !string(raw.transcript) || !raw.transcript.trim()) fail();
  keys(raw.model, ['device', 'text', 'asr']);
  if (raw.model.device !== 'JETSON' || !string(raw.model.text, 500) || !raw.model.text.trim() || (request.inputType === 'VOICE' && (!string(raw.model.asr, 500) || !raw.model.asr.trim())) || (raw.model.asr !== undefined && !string(raw.model.asr, 500))) fail();
  keys(raw.candidate, ['customerText', 'items', 'issues']);
  const candidate = raw.candidate;
  if ((candidate.customerText !== null && !string(candidate.customerText, 300)) || !Array.isArray(candidate.items) || candidate.items.length > 100 || !Array.isArray(candidate.issues) || candidate.issues.length > 100 || candidate.issues.some(value => !string(value, 500))) fail();
  const issues = [...candidate.issues];
  const customers = matches(state.customers, candidate.customerText, true);
  let customerId = customers.length === 1 ? customers[0].id : null;
  if (candidate.customerText === null && request.customerId) customerId = request.customerId;
  if (candidate.customerText !== null && customers.length !== 1) issues.push(customers.length ? '客户名称有多个匹配，请人工选择。' : '客户名称未匹配现有资料，请人工选择。');
  const items = candidate.items.map(row => {
    keys(row, ['productText', 'unit', 'quantity']);
    if (!string(row.productText, 300) || !row.productText.trim() || (row.unit !== null && !string(row.unit, 20)) || (row.quantity !== null && (!Number.isSafeInteger(row.quantity) || row.quantity <= 0))) fail();
    const products = matches(state.products.filter(product => product.active !== false), row.productText);
    const product = products.length === 1 ? products[0] : null;
    const rowIssues = [];
    if (!product) rowIssues.push(products.length ? '商品名称有多个匹配，请人工选择。' : '商品未匹配现有资料，请人工选择。');
    const unit = product && row.unit !== null && product.units.includes(row.unit) ? row.unit : null;
    if (!unit) rowIssues.push('单位待人工核对，未进行箱瓶换算。');
    if (row.quantity === null) rowIssues.push('数量待人工填写。');
    return { skuId: product?.id ?? null, productName: row.productText, unit, quantity: row.quantity, issues: rowIssues };
  });
  if (!items.length) issues.push('未识别到商品，手工明细保留。');
  const view = state.testWorkbench;
  const result = { id: randomUUID(), operationId: request.operationId, inputType: request.inputType, inputSha256: request.inputSha256,
    transcript: raw.transcript, customerId, customerText: candidate.customerText,
    customerCandidates: customers.slice(0, 5).map(({ id, name }) => ({ id, name })), items, issues,
    model: structuredClone(raw.model), createdAt: now(), testOnly: true, testWorkspaceId: view.workspaceId, sourceCloudInstanceId: view.cloudInstanceId };
  result.version = createHash('sha256').update(JSON.stringify(result)).digest('hex');
  return result;
}
