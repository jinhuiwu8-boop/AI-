import { matchingProducts } from './candidates.mjs';

const maximumLabelLength = 300;
const maximumItems = 100;
const normalizeLabel = value => value.normalize('NFKC').toLowerCase().replace(/[\s·・,，。:：;；、_-]+/gu, '')
  .replace(/([0-9](?:ml|kg|l|g|毫升|千克|升|克)?)[*x](?=[0-9])/gu, '$1×');
const spokenDigits = new Map(Array.from('一二三四五六七八九', (char, index) => [char, index + 1]));
spokenDigits.set('两', 2);
const placeValues = new Map([['十', 10], ['百', 100], ['千', 1000]]);
const startsWithNumber = /^([0-9]+|[零〇一二两三四五六七八九十百千万]+)/u;
const itemPrefix = /^(?:商品|产品)[ \t]*:[ \t]*/u;
const itemConnector = /^(?:再要|再来|和|及)[ \t]*/u;
const rowSeparator = /[\r\n,;、。]+/u;
const unlabeledShop = /^([\p{Script=Han}]{1,35}(?:店|超市|商行|餐馆|酒楼|食堂|老板))[ \t]*(?:,|\r?\n)[ \t]*/u;

function boundedSurface(value) {
  return value.length <= maximumLabelLength ? value : value.slice(0, maximumLabelLength - 1) + '…';
}

function labelAt(source, dictionary, prefixes) {
  let key = '', end = 0, match = null;
  for (const character of source) {
    // A field or row separator cannot be part of the same spoken label.
    if (/[:\r\n,;、。]/u.test(character)) break;
    const letter = normalizeLabel(character);
    end += character.length;
    if (!letter) continue;
    // Package separators need their surrounding label, not a single character.
    key = normalizeLabel(key + letter);
    if (key.length > maximumLabelLength) break;
    if (dictionary.has(key)) {
      match = { key, end };
      prefixes?.push(match);
    }
  }
  return match;
}

function customerHeader(source, customers, selectedCustomerId) {
  const dictionary = new Map();
  for (const customer of customers) {
    for (const name of [customer.name, ...(customer.aliases ?? [])]) {
      const key = normalizeLabel(name);
      if (!key) continue;
      if (!dictionary.has(key)) dictionary.set(key, new Set());
      dictionary.get(key).add(customer.id);
    }
  }
  const explicit = /^客户(?:名称)?[ \t]*:[ \t]*/u.exec(source);
  const afterPrefix = source.slice(explicit?.[0].length ?? 0);
  const prefixes = [];
  const match = labelAt(afterPrefix, dictionary, prefixes);
  const tail = match ? afterPrefix.slice(match.end) : '';
  const boundary = /^(?:[\s:，,;、。]|要|拿|订|买)/u;
  if (match && (!tail || boundary.test(tail))) {
    const ids = dictionary.get(match.key);
    const customerId = ids.size === 1 ? ids.values().next().value : null;
    return {
      text: boundedSurface(afterPrefix.slice(0, match.end).trim()),
      rest: tail.replace(/^[\s:，,;、。]*(?:要|拿|订|买)?[ \t]*/u, ''),
      customerId,
      conflict: customerId !== null && selectedCustomerId != null && customerId !== selectedCustomerId,
    };
  }
  if (explicit) {
    const boundaryIndex = afterPrefix.search(/[:\r\n,;、。]|[ \t]+(?:商品|产品)[ \t]*:/u);
    const end = boundaryIndex < 0 ? afterPrefix.length : boundaryIndex;
    return {
      text: boundedSurface(afterPrefix.slice(0, end).trim()) || null,
      rest: afterPrefix.slice(end).replace(/^[\s:，,;、。]+/u, ''),
      customerId: null,
      conflict: false,
    };
  }
  return {
    text: null,
    rest: source,
    customerId: customers.some(customer => customer.id === selectedCustomerId) ? selectedCustomerId : null,
    prefixes: prefixes.map(({ key, end }) => ({ end, ids: dictionary.get(key), key })),
    conflict: false,
  };
}

