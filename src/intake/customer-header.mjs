// Conservative lexical admission only: never resolves a SKU, quantity or price.
// Time/deadline and source authorization belong to the caller's transaction.
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeText = value => typeof value === 'string' && value.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const label = value => safeText(value) && value.trim().length > 0 && value.length <= 2000 && !/[\r\n\u0085\u2028\u2029]/u.test(value);
const units = '(?:箱|瓶|件|听|罐|桶|包|盒|提|打|支|个|袋)';
const quantity = '(?:[0-9〇零一二两三四五六七八九十百千万]+(?:[.点][0-9〇零一二两三四五六七八九]+)?)';
const orderVerb = '(?:(?:请|帮我|给我)?(?:再来|再加|要|来|加|送|发|补|拿))';
const productPrefix = new RegExp(`^(?:${orderVerb}\\s*)?(?:${quantity}\\s*${units}\\s*(?:的\\s*)?)?$`, 'u');
const productSuffix = new RegExp(`^(?:(?:各|${orderVerb})\\s*)?${quantity}\\s*${units}$`, 'u');
const separator = /[，,、；;。\r\n\u0085\u2028\u2029]/u;
const unassigned = (reason, candidates = []) => ({ kind: 'unassigned', ...(candidates.length ? { customerCandidates: [...candidates] } : {}), reason });
const ids = rows => [...new Set(rows.map(row => row.id))].sort();
const names = row => [...new Set([row.name, ...(row.aliases ?? [])])];

function validMasters(rows, customer) {
  if (!Array.isArray(rows)) return false;
  const seen = new Set();
  for (const row of rows) {
    if (!plain(row) || !label(row.name) || (row.aliases !== undefined && (!Array.isArray(row.aliases) || row.aliases.some(value => !label(value))))) return false;
    if (customer) {
      if (!safeText(row.id) || !row.id.trim() || seen.has(row.id)) return false;
      seen.add(row.id);
    }
  }
  return true;
}
function occurrences(value, terms) {
  const found = [];
  for (const term of terms) {
    let at = value.indexOf(term);
    while (at !== -1) {
      found.push({ start: at, end: at + term.length });
      at = value.indexOf(term, at + 1);
    }
  }
  return found;
}
function productLine(value, terms) {
  for (const term of terms) {
    let at = value.indexOf(term);
    while (at !== -1) {
      const before = value.slice(0, at).trim();
      const after = value.slice(at + term.length).trim().replace(/^[：:]\s*/u, '');
      if (productPrefix.test(before) && (!after || productSuffix.test(after))) return true;
      at = value.indexOf(term, at + 1);
    }
  }
  return false;
}
function segments(text, productSpans) {
  const result = [];
  let start = 0;
  for (let at = 0; at < text.length; at += 1) {
    // A literal punctuation mark inside a saved product name is part of that
    // name. Otherwise list separators start an independent attribution clause.
    if (!separator.test(text[at]) || productSpans.some(span => span.start < at && span.end > at)) continue;
    result.push(text.slice(start, at).trim()); start = at + 1;
  }
  result.push(text.slice(start).trim());
  return result.filter(Boolean);
}

export function classifyCustomerHeaderIn(state, input = {}) {
  if (!plain(input) || !safeText(input.text)) return unassigned('INVALID_TEXT');
  if (input.text.length > 2000) return unassigned('TEXT_TOO_LONG');
  const text = input.text.trim();
  if (!text) return unassigned('EMPTY_TEXT');
  if (!plain(state) || !validMasters(state.customers, true) || !validMasters(state.products, false)) return unassigned('INVALID_STATE');
  const productNames = [...new Set(state.products.flatMap(names))].sort((left, right) => right.length - left.length || left.localeCompare(right));
  const exact = state.customers.filter(row => names(row).includes(text));
  const exactIds = ids(exact);
  if (exactIds.length > 1) return unassigned('CUSTOMER_AMBIGUOUS', exactIds);
  if (exactIds.length === 1) {
    if (productNames.includes(text)) return unassigned('CUSTOMER_PRODUCT_COLLISION', exactIds);
    return { kind: 'customer', customerHint: text, customerCandidates: exactIds, reason: exact[0].name === text ? 'CUSTOMER_EXACT_NAME' : 'CUSTOMER_EXACT_ALIAS' };
  }

  // A customer name inside a longer known product name is not a second header.
  // Equal spans remain a customer/product collision, rather than choosing one.
  const productSpans = occurrences(text, productNames);
  const customerMentions = [];
  let collision = false;
  for (const row of state.customers) {
    const standalone = occurrences(text, names(row)).filter(span => !productSpans.some(product => product.start <= span.start && product.end >= span.end && (product.start < span.start || product.end > span.end)));
    if (!standalone.length) continue;
    customerMentions.push(row);
    if (standalone.some(span => productSpans.some(product => product.start === span.start && product.end === span.end))) collision = true;
  }
  if (customerMentions.length) return unassigned(collision ? 'CUSTOMER_PRODUCT_COLLISION' : productSpans.length ? 'COMPOSITE_CUSTOMER_PRODUCT' : 'CUSTOMER_HEADER_NOT_ISOLATED', ids(customerMentions));

  const lines = segments(text, productSpans);
  if (!lines.every(value => productLine(value, productNames))) return unassigned(productSpans.length ? 'UNRECOGNIZED_PRODUCT_LINE' : 'UNKNOWN_TEXT');
  const batch = input.openBatch;
  if (!plain(batch) || batch.status !== 'OPEN' || !safeText(batch.customerHint) || !batch.customerHint.trim()) return unassigned('PRODUCT_WITHOUT_CUSTOMER');
  const header = batch.customerHint.trim();
  const headerMatches = state.customers.filter(row => names(row).includes(header));
  if (ids(headerMatches).length !== 1 || productNames.includes(header)) return unassigned('OPEN_CUSTOMER_UNRESOLVED', ids(headerMatches));
  return { kind: 'product', reason: 'PRODUCT_IN_OPEN_BATCH' };
}
