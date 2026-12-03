const WORKSPACE = 'real-customer-test-w18-v1';
const text = value => typeof value === 'string' && value.trim().length > 0;
export function validTestWorkbenchView(value) {
  return value?.enabled === true && value.scope === 'REAL_CUSTOMER_SOURCE_TEST' && value.workspaceId === WORKSPACE &&
    value.paperMode === 'PREPARE_ONLY' && text(value.cloudInstanceId) && /^[a-f0-9]{64}$/.test(value.snapshotHash) &&
    typeof value.fetchedAt === 'string' && Number.isFinite(Date.parse(value.fetchedAt)) && value.counts &&
    typeof value.counts === 'object' && !Array.isArray(value.counts) && ['customers', 'products', 'referencePrices'].every(key => Number.isSafeInteger(value.counts[key]) && value.counts[key] >= 0);
}
export function isRealCustomerTestWorkbench(data) {
  return data?.customerCloud?.enabled === true && data.customerCloud.scope === 'CUSTOMER_DATA_ONLY' && validTestWorkbenchView(data.testWorkbench);
}
export function createTestWorkbench(ui) {
  const { h, button, notice } = ui;
  const packageDrafts = new Map();
  const enabled = () => isRealCustomerTestWorkbench(ui.state().data);
  const isMutation = attempt => ['/api/test-workbench/refresh', '/api/test-workbench/packaging'].includes(attempt?.path);
  const blocked = () => !enabled() || ui.state().busy || Boolean(ui.state().pending);
  const attrs = () => ({ 'data-mutation': '', 'data-mutation-blocked': !enabled(), disabled: blocked() });
  function banner() {
    if (!enabled()) return null;
    const view = ui.state().data.testWorkbench;
    return h('section', { class: 'notice amber test-workbench-banner', role: 'note', 'aria-label': '真实客户测试空间' },
      h('strong', {}, '测试工作台 · 真实客户与来源参考价'),
      h('p', {}, '订单、销售统计、人工价格与包装只存本测试空间；云客户资料维护仍保存到云库。纸质只准备测试PDF与任务，不提交真实设备。'),
      h('small', {}, `来源读取时间：${ui.dateText(view.fetchedAt)}；新增云客户后请显式同步。同步保留当前填写和已补齐测试价/包装。`),
      button('同步云资料到测试', () => ui.mutate('/api/test-workbench/refresh', { operationId: ui.operationId() }, '测试来源同步结果已返回。'), 'secondary small', attrs()));
  }
  function quoteDescription(quote, product) {
    if (!quote) return '请先选择测试客户、商品和原单位。';
    if (quote.source === 'MISSING' || quote.priceCents == null) return '暂无测试价格，请人工补齐；缺价不会按0元开单。';
    if (quote.source === 'IMPORTED_REFERENCE') return `来源表当前价 · 测试参考${quote.sourceReference?.unit ? ` / 原单位${quote.sourceReference.unit}` : ''}；非历史成交价。`;
    if (quote.source === 'CASE_DERIVED') return '测试箱价按已补齐测试包装换算到角；来源包装未被修改，非历史成交价。';
    return `测试人工有效价${quote.sourceReference ? ' · 保留来源参考记录' : ''}；仅影响本测试空间以后测试价。`;
  }
  function packagingEditor(product) {
    if (!enabled() || !product) return null;
    if ((product.sourceUnits ?? product.units ?? []).includes('条')) return notice('原单位“条”保持原样，不能套用箱瓶包装；可按条的原价或人工补齐测试价开测试单。', 'amber');
    const pending = ui.state().pending;
    if (pending?.path === '/api/test-workbench/packaging' && pending.payload?.skuId === product.id && !packageDrafts.has(product.id)) packageDrafts.set(product.id, String(pending.payload.bottlesPerCase));
    const saved = Number.isSafeInteger(product.bottlesPerCase) && product.bottlesPerCase > 0 ? product.bottlesPerCase : null;
    const value = packageDrafts.get(product.id) ?? (saved == null ? '' : String(saved));
    const control = h('input', { type: 'number', inputMode: 'numeric', min: 1, step: 1, value, placeholder: '请填写正整数，无默认值', 'aria-label': `${product.name}测试每箱瓶数`, disabled: blocked(), 'data-mutation': '', 'data-mutation-blocked': !enabled(), on: { input: event => { packageDrafts.set(product.id, event.target.value); } } });
    const save = async () => {
      if (blocked()) return;
      try {
        const raw = String(packageDrafts.get(product.id) ?? control.value);
        if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error('测试每箱瓶数请填写正整数；不自动补成24。');
        await ui.mutate('/api/test-workbench/packaging', { operationId: ui.operationId(), skuId: product.id, expectedVersion: product.version, bottlesPerCase: Number(raw) }, '测试包装保存结果已返回。');
      } catch (error) { ui.showMessage(error.message, true); }
    };
    return h('details', { class: 'test-packaging-editor' }, h('summary', {}, `测试包装：${saved == null ? '未补齐' : `每箱${saved}瓶`} · 补齐/修改`),
      h('p', { class: 'helper' }, (product.sourceUnits ?? product.units ?? []).includes('条') ? '原单位“条”保留；补包装也不会把条转成箱或瓶。' : '未补包装仍可按原单位测试；需要箱瓶换算时必须先补齐。云来源包装不改变。'),
      h('div', { class: 'test-packaging-controls' }, h('label', { class: 'field' }, h('span', {}, '测试每箱瓶数'), control), button(saved == null ? '保存测试包装' : '修改测试包装', save, 'secondary small', attrs())),
      h('small', { class: 'helper' }, saved == null ? '当前无包装值；未使用默认瓶数。' : '已保存的测试补齐下次复用，云同步不覆盖。'));
  }
  function validMutationResult(attempt, result) {
    const current = ui.state().data?.testWorkbench;
    if (!enabled() || !validTestWorkbenchView(result?.testWorkbench) || result.testWorkbench.cloudInstanceId !== current.cloudInstanceId) return false;
    if (attempt.path === '/api/test-workbench/refresh') return typeof result.applied === 'boolean';
    if (attempt.path !== '/api/test-workbench/packaging') return false;
    const product = result.product;
    const previous = ui.state().data.products.find(row => row.id === attempt.payload.skuId);
    return product?.id === attempt.payload.skuId && text(product.version) && product.version !== attempt.payload.expectedVersion &&
      previous && product.sourceCloudInstanceId === current.cloudInstanceId && product.sourceBottlesPerCase === null && Array.isArray(product.sourceUnits) &&
      JSON.stringify(product.sourceUnits) === JSON.stringify(previous.sourceUnits) && !product.sourceUnits.includes('条') &&
      product.bottlesPerCase === attempt.payload.bottlesPerCase && Number.isSafeInteger(product.bottlesPerCase) && product.bottlesPerCase > 0 &&
      product.testPackaging?.bottlesPerCase === product.bottlesPerCase && Array.isArray(product.units) && product.units.length > 0 && product.units.every(text);
  }
  function onMutationSuccess(attempt) {
    if (attempt.path === '/api/test-workbench/packaging') packageDrafts.delete(attempt.payload.skuId);
    return { message: attempt.path === '/api/test-workbench/packaging' ? '测试包装已保存，下次测试可复用；未修改云来源包装。' : '云来源已同步到测试空间；人工测试价格、包装和已有单据保留。', attention: false };
  }
  return { banner, packagingEditor, quoteDescription, isMutation, validMutationResult, onMutationSuccess };
}