function spokenSection(word) {
  let value = 0, previousPlace = 10000, digit = null, zeroGap = false;
  for (const character of word) {
    if (character === '零' || character === '〇') {
      if (value === 0 || digit !== null || zeroGap) return null;
      zeroGap = true;
    } else if (spokenDigits.has(character)) {
      if (digit !== null) return null;
      digit = spokenDigits.get(character);
    } else {
      const place = placeValues.get(character);
      if (place >= previousPlace || (digit === null && !(place === 10 && value === 0))) return null;
      if (value > 0 && (previousPlace / place > 10) !== zeroGap) return null;
      value += (digit ?? 1) * place;
      previousPlace = place;
      digit = null;
      zeroGap = false;
    }
  }
  if ((zeroGap && digit === null) || (digit !== null && value > 0 && previousPlace > 10 && !zeroGap)) return null;
  return value + (digit ?? 0) || null;
}

function quantityOf(word) {
  if (/^[0-9]+$/u.test(word)) {
    const value = Number(word);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  const sections = word.split('万');
  if (sections.length === 1) return spokenSection(word);
  if (sections.length !== 2) return null;
  const high = spokenSection(sections[0]);
  if (high === null) return null;
  if (!sections[1]) return high * 10000;
  const hasGap = /^[零〇]/u.test(sections[1]);
  const low = spokenSection(hasGap ? sections[1].slice(1) : sections[1]);
  if (low === null || (low < 1000) !== hasGap) return null;
  return high * 10000 + low;
}

function productDictionary(products, configuredAliases, customerId) {
  const names = new Set();
  const units = new Map();
  for (const product of products) {
    if (product.active === false) continue;
    for (const alias of [...(product.recognitionAliases ?? []), ...(configuredAliases?.get(product.id) ?? [])]) {
      if (alias.customerId === null || alias.customerId === customerId) names.add(normalizeLabel(alias.name));
    }
    names.add(normalizeLabel(product.name));
    for (const unit of product.units) units.set(unit.normalize('NFKC'), unit);
    // Keep 件 in the candidate. Only the resolver of the actual SKU may map it
    // to 箱, using that product's confirmed packaging rather than label digits.
    if (product.units.includes('箱')) units.set('件', '件');
  }
  return { names, units: [...units.entries()].sort(([a], [b]) => b.length - a.length) };
}

function takeItem(text, { names, units }) {
  const match = labelAt(text, names);
  if (!match) return null;
  const productText = boundedSurface(text.slice(0, match.end));
  const suffix = text.slice(match.end);
  if (!suffix.trim()) return { line: { productText, quantity: null, unit: null }, rest: '' };
  const quantityLabel = /^[ \t]*数量[ \t]*[:=]?[ \t]*/u.exec(suffix);
  const amountText = quantityLabel ? suffix.slice(quantityLabel[0].length) : suffix.trimStart();
  const amount = startsWithNumber.exec(amountText);
  // A digit attached to a numeric SKU suffix can be part of an unregistered specification.
  if (!amount || (/[0-9]$/u.test(productText) && /^[0-9]/u.test(suffix))) return null;
  const quantity = quantityOf(amount[0]);
  if (quantity === null) return null;
  const unitText = amountText.slice(amount[0].length).trimStart();
  if (!unitText) return quantityLabel ? { line: { productText, quantity, unit: null }, rest: '' } : null;
  const unit = units.find(([label]) => unitText.startsWith(label));
  if (!unit) return null;
  let rest = unitText.slice(unit[0].length).trimStart().replace(itemPrefix, '');
  if (/^[.!?]+$/u.test(rest)) rest = '';
  if (rest && !labelAt(rest, names)) {
    rest = rest.replace(itemConnector, '').replace(itemPrefix, '');
    if (!labelAt(rest, names)) return null;
  }
  return { line: { productText, quantity, unit: unit[1] }, rest };
}

function completeItem(text, dictionary, products, customerId, configuredAliases) {
  const item = takeItem(text, dictionary);
  if (!item?.line.unit || item.rest) return false;
  const { productText, unit } = item.line;
  const matches = matchingProducts(products, productText, customerId, configuredAliases);
  return matches.some(product => unit === '件'
    ? product.units.includes('箱') && Number.isSafeInteger(product.bottlesPerCase) && product.bottlesPerCase > 0
    : product.units.includes(unit));
}

// ASR may omit the pause after a shop name. Infer a boundary only if there
// is a unique complete reading, without changing the stored transcript.
function compactCustomer(source, header, dictionary, products, configuredAliases) {
  const first = source.split(rowSeparator, 1)[0].trim();
  if (takeItem(first, dictionary)) return null; // an existing whole SKU wins
  const active = products.filter(product => product.active !== false);
  let found = null;
  for (const { end, ids, key } of header.prefixes) {
    if (key.length < 2 || end > maximumLabelLength || end >= first.length) continue;
    const customerId = ids.size === 1 ? ids.values().next().value : null;
    const scoped = header.customerId === customerId ? dictionary : productDictionary(active, configuredAliases, customerId);
    if (scoped !== dictionary && takeItem(first, scoped)) return null;
    const tail = first.slice(end);
    // A shared customer label must not silently inherit a selected customer's
    // nickname. In that case emit the shared heading but use public products only.
    if (!completeItem(tail, scoped, active, customerId, configuredAliases)
        && !(ids.size > 1 && ids.has(header.customerId)
          && completeItem(tail, dictionary, active, header.customerId, configuredAliases))) continue;
    if (found) return null; // two possible customer/product boundaries
    found = { text: source.slice(0, end), rest: source.slice(end), customerId, dictionary: scoped,
      conflict: customerId !== null && header.customerId !== null && customerId !== header.customerId };
  }
  return found;
}

export function parseRecognitionText(transcript, state, { configuredAliases, selectedCustomerId } = {}) {
  const source = transcript.normalize('NFKC').trim();
  let header = customerHeader(source, state.customers, selectedCustomerId);
  let dictionary = productDictionary(state.products, configuredAliases, header.customerId);
  if (header.prefixes?.length) {
    const compact = compactCustomer(source, header, dictionary, state.products, configuredAliases);
    if (compact) {
      dictionary = compact.dictionary;
      header = compact;
    }
  }
  const shop = header.text === null && header.rest === source ? unlabeledShop.exec(source) : null;
  if (shop && !dictionary.names.has(normalizeLabel(shop[1]))) {
    const rest = source.slice(shop[0].length).trimStart();
    const firstProduct = rest.split(rowSeparator, 1)[0].trim().replace(itemPrefix, '');
    const unscoped = header.customerId === null ? dictionary : productDictionary(state.products, configuredAliases, null);
    const evidence = takeItem(firstProduct, unscoped);
    // Treat a shop-like first line as an unknown customer only when a complete order line follows.
    if (evidence?.line.unit) {
      header = { text: shop[1], rest, customerId: null, conflict: false };
      dictionary = unscoped;
    }
  }
  const pieces = header.rest.split(rowSeparator).map(part => part.trim().replace(itemPrefix, '')).filter(Boolean);
  const items = [], issues = [];
  let manual = false, limitReached = false;
  for (let index = 0; index < pieces.length; index += 1) {
    let rest = pieces[index];
    if (/^数量(?:[ \t:=]|[0-9零〇一二两三四五六七八九十百千万])/u.test(pieces[index + 1] ?? '')) {
      rest += ` ${pieces[++index]}`;
    }
    while (rest) {
      if (items.length === maximumItems) { limitReached = true; break; }
      const parsed = takeItem(rest, dictionary);
      const line = parsed?.line ?? { productText: boundedSurface(rest), quantity: null, unit: null };
      items.push(line);
      manual ||= line.quantity === null || line.unit === null;
      rest = parsed?.rest ?? '';
    }
    if (limitReached) break;
  }
  if (header.conflict) issues.push('开头客户与页面已选客户不同，请核对后再采用。');
  if (manual) issues.push('部分商品、数量或单位待人工核对，原文已保留。');
  if (limitReached) issues.push('识别候选最多保留100行，其余请根据原文人工补录。');
  return { customerText: header.text, items, issues };
}
