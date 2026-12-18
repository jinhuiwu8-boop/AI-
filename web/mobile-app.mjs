import { startApp, ui } from '/app.mjs';
import { createAppRecognition } from '/app-recognition.mjs';

const { h, icon, button, badge, notice, money, dateText, byId } = ui;
const titles = { home: '工作台', orders: '销售订单', mine: '我的', create: '图片开单', pending: '待人工确认', prices: '客户管理', masters: '客户与商品', printing: '打印任务', diagnostics: '连接自检', sources: '允许谁转单' };
let customerSearch = '';
let customerModal = null;
const appRecognition = createAppRecognition(ui);
const masterFingerprint = master => JSON.stringify(master);

function orderCard(order) {
  return h('article', { class: 'phone-order-card' }, h('div', { class: 'phone-order-head' }, h('strong', {}, order.customerName), badge(ui.testLabel?.(order.type === 'RETURN' ? '退货单' : '已确认销售') ?? (order.type === 'RETURN' ? '退货单' : '已确认销售'), order.type === 'RETURN' ? 'return' : '')), h('p', { class: 'phone-order-date' }, `${dateText(order.createdAt)} · 版本 ${order.revision}`), h('div', { class: 'phone-order-values' }, h('span', {}, `${order.items.length} 项商品`), h('span', {}, order.type === 'RETURN' ? '退货抵减 ' : '本单应收 ', h('strong', {}, `${order.type === 'RETURN' ? '−' : ''}¥${money(order.totals.receivableCents)}`))), h('div', { class: 'phone-order-footer' }, h('span', {}, ui.printStatus(order)), button('查看订单 ›', () => ui.openOrder(order), 'ghost')));
}
function statsBlock() {
  ui.ensureStats();
  const state = ui.state(); const query = state.statsQuery;
  const stats = query.period === 'all' ? state.data.stats : query.result;
  const label = query.period === 'all' ? '累计净销售' : query.period === 'month' ? '所选月净销售' : '所选日净销售';
  return h('section', { class: 'phone-stats-section' }, ui.statsControls(), h('div', { class: 'phone-sales-card' }, h('span', {}, ui.testLabel?.(label) ?? label), h('strong', {}, stats ? `¥${money(stats.netSalesCents)}` : '—'), h('small', {}, query.loading ? '正在读取统计…' : query.error || '按实际销售、更正冲回和退货记录统计')), stats && query.period !== 'all' ? h('div', { class: 'phone-stat-details' }, h('span', {}, `销售 ¥${money(stats.salesCents)}`), h('span', {}, `冲回 ¥${money(stats.reversalCents)}`), h('span', {}, `退货 ¥${money(stats.returnCents)}`)) : null);
}
function home() {
  if (ui.isElectronicOnlyPhone()) {
    const { data } = ui.state();
    const recent = [...data.orders].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 3);
    return h('div', {}, notice(ui.canCloudPrint() ? ui.trialSummary() : ui.canReviewElectronic() ? '合成试点 · 文字、拍照或语音识别，核对后保存电子单。' : ui.recognitionTrialScope() ? '合成试点 · 文字和语音识别仅供预览。手工电子单单独保存。' : '合成试点 · 手工电子开单'),
      button([icon('image', 23), h('strong', {}, '图片开单'), h('span', { class: 'row-arrow' }, '›')], ui.beginSale, '', { class: 'phone-create-entry' }),
      ui.canCloudPrint() ? ui.openTrialCard() : null,
      button('查客户', () => ui.navigate('prices'), 'secondary full-width'),
      h('div', { class: 'phone-section-title' }, h('h2', {}, ui.canCloudPrint() ? '最近订单' : '最近电子单'), button('全部 ›', () => ui.navigate('orders'), 'ghost')),
      recent.length ? recent.map(orderCard) : ui.empty(ui.canCloudPrint() ? '暂无订单。' : '暂无电子单。'));
  }
  if (ui.isCustomerOnlyScope?.() ?? ui.isCustomerCloud()) return h('div', {}, notice('当前窗口仅用于云客户资料查询和保存。开单、订单及打印请使用原业务窗口。'), button([icon('customers', 23), h('strong', {}, '云客户管理'), h('span', { class: 'row-arrow' }, '›')], () => ui.navigate('prices'), '', { class: 'phone-create-entry' }), notice('新增和修改客户都存入同一云客户库。来源价格只供查询，缺包装和单位映射不会自动补齐。'));
  const { data } = ui.state();
  const pending = data.jobs.filter(job => job.status === 'AWAITING_REVIEW').length;
  const waiting = data.jobs.filter(job => job.status === 'WAITING_EDGE').length;
  const prints = data.printAttempts.filter(attempt => ['PENDING_DEVICE', 'SUBMIT_INTENT', 'SPOOLER_ACCEPTED', 'UNCERTAIN'].includes(attempt.status)).length;
  const recent = [...data.orders].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 3);
  return h('div', {}, h('div', { class: 'phone-date' }, document.querySelector('#date-label').textContent), h('div', { class: `phone-priority-grid${ui.isLegacyWorkflow() ? '' : ' single'}` }, ui.isLegacyWorkflow() ? button([h('span', {}, '待人工确认'), h('strong', {}, pending), h('small', {}, `${waiting} 个等待识别`)], () => ui.navigate('pending'), '', { class: 'phone-priority-card' }) : null, button([h('span', {}, ui.isTestWorkbench?.() ? '测试PDF任务' : '打印需处理'), h('strong', {}, prints), h('small', {}, ui.isTestWorkbench?.() ? '仅准备，不提交设备' : '出纸结果单独确认')], () => ui.navigate('printing'), '', { class: 'phone-priority-card' })), button([icon('image', 23), h('strong', {}, ui.isTestWorkbench?.() ? '测试图片开单' : '图片开单'), h('span', { class: 'row-arrow' }, '›')], ui.beginSale, '', { class: 'phone-create-entry' }), button([icon('customers', 18), ui.isTestWorkbench?.() ? '云客户维护' : '查客户'], () => ui.navigate(ui.isTestWorkbench?.() ? 'masters' : 'prices'), 'secondary full-width'), h('div', { class: 'phone-section-title' }, h('h2', {}, ui.isTestWorkbench?.() ? '最近测试订单' : '最近确认订单'), button('全部 ›', () => ui.navigate('orders'), 'ghost')), recent.length ? recent.map(orderCard) : ui.empty('暂无已确认订单。可从图片开单手工填写。'));
}
function menuRow(label, symbol, action, statusText = '') {
  const content = [h('span', { class: 'phone-menu-icon' }, symbol), h('span', { class: 'phone-menu-label' }, label), statusText ? h('small', {}, statusText) : h('span', { class: 'row-arrow' }, '›')];
  return action ? h('button', { type: 'button', class: 'phone-menu-row', on: { click: action } }, content) : h('div', { class: 'phone-menu-row pending-menu' }, content);
}
function mine() {
  if (ui.isElectronicOnlyPhone()) return h('div', {}, h('section', { class: 'phone-menu-card' },
    menuRow('图片开单', '单', ui.beginSale), menuRow('客户查询', '客', () => ui.navigate('prices')),
    menuRow(ui.canCloudPrint() ? '订单记录与相册保存' : '电子订单与相册保存', '单', () => ui.navigate('orders'))));
  if (ui.isTestWorkbench?.()) return h('div', {}, h('section', { class: 'phone-menu-card' }, menuRow('测试图片开单', '单', ui.beginSale), menuRow('测试客户价与包装', '价', () => ui.navigate('prices')), menuRow('云客户维护（真实保存）', '客', () => ui.navigate('masters')), menuRow('测试PDF任务（仅准备）', '印', () => ui.navigate('printing')), menuRow('连接自检', '检', () => ui.navigate('diagnostics'))), notice('测试订单、价格和包装保存在此测试空间；来源价不是历史成交。云客户资料修改仍写云库。'));
  if (ui.isCustomerOnlyScope?.() ?? ui.isCustomerCloud()) return h('div', {}, h('section', { class: 'phone-menu-card' }, menuRow('云客户管理', '客', () => ui.navigate('prices'))), notice('客户模块测试窗口：只连接云客户资料库。正式开单价格、订单、打印和手机原生能力分别验收；请在原业务窗口操作已实现的开单功能。'));
  const { data } = ui.state(); const samples = data.correctionSampleCount ?? data.sampleCount;
  return h('div', {}, h('section', { class: 'phone-menu-card' }, menuRow('客户管理', '客', () => ui.navigate('prices')), ui.isCustomerCloud() ? menuRow('商品包装', '品', null, '来源包装待核对') : menuRow('商品资料', '品', () => { ui.editMaster('products'); ui.navigate('masters'); }), menuRow('打印任务', '印', () => ui.navigate('printing')), menuRow('连接自检', '检', () => ui.navigate('diagnostics'))), h('section', { class: 'phone-menu-card' }, menuRow('识别与训练', '学', null, typeof samples === 'number' ? `已记 ${samples} 条样本 · 训练待接` : '真实训练待接入'), ui.isLegacyWorkflow() ? menuRow('允许谁转单', '转', () => ui.navigate('sources')) : null, menuRow('账号安全', '安', null, '单设备与系统认证待接'), menuRow('搭赠实物记录', '赠', null, '后续阶段')), notice('当前是本地老板开发会话。页面保存、样本记录、PDF 生成不代表生产登录、模型训练或真实出纸已完成。'));
}
function openCustomerModal(record = null) {
  ui.clearMessage(); ui.editMaster('customers', record?.id ?? null);
  const master = ui.state().masterEditor;
  customerModal = { id: master.id, version: master.expectedVersion, original: masterFingerprint(master) };
  ui.rerender();
}
function closeCustomerModal() {
  if (!customerModal) return;
  if (ui.state().busy || ui.state().pending) { ui.showMessage('请先确认当前保存结果，再关闭客户表单。', true); return; }
  if (masterFingerprint(ui.state().masterEditor) !== customerModal.original && !window.confirm('客户资料尚未保存，确定关闭这次填写吗？')) return;
  customerModal = null; document.body.classList.remove('has-modal'); ui.rerender();
}
function customerBrowser() {
  const { data, priceEditor } = ui.state();
  const chosen = byId(data.customers, priceEditor?.customerId);
  const rows = h('div', { class: 'phone-customer-rows' });
  const updateRows = () => {
    const query = customerSearch.trim().toLowerCase();
    const customers = data.customers.filter(customer => !query || [customer.name, customer.address, customer.contact, customer.phone, ...(customer.aliases ?? [])].filter(Boolean).join(' ').toLowerCase().includes(query));
    rows.replaceChildren(...customers.map(customer => button([h('strong', {}, customer.name), h('small', {}, [customer.contact, customer.address].filter(Boolean).join(' · '))], () => ui.selectPriceCustomer(customer.id), '', { class: `phone-customer-row${customer.id === chosen?.id ? ' selected' : ''}` })));
    if (!customers.length) rows.append(ui.empty('没有符合条件的客户。'));
  };
  updateRows();
  return h('div', { class: 'phone-customer-browser' }, h('section', { class: 'card form-card' }, h('div', { class: 'phone-section-title compact' }, h('h2', {}, '客户列表'), ui.isElectronicOnlyPhone() ? null : button('＋ 新增', () => openCustomerModal(), 'ghost')), h('input', { type: 'search', value: customerSearch, placeholder: '搜索客户、联系人或常用名', 'aria-label': '搜索客户', on: { input: event => { customerSearch = event.target.value; updateRows(); } } }), rows), chosen ? h('section', { class: 'card form-card phone-customer-detail' }, h('div', { class: 'phone-section-title compact' }, h('h2', {}, chosen.name), ui.isElectronicOnlyPhone() ? null : button('修改资料', () => openCustomerModal(chosen), 'ghost')), h('p', { class: 'helper' }, [chosen.contact, chosen.phone].filter(Boolean).join(' · ') || '未填写联系人电话'), h('div', { class: 'phone-address' }, h('small', {}, '默认送货地址'), h('p', {}, chosen.address || '未填写地址')), h('div', { class: 'detail-actions' }, button('该客户的开单记录 ›', () => ui.customerOrders(chosen.id), 'secondary full-width'))) : null);
}
function customerDialog() {
  if (!customerModal) return null;
  const { masterEditor, pending, busy } = ui.state();
  if (masterEditor?.kind !== 'customers') { customerModal = null; return null; }
  if ((!customerModal.id && masterEditor.id) || (customerModal.id && masterEditor.id === customerModal.id && masterEditor.expectedVersion !== customerModal.version)) { customerModal = null; return null; }
  const form = ui.masterForm();
  const grid = form.querySelector('.form-grid');
  const fields = [...grid.children];
  if (fields.length === 5) grid.replaceChildren(fields[0], fields[2], fields[3], fields[1], fields[4]);
  const save = form.querySelector('button[type="submit"]'); if (save) save.textContent = '保存客户';
  const message = document.querySelector('#message');
  return h('div', { class: 'phone-modal-backdrop', on: { click: event => { if (event.target === event.currentTarget) closeCustomerModal(); } } }, h('section', { class: 'phone-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'customer-modal-title' }, h('div', { class: 'phone-section-title compact' }, h('div', {}, h('small', { class: 'helper' }, '正式客户主档 · 编号由系统生成'), h('h2', { id: 'customer-modal-title' }, customerModal.id ? '修改客户' : '新增客户')), button('×', closeCustomerModal, 'secondary small', { 'aria-label': '关闭客户表单' })), !message.hidden ? notice(message.textContent, message.classList.contains('error') ? 'amber' : 'green') : null, pending ? h('div', { class: 'section-spacer' }, notice('上次提交结果尚待确认，请核对同一请求。重试不会重新开一笔业务。', 'amber'), button('查询 / 重试原请求', ui.retryPending, 'secondary full-width section-spacer', { 'data-mutation-retry': '', disabled: busy })) : null, form, button('取消', closeCustomerModal, 'secondary full-width')));
}
function inputDraft() {
  return appRecognition.render();
}
function billPreview() {
  const { bill, data } = ui.state();
  const hasFields = bill.customerId && bill.items.length && bill.items.every(item => item.skuId && item.unit && item.quantity !== '' && item.price !== '' && item.quote);
  return h('section', { class: 'card form-card phone-draft-preview' }, h('h2', {}, ui.testLabel?.(bill.type === 'RETURN' ? '退货图片预览' : '开单图片预览') ?? (bill.type === 'RETURN' ? '退货图片预览' : '开单图片预览')), h('p', { class: 'helper' }, ui.isTestWorkbench?.() ? '尚未保存 · 测试草稿；保存后生成测试图片，不是正式成交。' : ui.canReviewElectronic() ? '尚未保存 · 核对后计入试点销售统计。' : '尚未保存 · 以下为核对草稿，正式图片在保存成功后生成。'), h('div', { class: 'phone-draft-paper' }, h('strong', {}, byId(data.customers, bill.customerId)?.name ?? '待选客户'), bill.items.map(item => h('div', { class: 'phone-draft-row' }, h('span', {}, byId(data.products, item.skuId)?.name ?? item.candidateProductName ?? '待选商品'), h('span', {}, `${item.quantity || '—'}${item.unit || '待选单位'}`))), hasFields ? ui.summary(ui.billEstimate(), true, bill.type === 'RETURN') : h('p', { class: 'helper section-spacer' }, ui.isTestWorkbench?.() ? '客户、商品、数量、单位和价格待核对；未生成测试图片。' : '客户、商品、数量、单位和价格待核对；未生成正式图片。')));
}
function refreshBillPreview() {
  const { route, bill } = ui.state();
  if (route !== 'create' || !['SALE', 'RETURN'].includes(bill?.type)) return;
  const preview = document.querySelector('.phone-draft-preview');
  if (preview) preview.replaceWith(billPreview());
}
function decorate(route, screen) {
  appRecognition.sync();
  if (route === 'prices' && !ui.isCustomerCloud()) {
    const editor = screen.querySelector('.price-editor');
    if (editor) { editor.before(customerBrowser()); const label = editor.querySelector('.section-label'); if (label) label.textContent = '该客户的商品开价'; }
  }
  if (route === 'create' && ['SALE', 'RETURN'].includes(ui.state().bill?.type)) {
    const form = screen.querySelector('form'); const submitArea = form?.querySelector('.bill-submit-card .submit-area');
    if (submitArea) submitArea.prepend(billPreview());
    if (form && ui.state().bill.type === 'SALE' && !ui.state().bill.sourceJobId && !ui.state().bill.correction) form.prepend(inputDraft());
  }
  const dialog = route === 'prices' && !ui.isCustomerCloud() ? customerDialog() : null;
  document.body.classList.toggle('has-modal', Boolean(dialog));
  if (dialog) screen.append(dialog);
}
function renderNavigation() {
  const { route, detailOrderId, bill } = ui.state();
  document.body.dataset.route = route;
  const title = route === 'orders' && detailOrderId ? '订单详情' : route === 'create' && bill?.type === 'RETURN' ? '退货开单' : route === 'create' && bill?.correction ? '更正销售单' : titles[route] ?? '店内打单';
  document.querySelector('#mobile-title').textContent = ui.isTestWorkbench?.() ? ({ prices: '测试客户价与包装', masters: '云客户维护' })[route] ?? `测试 · ${title}` : title;
  const back = document.querySelector('#mobile-back');
  back.hidden = ['home', 'mine'].includes(route) || (route === 'orders' && !detailOrderId);
  const selected = (ui.isCustomerOnlyScope?.() ?? ui.isCustomerCloud()) ? (['home', 'prices', 'mine'].includes(route) ? route : 'home') : ['home', 'create', 'pending'].includes(route) ? 'home' : route === 'orders' ? 'orders' : 'mine';
  const tabs = (ui.isCustomerOnlyScope?.() ?? ui.isCustomerCloud()) ? [['home', '工作台', 'home'], ['prices', '客户', 'customers'], ['mine', '我的', 'customers']] : [['home', '工作台', 'home'], ['orders', ui.isTestWorkbench?.() ? '测试单' : '订单', 'orders'], ['mine', '我的', 'customers']];
  document.querySelector('#phone-nav').replaceChildren(...tabs.map(([key, label, glyph]) => h('a', { href: `#${key}`, class: `phone-tab${selected === key ? ' active' : ''}`, ...(selected === key ? { 'aria-current': 'page' } : {}) }, icon(glyph, 22), h('span', {}, label))));
}
document.querySelector('#mobile-back').addEventListener('click', () => {
  const { route, detailOrderId } = ui.state();
  ui.navigate(route === 'orders' && detailOrderId ? 'orders' : ['create', 'pending'].includes(route) ? 'home' : 'mine');
});
document.addEventListener('keydown', event => { if (event.key === 'Escape' && customerModal) closeCustomerModal(); });
startApp({ presentation: {
  routes: { mine: ['我的', 'customers'] },
  usesPeriodStats: ['orders'], showProductName: true, renderNavigation, renderers: { home, mine }, decorate, refreshBillPreview,
  pageHeading: ({ subtitle, action }) => h('div', { class: 'phone-screen-note' }, h('p', {}, subtitle), action),
  orderIntro: statsBlock,
  orderResults: (orders, state) => orders.length ? h('div', {}, orders.map(orderCard)) : ui.empty(state.loading ? '正在读取订单…' : state.error || '暂无已确认订单。'),
} });
