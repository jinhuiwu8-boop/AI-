import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

const fail = () => { throw new DomainError('RECOGNITION_INVALID_RESULT', '识别结果不完整或绑定不符；原输入和手工明细已保留。', 502); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, allowed) => { if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) fail(); };
const string = (value, max = 20000) => typeof value === 'string' && value.length <= max;
export const cloudRulesModel = 'billing-rules-v1';
const bailianVoiceModel = 'fun-asr-flash-2026-06-15';

export function validRecognitionModel(model, inputType, expectedDevice) {
  if (!object(model) || Object.keys(model).some(key => !['device', 'text', 'asr'].includes(key)) ||
      (expectedDevice && model.device !== expectedDevice)) return false;
  if (model.device === 'CLOUD') return model.text === cloudRulesModel &&
    (inputType === 'VOICE' ? model.asr === bailianVoiceModel : model.asr === undefined);
  return model.device === 'JETSON' && string(model.text, 500) && Boolean(model.text.trim()) &&
    (inputType !== 'VOICE' || string(model.asr, 500) && Boolean(model.asr.trim())) &&
    (model.asr === undefined || string(model.asr, 500));
}
const normalized = value => value.normalize('NFKC').toLowerCase().replace(/[\s·・,，。:：;；、_-]+/gu, '')
  .replace(/([0-9](?:ml|kg|l|g|毫升|千克|升|克)?)[*x](?=[0-9])/gu, '$1×');
function matches(rows, name, aliases) {
  if (name === null || !normalized(name)) return [];
  const target = normalized(name);
  return rows.filter(row => [row.name, ...aliases(row)].some(value => typeof value === 'string' && normalized(value) === target));
}

// Both the parser's boundary check and final resolution must use the same
// formal-name / customer-alias / shared-alias precedence.
export function matchingProducts(activeProducts, name, customerId, configuredAliases) {
  const formal = matches(activeProducts, name, () => []);
  if (formal.length) return formal;
  const target = normalized(name);
  if (!target) return [];
  const scoped = scope => activeProducts.filter(product =>
    [...(product.recognitionAliases ?? []), ...(configuredAliases?.get(product.id) ?? [])]
      .some(alias => alias.customerId === scope && normalized(alias.name) === target));
  const personal = customerId === null ? [] : scoped(customerId);
  return personal.length ? personal : scoped(null);
}

function leadingCustomerLabel(customers, source) {
  if (typeof source !== 'string') return null;
  const surface = value => value.normalize('NFKC').trim().toLowerCase();
  const text = surface(source);
  let longest = '';
  for (const customer of customers) {
    for (const label of [customer.name, ...(customer.aliases ?? [])]) {
      const name = surface(label);
      if (name.length <= longest.length || !text.startsWith(name)) continue;
      const after = text.slice(name.length);
      if (!after || /^[\s:,;、。]/u.test(after)) longest = name;
    }
  }
  return longest || null;
}

