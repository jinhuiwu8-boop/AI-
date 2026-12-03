import { createSourcePairingPage } from './source-pairing.mjs';
import { createIntakeStatusPanel } from './intake-status.mjs';

const app = document.querySelector('#app'), message = document.querySelector('#message');
const state = { route: 'status', busy: false, pending: null };
let csrf, batchId, snapshot, statusError = '', statusLoading = false;
function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key === 'on') { for (const [event, listener] of Object.entries(value)) node.addEventListener(event, listener); }
    else if (['value', 'checked', 'readOnly', 'disabled'].includes(key)) node[key] = value;
    else if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) if (child !== null && child !== undefined && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}
const button = (label, action, kind = '', attrs = {}) => h('button', { type: 'button', class: 'btn ' + kind, ...attrs, on: { click: action } }, label);
const notice = (text, kind = '') => h('p', { class: 'notice ' + kind }, text);
async function request(path, options = {}) {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...options });
  const result = await response.json();
  if (!response.ok || !result.ok) { const error = new Error(result.error?.message ?? '本次请求未完成。'); error.known = true; throw error; }
  return result.data;
}
const ui = { h, button, notice, badge: (text, kind = '') => h('span', { class: 'badge ' + kind }, text),
  state: () => state, request, operationId: () => crypto.randomUUID(), dateText: value => new Date(value).toLocaleString('zh-CN'), rerender: render,
  showMessage(text, error) { message.textContent = text; message.className = error ? 'notice amber' : 'notice'; },
  empty: text => notice(text), navigate: route => { location.hash = route; },
  async mutate(path, payload, success) {
    if (state.busy) return;
    state.busy = true; render(); const attempt = { path, payload };
    try {
      const result = await request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(payload) });
      await pairing.onMutationSuccess(attempt, result); ui.showMessage(success, false);
    } catch {
      await pairing.onMutationFailure(attempt); ui.showMessage('本次操作未确认成功，请先重新读取状态再处理。', true);
    } finally { state.busy = false; render(); }
  },
};
const pairing = createSourcePairingPage(ui), waiting = createIntakeStatusPanel(ui);
async function loadStatus() {
  if (statusLoading) return; statusLoading = true; statusError = ''; render();
  try { snapshot = await request('/api/stage/status'); }
  catch { statusError = '当前状态未读到，请重试。下方若有数据为上次结果。'; }
  finally { statusLoading = false; render(); }
}
function overview() {
  return h('section', {}, h('h2', {}, '接收概况'), h('p', {}, `测试批次：${batchId}`),
    notice('刷新只读取上面这个批次的测试库。真实消息须先完成微信客服→公网回调→本测试实例的接线，再由终端显式同步和投递；刷新不会执行这些操作。', 'amber'),
    button(statusLoading ? '读取中…' : '刷新本测试库概况', loadStatus, '', { disabled: statusLoading }),
    statusError ? notice(statusError, 'amber') : null,
    snapshot ? h('div', {}, h('p', { class: 'helper' }, `读取时间：${ui.dateText(snapshot.checkedAt)}`),
      h('div', { class: 'metrics' }, Object.entries({ callbacks: '通知', archivedMessages: '已归档消息', deliveries: '准入记录', businessMessages: '已进入组单', batches: '批次', edgeJobs: '等待边缘任务' })
        .map(([key, label]) => h('div', {}, h('span', {}, label), h('strong', {}, snapshot.counts[key])))),
      h('h3', {}, '批次状态'), h('pre', {}, JSON.stringify(snapshot.statuses.batches, null, 2)),
      h('h3', {}, '边缘任务状态'), h('pre', {}, JSON.stringify(snapshot.statuses.edgeJobs, null, 2)),
      h('p', {}, `最后商品接收：${snapshot.timing.latestProductAt ? ui.dateText(snapshot.timing.latestProductAt) : '暂无'}；封批截止：${snapshot.timing.latestDeadline ? ui.dateText(snapshot.timing.latestDeadline) : '暂无'}`),
      notice('业务隔离：订单、销售、客户价、价事件、打印、纠错样本与设备均为0；任一非空将停止本工具操作。')) : null,
    notice('先登记并验证测试微信来源。确认授权后跨过平台秒边界，先单发“联调一号店”，再单发“联调饮料2箱”。60秒从商品首次持久归档时间计算。'));
}
function render() {
  if (!csrf) return;
  state.route = ['sources', 'pending'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'status';
  document.querySelectorAll('nav a').forEach(link => link.setAttribute('aria-current', link.hash === '#' + state.route ? 'page' : 'false'));
  app.replaceChildren(state.route === 'sources' ? pairing.render() : state.route === 'pending' ? waiting.render() : overview());
}
window.addEventListener('hashchange', render);
try { const boot = await request('/api/stage/bootstrap'); csrf = boot.csrfToken; batchId = boot.batchId; render(); await loadStatus(); }
catch { app.replaceChildren(notice('测试会话未能建立，请核对专用测试服务后重新载入。', 'amber')); }
