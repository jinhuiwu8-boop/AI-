// Customer-data-only view. It never copies source customers into the local
// sales master, edits source prices, or falls back to a local save endpoint.
export function createCloudCustomersPanel(ui, { storage = globalThis.sessionStorage } = {}) {
  const { h, button, notice, badge } = ui;
  const savePath = '/api/customer-data/customers';
  const receiptKey = 'yunjoo.customer-cloud-confirmation';
  const nonempty = value => typeof value === 'string' && value.trim().length > 0;
  const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string');
  let instanceId = null, status = null, statusError = '', statusLoading = false, statusGeneration = 0;
  let searchDraft = '', appliedSearch = '', list = null, listLoading = false, listError = '', listGeneration = 0;
  let selectedId = null, customer = null, detailLoading = false, detailError = '', detailGeneration = 0;
  let prices = null, pricesLoading = false, pricesError = '', priceGeneration = 0;
  let editor = null, editorError = '', confirmation = null, confirming = false, confirmationError = '', verifiedReceipt = null;
  let initialRequested = false;
  try {
    const value = JSON.parse(storage?.getItem(receiptKey) || 'null');
    if (value && nonempty(value.id) && Number.isSafeInteger(value.version) && value.version > 0 && nonempty(value.operationId)) confirmation = value;
  } catch { /* A damaged UI receipt cannot cause a save or choose another store. */ }
  const enabled = () => ui.state().data?.customerCloud?.enabled === true;
  const current = () => enabled() && (ui.isTestWorkbench?.() ? ui.state().route === 'masters' : ['home', 'prices', 'masters'].includes(ui.state().route));
  const redraw = () => { if (current()) ui.rerender(); };
  const isMutation = attempt => attempt?.path === savePath || (enabled() && attempt?.path === '/api/customers');
  const locked = () => Boolean(ui.state().busy || ui.state().pending || confirmation || confirming);
  const mutationAttrs = (blocked = false) => ({ 'data-mutation': '', 'data-mutation-blocked': Boolean(blocked || confirmation || confirming), disabled: locked() || blocked });
  const missingLabel = value => ({ address: '地址', bottlesPerCase: '每箱瓶数', effectiveAt: '生效时间', unitMapping: '单位映射' })[value] ?? value;
  const missingText = row => row.missingFields.length ? `未提供：${row.missingFields.map(missingLabel).join('、')}` : '客户姓名与地址已补齐；开单资料仍未启用。';
  const normalizeAliases = values => [...new Set(values.map(value => value.trim()).filter(Boolean))];
  function validCustomer(value) {
    return value && nonempty(value.id) && nonempty(value.name) && ['address', 'contact', 'phone'].every(key => typeof value[key] === 'string') &&
      strings(value.aliases) && Number.isSafeInteger(value.version) && value.version > 0 &&
      ['IMPORTED', 'MANUAL'].includes(value.origin) && typeof value.profileReady === 'boolean' &&
      strings(value.missingFields) && value.canCreateSale === false;
  }
  function validSavedCustomer(attempt, value) {
    if (!validCustomer(value)) return false;
    const input = attempt?.payload;
    if (!input || !nonempty(input.operationId) || !['name', 'address'].every(key => nonempty(input[key]))) return false;
    if (input.id && (value.id !== input.id || value.version !== Number(input.expectedVersion) + 1)) return false;
    if (!input.id && (value.version !== 1 || value.origin !== 'MANUAL')) return false;
    return ['name', 'address', 'contact', 'phone'].every(key => value[key] === String(input[key] ?? '').trim()) &&
      JSON.stringify(value.aliases) === JSON.stringify(normalizeAliases(input.aliases ?? [])) && value.profileReady && !value.missingFields.length;
  }
  function acceptInstance(value) {
    if (!nonempty(value) || (instanceId && instanceId !== value)) throw new Error('云客户库身份不一致，请重新核对连接。');
    instanceId = value;
  }
  function validPage(value, rowValidator) {
    return value && nonempty(value.instanceId) && Array.isArray(value.items) && value.items.every(rowValidator) &&
      Number.isSafeInteger(value.total) && value.total >= 0 && Number.isSafeInteger(value.offset) && value.offset >= 0 &&
      Number.isSafeInteger(value.limit) && value.limit > 0 && value.items.length <= value.limit &&
      value.items.length <= Math.max(0, value.total - value.offset) &&
      (value.nextOffset === null ? value.offset + value.items.length >= value.total :
        value.items.length > 0 && Number.isSafeInteger(value.nextOffset) && value.nextOffset === value.offset + value.items.length && value.nextOffset < value.total);
  }
  function validPrice(value) {
    return value && nonempty(value.sku) && typeof value.productCode === 'string' && nonempty(value.productName) && nonempty(value.unit) &&
      Number.isSafeInteger(value.priceCents) && value.priceCents >= 0 && value.bottlesPerCase === null && value.effectiveAt === null &&
      value.canCreateSale === false && strings(value.missingFields) && value.missingFields.includes('bottlesPerCase') && value.missingFields.includes('effectiveAt');
  }
  async function loadStatus() {
    const sequence = ++statusGeneration; statusLoading = true; statusError = ''; redraw();
    try {
      const result = await ui.request('/api/customer-data/status');
      if (sequence !== statusGeneration) return;
      if (!result || !Number.isSafeInteger(result.schemaVersion) || result.schemaVersion < 1 || !result.counts || typeof result.counts !== 'object' || Array.isArray(result.counts) ||
        !Object.values(result.counts).every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('云客户状态回执不完整。');
      acceptInstance(result.instanceId); status = result;
    } catch { if (sequence === statusGeneration) statusError = '云客户库状态暂不可读取；不会改存本机。'; }
    finally { if (sequence === statusGeneration) { statusLoading = false; redraw(); } }
  }
  async function loadList(offset = 0) {
    const sequence = ++listGeneration, query = appliedSearch;
    listLoading = true; listError = ''; redraw();
    try {
      const result = await ui.request(`${savePath}?${new URLSearchParams({ q: query, offset: String(offset), limit: '30' })}`);
      if (sequence !== listGeneration) return;
      if (!validPage(result, validCustomer) || result.offset !== offset || result.limit !== 30) throw new Error('云客户列表回执不完整。');
      acceptInstance(result.instanceId); list = result;
    } catch { if (sequence === listGeneration) listError = '本次未取得完整云客户列表。下方如有资料为上次结果，请重新读取。'; }
    finally { if (sequence === listGeneration) { listLoading = false; redraw(); } }
  }
  async function loadDetail(id) {
    const sequence = ++detailGeneration; detailLoading = true; detailError = ''; redraw();
    try {
      const result = await ui.request(`${savePath}/${encodeURIComponent(id)}`);
      if (sequence !== detailGeneration || selectedId !== id) return;
      if (!validCustomer(result) || result.id !== id) throw new Error('云客户详情回执不完整。');
      customer = result;
    } catch { if (sequence === detailGeneration && selectedId === id) detailError = '本次未取得完整云客户详情，请重新读取。'; }
    finally { if (sequence === detailGeneration && selectedId === id) { detailLoading = false; redraw(); } }
  }
  async function loadPrices(offset = 0) {
    if (!selectedId) return;
    const id = selectedId, sequence = ++priceGeneration; pricesLoading = true; pricesError = ''; redraw();
    try {
      const result = await ui.request(`${savePath}/${encodeURIComponent(id)}/prices?${new URLSearchParams({ offset: String(offset), limit: '50' })}`);
      if (sequence !== priceGeneration || selectedId !== id) return;
      if (!validPage(result, validPrice) || result.offset !== offset || result.limit !== 50) throw new Error('来源价格回执不完整。');
      acceptInstance(result.instanceId); prices = result;
    } catch { if (sequence === priceGeneration && selectedId === id) pricesError = '本次未取得完整来源价格。下方如有价格为上次结果，请重新读取。'; }
    finally { if (sequence === priceGeneration && selectedId === id) { pricesLoading = false; redraw(); } }
  }
  async function select(id) {
    if (locked() || editor) { ui.showMessage('请先保存、确认或取消当前客户填写，再切换客户。', true); return; }
    selectedId = id; customer = null; prices = null; editor = null; editorError = ''; verifiedReceipt = null;
    await Promise.all([loadDetail(id), loadPrices()]);
  }
  const draftFor = row => ({ id: row?.id ?? null, expectedVersion: row?.version ?? null, name: row?.name ?? '', address: row?.address ?? '', contact: row?.contact ?? '', phone: row?.phone ?? '', aliasesText: (row?.aliases ?? []).join('\n') });
  function syncPendingDraft() {
    const attempt = ui.state().pending;
    if (!isMutation(attempt) || editor?.pendingOperationId === attempt.payload?.operationId) return;
    const input = attempt.payload;
    if (!input) return;
    editor = { ...draftFor({ ...input, version: input.expectedVersion }), pendingOperationId: input.operationId };
  }
  async function openEditor(id = null) {
    if (locked() || editor) { ui.showMessage('请先保存、确认或取消当前客户填写，再新增或修改。', true); return; }
    editorError = ''; verifiedReceipt = null;
    if (!id) { editor = draftFor(null); redraw(); return; }
    if (customer?.id !== id || detailError) await select(id);
    if (customer?.id !== id || detailError) return;
    editor = draftFor(customer); redraw();
  }
  function cancelEditor() {
    if (locked()) return;
    editor = null; editorError = ''; redraw();
  }
  async function save(event) {
    event?.preventDefault();
    if (locked() || !editor) return;
    const draft = editor;
    try {
      const input = { operationId: ui.operationId(), name: draft.name.trim(), address: draft.address.trim(), contact: draft.contact.trim(), phone: draft.phone.trim(), aliases: normalizeAliases(draft.aliasesText.split(/\r?\n|,|，/)) };
      if (!input.name || !input.address) throw new Error('请填写客户名称和地址。');
      if (input.name.length > 200 || input.address.length > 500 || input.contact.length > 100 || input.phone.length > 100 || input.aliases.length > 100 || input.aliases.some(value => value.length > 200)) throw new Error('填写内容超出允许长度，请缩短后保存。');
      if (draft.id) { input.id = draft.id; input.expectedVersion = draft.expectedVersion; }
      editorError = ''; draft.pendingOperationId = input.operationId;
      await ui.mutate(savePath, input, '客户保存回执已返回，请核对云端读回结果。');
    } catch (failure) { editorError = failure.message || '客户资料暂未提交。'; redraw(); }
  }
  function persistConfirmation(value) {
    confirmation = value;
    try { if (value) storage?.setItem(receiptKey, JSON.stringify({ id: value.id, version: value.version, operationId: value.operationId })); else storage?.removeItem(receiptKey); return true; }
    catch { confirmationError = '当前浏览器暂不能持久保留回执，原保存请求仍需核对，请保持此页。'; return false; }
  }
  function recordMutationSuccess(attempt, result) {
    return persistConfirmation({ id: result.id, version: result.version, operationId: attempt.payload.operationId, saved: result });
  }
  async function confirmSaved() {
    if (!confirmation || confirming) return false;
    const receipt = confirmation; confirming = true; confirmationError = ''; redraw();
    try {
      const result = await ui.request(`${savePath}/${encodeURIComponent(receipt.id)}`);
      if (!validCustomer(result) || result.id !== receipt.id || result.version < receipt.version ||
        (result.version === receipt.version && receipt.saved && ['name', 'address', 'contact', 'phone', 'aliases'].some(key => JSON.stringify(result[key]) !== JSON.stringify(receipt.saved[key])))) throw new Error('客户读回回执不完整。');
      customer = result; selectedId = result.id; editor = null; editorError = ''; prices = null;
      verifiedReceipt = { id: result.id, version: result.version, advanced: result.version > receipt.version };
      persistConfirmation(null);
      void loadList(list?.offset ?? 0); void loadPrices();
      ui.showMessage('客户资料已保存，并已从同一云客户库读回确认。');
      return true;
    } catch { confirmationError = '已收到客户保存回执，尚未读回确认。客户ID和原操作已保留，请重试读取，不要重复新增。'; return false; }
    finally { confirming = false; redraw(); }
  }
  async function onMutationSuccess(attempt, result) {
    if (confirmation?.operationId !== attempt.payload.operationId) recordMutationSuccess(attempt, result);
    const verified = await confirmSaved();
    return { message: verified ? '客户资料已保存，并已从同一云客户库读回确认。' : '已收到客户保存回执，尚未读回确认；客户ID已保留，请在客户页重试读取。', attention: !verified };
  }
  function onMutationFailure(attempt, error) {
    if (!editor) { const input = attempt.payload; editor = { ...draftFor({ ...input, version: input.expectedVersion }), pendingOperationId: input.operationId }; }
    editorError = error.code === 'CUSTOMER_VERSION_CONFLICT' || error.status === 409 ? '资料或原操作版本已变化。当前填写仍保留，请重新读取客户并核对后再保存。' : '本次保存未通过，请核对填写内容后再提交。';
  }
  async function reload() { await Promise.all([loadStatus(), loadList(list?.offset ?? 0)]); if (selectedId) await Promise.all([loadDetail(selectedId), loadPrices(prices?.offset ?? 0)]); }
  function pagination(page, loading, load) {
    if (!page) return null;
    return h('div', { class: 'cloud-pagination' }, button('上一页', () => { void load(Math.max(0, page.offset - page.limit)); }, 'secondary small', { disabled: loading || page.offset === 0 }), h('span', {}, page.total ? `${page.offset + 1}–${Math.min(page.offset + page.items.length, page.total)} / ${page.total}` : '0 / 0'), button('下一页', () => { if (page.nextOffset !== null) void load(page.nextOffset); }, 'secondary small', { disabled: loading || page.nextOffset === null }));
  }
  function editorForm() {
    if (!editor) return null;
    const control = (key, attrs = {}) => h('input', { value: editor[key], on: { input: event => { editor[key] = event.target.value; } }, ...attrs });
    const field = (label, input) => h('label', { class: 'field' }, h('span', {}, label), input);
    const retry = isMutation(ui.state().pending);
    return h('form', { class: 'card form-card cloud-customer-editor', on: { submit: save } }, h('h2', {}, editor.id ? '修改云客户' : '新增云客户'), h('p', { class: 'helper section-spacer' }, '保存到当前同一云客户库。名称和地址必填；本次不建立销售或打印任务。'),
      editorError ? notice(editorError, 'amber') : null,
      retry ? h('div', { class: 'section-spacer' }, notice('上次保存结果未知，原填写和操作ID已保留；只能重试原请求。', 'amber'), button('查询 / 重试原保存', ui.retryPending, 'secondary', { 'data-mutation-retry': '', disabled: ui.state().busy })) : null,
      h('fieldset', { class: 'master-fieldset', ...mutationAttrs() }, h('div', { class: 'form-grid section-spacer' }, field('客户名称', control('name', { required: true, maxLength: 200 })), field('客户地址', control('address', { required: true, maxLength: 500 })), field('联系人', control('contact', { maxLength: 100 })), field('联系电话', control('phone', { type: 'tel', maxLength: 100 })), field('常用别名', h('textarea', { value: editor.aliasesText, placeholder: '每行一个常用名', on: { input: event => { editor.aliasesText = event.target.value; } } }))), h('div', { class: 'detail-actions section-spacer' }, h('button', { type: 'submit', class: 'btn', ...mutationAttrs() }, '保存到云客户库'), button('取消填写', cancelEditor, 'secondary', mutationAttrs()), editor.id ? button('放弃填写并读取最新资料', () => { const id = editor.id; editor = null; void select(id); }, 'ghost', mutationAttrs()) : null)));
  }
  function render() {
    syncPendingDraft();
    if (!initialRequested) { initialRequested = true; queueMicrotask(() => { void Promise.all([loadStatus(), loadList()]); if (confirmation) void confirmSaved(); }); }
    const heading = h('div', { class: 'cloud-customer-heading' }, h('div', {}, h('h2', {}, '云客户资料与来源价格'), h('p', { class: 'helper' }, '客户资料持续保存在同一云库；来源价格只供查询。')), button('刷新客户', () => { void reload(); }, 'secondary small', { disabled: statusLoading || listLoading }));
    const receipts = confirmation ? h('section', { class: 'notice amber cloud-save-confirmation', role: 'alert' }, h('strong', {}, confirming ? '保存回执已取得，正在读回确认' : '保存回执已取得，读回待确认'), h('p', {}, `客户ID：${confirmation.id} · 回执版本 ${confirmation.version}`), h('p', {}, confirmationError || '不要重复新增；读取确认不会再写入客户。'), button(confirming ? '正在读取…' : '重试读回确认', () => { void confirmSaved(); }, 'secondary small', { disabled: confirming })) : verifiedReceipt ? h('div', { class: 'notice green', role: 'status' }, `已从云库读回客户 ${verifiedReceipt.id}，当前版本 ${verifiedReceipt.version}${verifiedReceipt.advanced ? '；当前资料已在保存后更新，请按当前版本核对。' : '。'}`) : null;
    const results = h('section', { class: 'card form-card cloud-customer-list' }, h('div', { class: 'cloud-section-heading' }, h('h2', {}, '客户列表'), button('＋ 新增客户', () => { void openEditor(); }, 'ghost', mutationAttrs())), h('form', { class: 'cloud-search', on: { submit: event => { event.preventDefault(); appliedSearch = searchDraft.trim(); void loadList(0); } } }, h('input', { type: 'search', value: searchDraft, placeholder: '搜索客户、地址或常用名', 'aria-label': '搜索云客户', on: { input: event => { searchDraft = event.target.value; } } }), h('button', { type: 'submit', class: 'btn secondary', disabled: listLoading }, '查询')),
      listError ? notice(listError, 'amber') : listLoading ? notice(list ? '正在重新读取，下方为上次客户结果。' : '正在读取云客户…') : null,
      list ? h('div', { class: 'cloud-customer-rows' }, list.items.length ? list.items.map(row => button([h('strong', {}, row.name), h('small', {}, row.address || '未提供地址'), h('small', {}, row.origin === 'IMPORTED' ? '来源表导入' : '新增客户资料'), h('small', {}, missingText(row))], () => { void select(row.id); }, '', { class: `cloud-customer-row${row.id === selectedId ? ' selected' : ''}`, disabled: locked() })) : ui.empty(appliedSearch ? '没有符合搜索条件的云客户。' : '云客户库当前没有客户资料。')) : !listLoading ? ui.empty('本次尚未取得云客户资料。') : null, pagination(list, listLoading, loadList));
    const detail = selectedId ? h('section', { class: 'card form-card cloud-customer-detail' }, detailError ? notice(detailError, 'amber') : detailLoading ? notice('正在读取该客户资料…') : null,
      customer?.id === selectedId ? [h('div', { class: 'cloud-section-heading' }, h('h2', {}, customer.name), button('修改资料', () => { void openEditor(customer.id); }, 'ghost', mutationAttrs(Boolean(detailError || detailLoading)))), badge(customer.origin === 'IMPORTED' ? '来源资料' : '云客户资料', 'amber'), h('p', { class: 'cloud-profile' }, `地址：${customer.address || '未提供'}`), h('p', { class: 'cloud-profile' }, `联系人：${customer.contact || '未提供'} · 电话：${customer.phone || '未提供'}`), h('p', { class: 'cloud-profile' }, `常用名：${customer.aliases.join('、') || '未提供'}`), h('p', { class: 'helper' }, missingText(customer)), h('p', { class: 'helper' }, `资料版本 ${customer.version} · 不能作为正式业务开单主档`), ui.isTestWorkbench?.() && typeof ui.beginTestSale === 'function' ? h('div', { class: 'detail-actions section-spacer' }, button('用此客户测试开单', () => ui.beginTestSale(customer.id), 'secondary', mutationAttrs(Boolean(detailError || detailLoading || editor)))) : null] : null,
      h('div', { class: 'cloud-section-heading section-spacer' }, h('h2', {}, '该客户来源当前价'), button('重读价格', () => { void loadPrices(prices?.offset ?? 0); }, 'secondary small', { disabled: pricesLoading })), h('p', { class: 'helper' }, '来源表当前价不等于历史成交价；原单位保留，缺包装和生效时间不自动补齐。'), pricesError ? notice(pricesError, 'amber') : pricesLoading ? notice(prices ? '正在重新读取，下方为上次来源价格。' : '正在读取来源价格…') : null,
      prices ? h('div', { class: 'cloud-price-rows' }, prices.items.length ? prices.items.map(row => h('article', { class: 'cloud-price-row' }, h('div', {}, h('strong', {}, row.productName), h('small', {}, `商品编号：${row.productCode || row.sku} · 原单位：${row.unit}`), h('small', {}, missingText(row))), h('div', { class: 'cloud-source-price' }, `¥${ui.money(row.priceCents)}`, h('small', {}, ` / ${row.unit}`)))) : ui.empty('该客户暂无来源价格。新增客户不会自动生成价格。')) : null, pagination(prices, pricesLoading, loadPrices)) : null;
    return h('div', { class: 'cloud-customers-panel' }, heading, notice('本页只管理云客户资料和查询来源价格。正式开单价、商品包装、订单和打印尚未接入此资料库；不在本页调价或创建销售。'), statusError ? notice(statusError, 'amber') : statusLoading ? h('p', { class: 'helper' }, '正在核对云客户库状态…') : status ? h('p', { class: 'helper cloud-status' }, '已连接当前独立云客户库；资料通过当前会话查询。') : null, receipts, editorForm(), h('div', { class: 'cloud-customer-columns' }, results, detail));
  }
  return { render, reload, select, openEditor, save, validSavedCustomer, isMutation, recordMutationSuccess, onMutationSuccess, onMutationFailure, confirmSaved };
}