function purchaseCountsIn(state, customerId, workspace, { legacyPaidOnly = false } = {}) {
  const counts = new Map();
  if (!customerId) return counts;
  for (const order of state.orders ?? []) {
    if (order.type !== 'SALE' || order.customerId !== customerId || order.testOnly !== true
      || order.testWorkspaceId !== workspace.workspaceId || order.sourceCloudInstanceId !== workspace.cloudInstanceId) continue;
    // Cloud rules rank by occurrence, never by price or amount. Retain the old
    // paid-only definition for legacy Jetson evaluation/replay compatibility.
    const purchased = new Set(order.items.filter(line => !legacyPaidOnly || Number.isSafeInteger(line.priceCents) && line.priceCents > 0).map(line => line.skuId));
    for (const id of purchased) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

export function recognitionCatalog(state) {
  return { customers: state.customers.map(({ id, name, aliases = [] }) => ({ id, name, aliases: [...aliases] })),
    products: state.products.filter(row => row.active !== false).map(({ id, name, units }) => ({ id, name, units: [...units] })) };
}

export function resolveRecognition(state, raw, request, { now = () => new Date().toISOString(), workspace = state.testWorkbench, configuredAliases, expectedDevice = 'JETSON' } = {}) {
  keys(raw, ['protocol', 'operationId', 'inputType', 'inputSha256', 'transcript', 'candidate', 'model']);
  if (raw.protocol !== 'APP_RECOGNITION_V1' || raw.operationId !== request.operationId || raw.inputType !== request.inputType || raw.inputSha256 !== request.inputSha256 || !string(raw.transcript) || !raw.transcript.trim()) fail();
  if (!validRecognitionModel(raw.model, request.inputType, expectedDevice)) fail();
  keys(raw.candidate, ['customerText', 'items', 'issues']);
  const candidate = raw.candidate;
  if ((candidate.customerText !== null && !string(candidate.customerText, 300)) || !Array.isArray(candidate.items) || candidate.items.length > 100 || !Array.isArray(candidate.issues) || candidate.issues.length > 100 || candidate.issues.some(value => !string(value, 500))) fail();
  const issues = [...candidate.issues];
  const missedHeader = candidate.customerText === null
    ? leadingCustomerLabel(state.customers, request.inputType === 'TEXT' ? request.text : raw.transcript) : null;
  const customers = matches(state.customers, candidate.customerText ?? missedHeader, customer => customer.aliases ?? []);
  const selectedMatchesText = !missedHeader || customers.length === 1 && customers[0].id === request.customerId;
  let customerId = candidate.customerText !== null && customers.length === 1 ? customers[0].id : null;
  if (candidate.customerText === null && selectedMatchesText && request.customerId) customerId = request.customerId;
  if (candidate.customerText !== null && customers.length !== 1) issues.push(customers.length ? '客户名称有多个匹配，请人工选择。' : '客户名称未匹配现有资料，请人工选择。');
  if (!selectedMatchesText) issues.push('开头有已知客户叫法，模型未提取，请核对客户后选择商品。');
  const activeProducts = state.products.filter(product => product.active !== false);
  let purchaseCounts;
  const items = candidate.items.map(row => {
    keys(row, ['productText', 'unit', 'quantity']);
    if (!string(row.productText, 300) || !row.productText.trim() || (row.unit !== null && !string(row.unit, 20)) || (row.quantity !== null && (!Number.isSafeInteger(row.quantity) || row.quantity <= 0))) fail();
    const products = matchingProducts(activeProducts, row.productText, customerId, configuredAliases);
    let product = products.length === 1 ? products[0] : null;
    const rowIssues = [];
    if (!products.length) rowIssues.push('商品未匹配现有资料，请人工选择。');
    if (products.length > 1) {
      purchaseCounts ??= purchaseCountsIn(state, customerId, workspace, { legacyPaidOnly: raw.model.device === 'JETSON' });
      const evidence = id => purchaseCounts.get(id) ?? 0;
      const ranked = products.sort((a, b) => evidence(b.id) - evidence(a.id) || a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id));
      const hints = ranked.slice(0, 5).map(({ id, name }) => evidence(id) ? `${name.slice(0, 55)}（买过 ${evidence(id)} 单）` : name.slice(0, 55));
      rowIssues.push(`商品有多个匹配，请人工选择。${evidence(ranked[0].id) ? '按该客户购买记录排序' : '匹配到'}：${hints.join('、')}${ranked.length > hints.length ? '等' : ''}。`);
    }
    const packageSize = /×([0-9]+)$/u.exec(normalized(row.productText));
    if (product && packageSize && Number.isSafeInteger(product.bottlesPerCase) && product.bottlesPerCase > 0 && Number(packageSize[1]) !== product.bottlesPerCase) {
      product = null;
      rowIssues.push('原文包装与商品档案每箱瓶数冲突，请人工核对商品和包装。');
    }
    let unit = product && row.unit !== null && product.units.includes(row.unit) ? row.unit : null;
    if (product && row.unit === '件') {
      if (product.units.includes('箱') && Number.isSafeInteger(product.bottlesPerCase) && product.bottlesPerCase > 0) unit = '箱';
      else rowIssues.push('件数尚无可信箱装档案，请人工核对单位和每箱瓶数。');
    }
    if (!unit) rowIssues.push('单位待人工核对，未进行箱瓶换算。');
    if (row.quantity === null) rowIssues.push('数量待人工填写。');
    return { skuId: product?.id ?? null, productName: row.productText, unit, quantity: row.quantity, issues: rowIssues };
  });
  if (!items.length) issues.push('未识别到商品，手工明细保留。');
  const result = { id: randomUUID(), operationId: request.operationId, inputType: request.inputType, inputSha256: request.inputSha256,
    transcript: raw.transcript, customerId, customerText: candidate.customerText,
    customerCandidates: customers.slice(0, 5).map(({ id, name }) => ({ id, name })), items, issues,
    model: structuredClone(raw.model), createdAt: now(), testOnly: true, testWorkspaceId: workspace.workspaceId, sourceCloudInstanceId: workspace.cloudInstanceId };
  result.version = createHash('sha256').update(JSON.stringify(result)).digest('hex');
  return result;
}
