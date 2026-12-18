import { createSourcePairingPage } from '/source-pairing.mjs';
import { createIntakeStatusPanel } from '/intake-status.mjs';
import { createCloudCustomersPanel } from '/cloud-customers.mjs';
import { createTestWorkbench, isRealCustomerTestWorkbench } from '/test-workbench.mjs';

const main = document.querySelector('#main');
let presentation = null;
let started = false;
const paths = {
  home: ['工作台', 'home'], orders: ['销售订单', 'orders'], create: ['图片开单', 'edit'],
  prices: ['客户价格', 'customers'], masters: ['客户与商品', 'customers'], pending: ['待核订单', 'pending'], printing: ['打印任务', 'print'], diagnostics: ['连接自检', 'check'], sources: ['允许谁转单', 'customers'],
};
const iconPaths = {
  home: 'M3 10 12 3l9 7M5 9v11h5v-6h4v6h5V9',
  orders: 'M6 3h12v18l-3-2-3 2-3-2-3 2V3Zm3 5h6m-6 4h6',
  edit: 'M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M16 3l5 5M10 14l-1 4 4-1 9-9-4-4-8 10Z',
  customers: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m14-13a4 4 0 0 1 0 8m5 5v-2a4 4 0 0 0-3-4M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  pending: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9-5v6l4 2',
  progress: 'M4 20h17M7 16v-5m5 5V5m5 11V8',
  wallet: 'M3 6h16v14H3V4h14m-2 8h6v4h-6v-4Z',
  arrow: 'M5 12h14m-5-5 5 5-5 5', plus: 'M12 5v14M5 12h14',
  search: 'M21 21l-6-6m2-5a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  print: 'M6 8V3h12v5M6 17H3V9h18v8h-3M6 14h12v7H6v-7Z',
  image: 'M3 3h18v18H3V3Zm0 13 6-6 6 6 3-3 3 3M15 7h.01',
  return: 'M8 3 3 8l5 5M3 8h11a7 7 0 0 1 0 14',
  check: 'M5 12l4 4L19 6',
};
const money = cents => new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format((cents ?? 0) / 100);
const dateText = value => value ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value)) : '—';
const byId = (rows, id) => rows.find(row => row.id === id);
const operationId = () => crypto.randomUUID();
let data = null;
const directSubmissionResults = new Map();
const directSubmissionStatuses = new Set(['ELECTRONIC_SAVED', 'PRINT_PREPARED', 'PRINT_PREPARATION_FAILED', 'ORDER_CHANGED']);
function isLegacyWorkflow() { return data?.workflow === 'LEGACY_WECOM'; }
function isCustomerCloud() { return data?.customerCloud?.enabled === true; }
function isTestWorkbench() { return isRealCustomerTestWorkbench(data); }
function isPaperPreview() { return data?.mode === 'FIRST_DEVICE_TEST' && data.appPaperPreview === true; }
function isElectronicOnlyPhone() {
  return data?.mode === 'FIRST_DEVICE_TEST' && !data.appIntegratedTrial && !isPaperPreview() && !isCustomerCloud();
}
function recognitionTrialScope() {
  const scope = data?.appRecognitionTrial;
  return isElectronicOnlyPhone() && scope?.cloudInstanceId === 'synthetic-first-device' &&
    typeof scope.workspaceId === 'string' && /^first-device-[a-f0-9]{20}$/.test(scope.workspaceId) ? scope : null;
}
function canReviewElectronic() {
  return Boolean(recognitionTrialScope()) && data.workflow === 'APP_DIRECT' && data.appElectronicReview === true &&
    data.appRecognitionReview?.supported === true && data.appRecognitionReview.scope === 'TEST_ONLY';
}
function testPdfOnly() { return isTestWorkbench() || isPaperPreview(); }
function canPreparePaper() { return data?.mode !== 'FIRST_DEVICE_TEST' || isPaperPreview(); }
function isCustomerOnlyScope() { return isCustomerCloud() && !isTestWorkbench(); }
function testLabel(value) { return isTestWorkbench() ? `测试 · ${value}` : value; }
let bootstrapGeneration = 0;
// Android may reuse the previous document after a successful device claim.
// The new HttpOnly cookie can outlive the token held in the previous page.
// Check the current session before a write, without replacing the user's draft.
let electronicView = 0;
// Inlined by prepare-web.py in the W46R module. No new routes or general print permissions.
const cloudCommands = '/api/print-attempts';
const paperConsent = 'TEST_USB1';
const localQueries = new Map();
function canCloudPrint(boot = data) {
  const c = boot?.appCloudPrint;
  return canReviewElectronic() && document.body.dataset.presentation === 'mobile' &&
    /(?:^|\s)YJZIntegrated\/1(?=\s|$)/.test(navigator.userAgent) &&
    boot.customerCloud?.enabled === false && !boot.testWorkbench &&
    c?.profile === 'W49_TRIAL' && c.printer === 'Canon iP110 series' && c.port === 'USB1' &&
    c.copies === 1 && Object.keys(c).length === 4 && Array.isArray(boot.printAttempts);
}
function cloudOrder(order) {
  const scope = recognitionTrialScope();
  return scope && order?.type === 'SALE' && order.testOnly === true && !order.sourceJobId &&
    ['ELECTRONIC', 'PAPER'].includes(order.mode) && Number.isSafeInteger(order.revision) &&
    (order.testWorkspaceId === scope.workspaceId && order.sourceCloudInstanceId === scope.cloudInstanceId ||
     order.testWorkspaceId == null && order.sourceCloudInstanceId == null && !order.appRecognition);
}
function lastCloudAttempt(order, boot = data) {
  return boot.printAttempts.filter(a => a.orderId === order.id && a.revision === order.revision).at(-1);
}
function cloudReceipt(a, orderId, revision) {
  return a?.orderId === orderId && a.revision === revision && a.copies === 1 &&
    typeof a.id === 'string' && a.id.length === 36 && typeof a.message === 'string' && a.message.trim() &&
    ['PENDING_DEVICE','SUBMIT_INTENT','SPOOLER_ACCEPTED','FAILED_BEFORE_SPOOL','UNCERTAIN',
      'PAPER_CONFIRMED','PAPER_NOT_PRINTED'].includes(a.status) &&
    ['canQuery','canConfirm','canConfirmMissing','canReprint'].every(key => typeof a[key] === 'boolean');
}
function cloudDelay(a) {
  const local = (localQueries.get(a.id) || 0) - performance.now();
  const remote = a.lastCheckedAt ? Date.parse(a.lastCheckedAt) + 10000 - Date.now() : 0;
  return Number.isFinite(remote) ? Math.max(0, local, remote) : Infinity;
}
function cloudAllowed(a, action, printed) {
  if (action === 'PRINT') return !a || (a.status === 'PENDING_DEVICE' && !a.documentId);
  if (action === 'QUERY') return a?.canQuery === true && cloudDelay(a) === 0;
  if (action === 'PAPER') return a?.canConfirm === true && (printed === true || printed === false && a.canConfirmMissing === true);
  return action === 'REPRINT' && a?.canReprint === true;
}
function cloudRequest(attempt) {
  return attempt?.cloudWorkspace || attempt?.path === cloudCommands ||
    attempt?.path === '/api/app/sales' && (attempt.payload?.cloudConsent === paperConsent ||
      attempt.payload?.mode === 'PAPER' || Object.hasOwn(attempt.payload || {},'printCommand'));
}
function cloudTarget(attempt) {
  return attempt.path === cloudCommands ? route === 'orders' && detailOrderId === attempt.payload.orderId : route === 'create';
}
// A changed attempt can mean the first response was lost. Read that state;
// never turn an old intention into a new dispatch, even on a manual retry.
function checkCloudSession(boot, attempt) {
  if (!canCloudPrint() || !canCloudPrint(boot) || !cloudTarget(attempt) ||
      attempt.cloudWorkspace !== boot.appRecognitionTrial.workspaceId) return false;
  const p = attempt.payload;
  if (attempt.path === '/api/app/sales') return p.mode === 'PAPER' && p.checked && p.cloudConsent === paperConsent;
  const order = byId(boot.orders, p.orderId);
  if (!cloudOrder(order) || order.revision !== p.expectedRevision) return false;
  const a = lastCloudAttempt(order, boot);
  if (a && !cloudReceipt(a, order.id, order.revision)) return false;
  if ((p.action !== 'PRINT' && a?.id !== p.attemptId) || !cloudAllowed(a, p.action, p.printed)) {
    data.printAttempts = boot.printAttempts;
    const error = new Error('打印状态已更新。本次未发送，请在原单核对最新状态。');
    error.cloudChanged = true;
    throw error;
  }
  return true;
}
function validCloudResult(p, a) {
  if (!cloudReceipt(a, p.orderId, p.expectedRevision)) return false;
  if (p.action === 'PRINT') return true;
  if (p.action === 'REPRINT') return a.reprintOf === p.attemptId;
  return a.id === p.attemptId && (p.action === 'QUERY' ||
    a.status === (p.printed ? 'PAPER_CONFIRMED' : 'PAPER_NOT_PRINTED'));
}
function cloudDialog({ title, context, check, label, proceed, printing = false }) {
  if (busy || !canCloudPrint() || document.hidden || main.querySelector('.cloud-dialog')) return;
  const view = electronicView;
  const draft = bill;
  const frozen = billFingerprint();
  const activeOrder = detailOrderId;
  const control = h('input', { type: 'checkbox' });
  const send = button(label, () => {
    if (!dialog.open || !dialog.isConnected || !control.checked || busy) return;
    dialog.close();
    if (document.hidden || electronicView !== view || activeOrder !== detailOrderId ||
        draft !== bill || frozen !== billFingerprint() || !canCloudPrint()) return;
    proceed();
  }, '', { disabled: true });
  control.addEventListener('change', () => { send.disabled = !control.checked; });
  const dialog = h('dialog', { class: 'cloud-dialog', 'aria-label': title },
    h('h2', {}, title), h('p', {}, context),
    printing ? h('div', { class: 'cloud-stock' }, h('strong', {}, '合成试印 · 仅打印 1 份'),
      h('p', {}, 'Canon iP110 series · USB1'),
      h('p', {}, '130×190mm 预印纸，右侧 19cm 长边先入。')) : null,
    h('label', { class: 'check-label' }, control, check),
    h('div', { class: 'cloud-buttons' }, button('取消', () => dialog.close(), 'secondary'), send));
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  main.append(dialog);
  dialog.showModal();
  return () => {
    control.checked = false;
    send.disabled = true;
    if (dialog.open) dialog.close();
    dialog.remove();
  };
}
function retryCloud() { showMessage('普通打印已暂停，请只查看原记录。', true); }
// W49D: separate one-shot sample. Neither sale mutation nor a reprint.
const offsetTrialId = 'W49C-USB1-IP110-OFFSET-02';
const offsetNotes = Object.freeze({
  READY: '上次校准未发送。本次先查打印机，检查通过后再确认试印。',
  CHECKING: '正在核对打印条件。请只刷新原单，不要重发。',
  BLOCKED: '检查未通过，样张没有发送到云盒。本次试印已结束，请勿重打。',
  SUBMITTING: '校准样张正在提交。请只刷新原单，不要重发。',
  ACCEPTED: '厂商已受理校准样张。是否出纸、文字是否对齐，请以实际纸面为准。',
  UNKNOWN: '校准结果待核。请只刷新原单并查看实纸，不要重发或补打。',
  REJECTED: '厂商未受理校准样张。已停止试印，不会自动重发。',
  LOCKED: '本次校准已锁定。请只查看原单和实纸，不要补打。'
});
// A one-bit stop flag survives reload. No payload, operation ID or token is cached.
const offsetStops = new Set();
const offsetFailedChecks = new WeakSet();
const offsetCheckFailures = new WeakMap();
const offsetStopKey = id => 'yunjoo.offset.stop.' + offsetTrialId + '.' + id;
function offsetStopped(id) {
  if (offsetStops.has(id)) return true;
  try { return sessionStorage.getItem(offsetStopKey(id)) === '1'; }
  catch { return true; }
}
function stopOffset(id) {
  offsetStops.add(id);
  sessionStorage.setItem(offsetStopKey(id), '1');
}
function offsetMatches(value, expected) {
  const uuid = x => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
  return value?.id === offsetTrialId && value.revision === 1 && Object.keys(value).length === 5 &&
    uuid(value.orderId) && uuid(value.attemptId) && value.orderId === expected.orderId &&
    value.attemptId === expected.attemptId && typeof value.state === 'string' && Object.hasOwn(offsetNotes, value.state);
}
function validOffsetBinding(boot, trial) {
  const scope = recognitionTrialScope();
  if (!scope || !boot || !canCloudPrint(boot) || boot.mode !== 'FIRST_DEVICE_TEST' ||
      boot.workflow !== 'APP_DIRECT' || boot.appIntegratedTrial || boot.appPaperPreview ||
      boot.appElectronicReview !== true || boot.appRecognitionReview?.supported !== true ||
      boot.appRecognitionReview.scope !== 'TEST_ONLY' ||
      boot.appRecognitionTrial?.workspaceId !== scope.workspaceId ||
      boot.appRecognitionTrial?.cloudInstanceId !== scope.cloudInstanceId ||
      typeof boot.csrfToken !== 'string' || !/^[a-f0-9]{64}$/.test(boot.csrfToken) ||
      !offsetMatches(boot.appOffsetTrial, trial) || !Array.isArray(boot.orders)) return false;
  const order = byId(boot.orders, trial.orderId);
  return cloudOrder(order) && order.mode === 'ELECTRONIC' && order.revision === 1 &&
    order.totals?.receivableCents === 840 && lastCloudAttempt(order, boot)?.id === trial.attemptId;
}
function offsetVisible(id) {
  return !document.hidden && document.visibilityState === 'visible' && route === 'orders' && detailOrderId === id;
}
async function sendOffsetOnce(trial, original, permission) {
  if (!permission?.valid()) return;
  const { orderId, attemptId } = trial;
  const view = electronicView;
  const generation = bootstrapGeneration;
  const current = () => data === original && view === electronicView && generation === bootstrapGeneration &&
    offsetVisible(orderId) && !pending && validOffsetBinding(data, trial) && data.appOffsetTrial.state === 'READY';
  if (busy || offsetStopped(orderId) || offsetFailedChecks.has(original) || !current()) return;
  busy = true;
  setMutationDisabled(true);
  clearMessage();
  const sameOrigin = { mode: 'same-origin', redirect: 'error', cache: 'no-store' };
  let sent = false;
  try {
    const fresh = await request('/api/bootstrap', sameOrigin);
    if (!current() || !validOffsetBinding(fresh, trial) || fresh.csrfToken !== original.csrfToken ||
        fresh.appOffsetTrial.state !== 'READY' || offsetStopped(orderId)) {
      offsetFailedChecks.add(original);
      return;
    }
    const printCommand = { action: 'CALIBRATE_ONCE', trialId: offsetTrialId, orderId,
      expectedRevision: 1, attemptId, operationId: operationId(), cloudConsent: 'TEST_OFFSET_ONCE' };
    if (!permission.valid()) return;
    permission.finish();
    stopOffset(orderId);
    sent = true;
    const reply = await request('/api/app/sales', { ...sameOrigin, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': fresh.csrfToken },
      body: JSON.stringify({ printCommand }) });
    if (current() && offsetMatches(reply, trial) && reply.state !== 'READY') {
      data.appOffsetTrial = reply;
    }
  } catch (error) {
    if (sent && current() && error?.known && error.status===409 &&
        ['OFFSET_CHECK_REQUIRED','OFFSET_NOT_SENT'].includes(error.code)) {
      try {
        sessionStorage.removeItem(offsetStopKey(orderId));
        offsetStops.delete(orderId);
      } catch { /* Retain the stop flag if session storage is unavailable. */ }
      const why=error.code==='OFFSET_CHECK_REQUIRED' ? '就绪检查已失效。' :
        (typeof error.checkReason==='string' && Object.hasOwn(checkHints,error.checkReason) &&
          error.checkReason!=='READY' ? checkHints[error.checkReason] : '未能确认打印机就绪。');
      offsetCheckFailures.set(original,'复查未通过，样张没有发送。'+why);
    }
    if (!sent) offsetFailedChecks.add(original);
    // Once sent, even an incomplete response leaves the stop flag in force.
  } finally {
    busy = false;
    setMutationDisabled(false);
    if (route === 'orders' && detailOrderId === orderId) render();
  }
}
function renderOffsetTrial(order) {
  const original = data;
  const trial = original.appOffsetTrial;
  const held = offsetStopped(order.id);
  if (trial?.orderId !== order.id && !held) return null;
  const valid = trial?.orderId === order.id && validOffsetBinding(original, trial);
  const state = valid ? trial.state : null;
  const failed = offsetFailedChecks.has(original);
  const ready = state === 'READY' && !failed && !held;
  const note = ready && offsetCheckFailures.has(original)
    ? offsetCheckFailures.get(original) : !valid || failed ? '当前授权或原单未核实。请只刷新原单，不要补打。'
    : held && state === 'READY' ? offsetNotes.UNKNOWN : offsetNotes[state];
  const refreshOnly = () => {
    if (!busy && offsetVisible(order.id)) document.querySelector('#refresh-button').click();
  };
  const showCheck = permission => {
    if (!ready || busy || pending || data !== original || !offsetVisible(order.id) || offsetStopped(order.id)) return;
    const frozen = { ...trial };
    return cloudDialog({ title: '确认校准试印', printing: true,
      context: order.customerName + ' · 原单 ¥8.40。独立校准样张仅此一次，不计销。无回执只查原单，不要重发。',
      check: '已按方向装纸，白灯常亮、无警告、无人使用，确认只试印 1 份校准样张',
      label: '确认试印 1 份', proceed: () => sendOffsetOnce(frozen, original, permission) });
  };
  const panel = h('section', { class: 'cloud-print', 'aria-label': '原单校准样张' },
    h('strong', {}, '校准样张 · 原单不重复计销'), h('p', { role: 'status' }, note),
    h('div', { class: 'cloud-buttons' }, button('只读刷新原单',refreshOnly,'secondary',{'data-mutation':''})));
  if (ready) renderReadySteps(order,panel,showCheck);
  return panel;
}

// W49E local rehearsal. The calibration receipt and ordinary queue are independent.
// The only navigation handoff uses the verified order id, never a price or a name.
const trialLabels = Object.freeze({
  READY: '校准复测 · 请先检查',
  CHECKING: '校准样张 · 正在检查',
  SUBMITTING: '校准样张 · 提交中',
  ACCEPTED: '校准样张 · 已受理，待看纸',
  BLOCKED: '校准样张 · 未发送',
  UNKNOWN: '校准样张 · 结果待核对',
  REJECTED: '校准样张 · 未受理',
  LOCKED: '校准样张 · 已锁定'
});

function trialKnown() {
  const trial = data?.appOffsetTrial;
  return Boolean(trial && validOffsetBinding(data, trial));
}
function trialSummary() {
  if (!trialKnown()) return '校准状态暂时无法核对。普通打印和补打已暂停。';
  const target = byId(data.orders, data.appOffsetTrial.orderId);
  return '8.40 元原单' + trialLabels[trialState(target)] + '。普通打印暂停。';
}

function trialState(order) {
  const trial = data?.appOffsetTrial;
  if (trial?.orderId !== order.id) return null;
  if (!validOffsetBinding(data, trial) || !Object.hasOwn(trialLabels, trial.state)) return 'LOCKED';
  if (trial.state === 'READY') {
    if (offsetStopped(order.id)) return 'UNKNOWN';
    if (offsetFailedChecks.has(data)) return 'LOCKED';
  }
  return trial.state;
}

function openTrialCard() {
  const boot = data;
  const trial = boot?.appOffsetTrial;
  if (!trial || !validOffsetBinding(boot, trial)) return null;
  const target = byId(boot.orders, trial.orderId);
  return button('查看 8.40 元校准单', () => {
    if (busy || data !== boot || trial !== boot.appOffsetTrial || !validOffsetBinding(boot, trial)) return;
    openOrder(target);
  }, 'secondary full-width');
}

function regularStatus(order) {
  const a = lastCloudAttempt(order);
  if (!a) return '普通单 · 无打印记录';
  if (!cloudReceipt(a, order.id, order.revision)) return '普通单 · 记录待核对';
  if (a.status === 'SPOOLER_ACCEPTED') return '普通单 · 历史队列已受理';
  return '普通单 · ' + printStatusText(a.status);
}

function renderCloudPrint(order) {
  if (!canCloudPrint() || !cloudOrder(order)) return null;
  if (!trialKnown()) {
    return h('section', { class: 'cloud-print', 'aria-label': '打印记录待核对' },
      h('strong', {}, '校准状态暂时无法核对'),
      h('p', { role: 'status' }, '请刷新原单。普通打印和补打已暂停。'));
  }
  const panel = data.appOffsetTrial?.orderId === order.id ? renderOffsetTrial(order) : null;
  if (panel) {
    // Explicitly name the two different receipts. Never present a past acceptance
    // as confirmation that the current sample reached the printer.
    panel.querySelector('strong').textContent = trialLabels[trialState(order)] || trialLabels.LOCKED;
    panel.append(h('p', { class: 'helper' }, '原单打印记录单独保留。上次补打的受理记录只对应旧稿。'));
    return panel;
  }
  return h('section', { class: 'cloud-print', 'aria-label': '普通订单打印记录' },
    h('strong', {}, regularStatus(order)),
    h('p', { role: 'status' }, '本单使用原版排版，不参与校准。普通打印和补打已暂停。'),
    openTrialCard());
}

// The old app used the same pending key for two unrelated operations. Only
// detach a validated print-only envelope. Never detach a sale, even PAPER.
function archivedPrintRequest(item) {
  if (!canCloudPrint() || item?.path !== cloudCommands ||
      item.cloudWorkspace !== recognitionTrialScope()?.workspaceId ||
      Object.keys(item).some(k => !['cloudWorkspace','path','payload','successMessage'].includes(k)) ||
      ('successMessage' in item && typeof item.successMessage !== 'string')) return null;
  const p = item.payload;
  const uuid = x => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
  if (!p || !['PRINT','REPRINT','QUERY','PAPER'].includes(p.action) ||
      !uuid(p.operationId) || !uuid(p.orderId) || !Number.isSafeInteger(p.expectedRevision) ||
      p.expectedRevision < 1 || !Array.isArray(data.orders)) return null;
  const orders = data.orders.filter(o => o.id === p.orderId);
  if (orders.length !== 1 || !cloudOrder(orders[0]) || orders[0].revision !== p.expectedRevision) return null;
  const fields = ['action','operationId','orderId','expectedRevision'];
  if (p.action !== 'PRINT') {
    const found = data.printAttempts.filter(a => a.id === p.attemptId);
    if (!uuid(p.attemptId) || found.length !== 1 || !cloudReceipt(found[0], p.orderId, p.expectedRevision)) return null;
    fields.push('attemptId');
  }
  if (p.action === 'PRINT' || p.action === 'REPRINT') {
    if (p.cloudConsent !== paperConsent) return null;
    fields.push('cloudConsent');
  }
  if (p.action === 'PAPER') {
    if (typeof p.printed !== 'boolean') return null;
    fields.push('printed');
    if (!p.printed) {
      if (p.queueChecked !== true) return null;
      fields.push('queueChecked');
    }
  }
  if (Object.keys(p).length !== fields.length || !fields.every(k => Object.hasOwn(p,k))) return null;
  return p;
}

// Keep the exact original bytes in this tab only. On a quota error, concurrent
// change or conflicting archive, leave the original guard in place.
let previousPrint = null;
function separatePrintHistory() {
  previousPrint = null;
  if (!canCloudPrint() || !Array.isArray(data.orders)) return;
  try {
    const key = 'yunjoo.print-history.' + recognitionTrialScope().workspaceId;
    const stored = sessionStorage.getItem(key);
    if (stored !== null) previousPrint = archivedPrintRequest(JSON.parse(stored));
    // An electronic save reloads this scope while still busy. Revalidate and
    // show existing history, but never move an in-flight cache entry.
    if (busy || !pending || !archivedPrintRequest(pending)) return;
    const raw = sessionStorage.getItem('yunjoo.pending');
    if (!raw || raw.length > 4096 || JSON.stringify(JSON.parse(raw)) !== JSON.stringify(pending) ||
        (stored !== null && stored !== raw)) return;
    if (stored === null) sessionStorage.setItem(key, raw);
    if (sessionStorage.getItem(key) !== raw || sessionStorage.getItem('yunjoo.pending') !== raw) return;
    sessionStorage.removeItem('yunjoo.pending');
    if (sessionStorage.getItem('yunjoo.pending') !== null) return;
    previousPrint = pending.payload;
    pending = null;
  } catch { /* Storage denied or unreadable. Never retry a print from this cache. */ }
}

// One check belongs to the panel that requested it. Discard the checkbox if
// the phone leaves this view. A delayed timer must never extend the window.
function offerCalibration({panel, check, note, confirm, current, boot}) {
  const duration = 110000;
  const until = performance.now() + duration;
  const wallUntil = Date.now() + duration;
  const view = electronicView;
  const generation = bootstrapGeneration;
  const prompt = panel.querySelector('p');
  const title = panel.querySelector('strong');
  const expired = '就绪检查已过期，尚未送印。请重新检查。';
  let closeDialog, finished = false;

  function finish() {
    finished = true;
    clearTimeout(timer);
    window.removeEventListener('pagehide', expire);
    document.removeEventListener('visibilitychange', onVisibility);
    closeDialog?.();
  }
  function expire() {
    if (finished) return;
    finish();
    if (!print.isConnected || data !== boot) return;
    print.replaceWith(check);
    // The initial request disabled this button, then it was off-DOM when
    // the rest of the controls recovered. Reapply the current page policy.
    setMutationDisabled(busy);
    title.textContent = '校准复测 · 请先检查';
    prompt.textContent = expired;
    note.textContent = '只读取设备和队列状态，不派单，不计销。';
    offsetCheckFailures.set(boot, expired);
  }
  function onVisibility() {
    if (document.hidden) expire();
  }
  function valid() {
    if (finished) return false;
    if (!current() || pending || view !== electronicView || generation !== bootstrapGeneration ||
        !print.isConnected || performance.now() >= until || Date.now() >= wallUntil) {
      expire();
      return false;
    }
    return true;
  }
  const print = button('校准试印 1 份', () => {
    if (busy || !valid()) return;
    const dismiss = confirm({valid, finish});
    if (dismiss) closeDialog = dismiss;
  }, 'full-width', {'data-mutation':''});
  const timer = setTimeout(expire, duration);
  window.addEventListener('pagehide', expire);
  document.addEventListener('visibilitychange', onVisibility);
  offsetCheckFailures.delete(boot);
  title.textContent = '校准复测 · 等待确认';
  prompt.textContent = '上次校准未发送。本次打印前还会复查。';
  note.textContent = '打印机刚才空闲。尚未送印，请在 110 秒内核对纸张和方向并确认。';
  check.replaceWith(print);
}

// No background, retry or cached permission. The phone can ask for one
// diagnostic only while looking at the original consumed calibration.
const checkHints=Object.freeze({
  READY:'刚才检查时打印机空闲。没有发送样张，纸张尺寸和套打位置仍需实纸确认。',
  TIMEOUT:'查询超时，未能确认状态。',OFF_NETWORK:'未能连接云打印服务。',BAD_HTTP:'云打印服务没有正常响应。',THROTTLED:'云打印查询频繁，请稍后检查。',BAD_FORMAT:'云打印返回内容无法核实。',DECLINED:'云打印服务未确认此次查询。',NO_STATUS:'云盒未返回可核实的状态数据。',
  OFFLINE:'云盒离线。请核对电源和店内网络。', BUSY:'打印机或队列正在忙，请先等现有任务结束。',
  NOT_READY:'打印机未就绪。请查看机身指示灯。', UNCONFIRMED:'USB1 尚未确认可用，请核对连接和占用。',
  HISTORY_UNCLEAR:'未能确认已有任务全部结束。', DEVICE_MISMATCH:'云盒或固件与试点不符。',
  WRONG_PRINTER:'USB1 打印机或驱动与佳能 iP110 不符。', USB_MISSING:'USB1 未识别到唯一打印机。',
  ACCESS:'云盒接口权限暂时不可用。', DRIVER_UNVERIFIED:'驱动无法确认单份、单面和方向。',
  JAM:'打印机报告卡纸。', COVER:'打印机报告机盖未合好。', PAPER:'打印机报告缺纸。',
  INK:'打印机报告缺墨。', PAUSED:'打印机报告已暂停。',
  FLAGS_UNCLEAR:'打印机状态标志不完整，无法确认空闲。', STATUS_UNCLEAR:'机身状态码未确认就绪。',
  MESSAGE_UNCLEAR:'机身状态说明未确认就绪。', UNAVAILABLE:'暂时无法核实设备状态。'
});
const checkStages=Object.freeze({START:'连接',DEVICE:'云盒',USB1:'USB1',DRIVER:'驱动',HISTORY:'任务队列',STATUS:'打印机'});
let lastManualCheck=0;
function renderReadySteps(order, panel, confirm) {
  const boot=data;
  const trial=boot.appOffsetTrial;
  if (boot.appUsbReadOnly!==true || !validOffsetBinding(boot,trial) ||
      trial.state!=='READY' || trial.orderId!==order.id) return;
  const note=h('p',{role:'status','aria-live':'polite'},'只读取设备和队列状态，不派单，不计销。');
  const current=()=>data===boot && offsetVisible(order.id) && panel.isConnected &&
    trial===data.appOffsetTrial && trial.state==='READY' && validOffsetBinding(data,trial);
  const check=button('只查打印机状态',async()=>{
    if (busy || pending || !current()) return;
    if (lastManualCheck && performance.now()-lastManualCheck<30000) {
      note.textContent='距上次检查不足 30 秒，没有重复查询。'; return;
    }
    busy=true;
    setMutationDisabled(true);
    note.textContent='正在检查云盒和打印机，不会送印…';
    try {
      const csrf=await currentElectronicCsrf();
      if (!current() || pending || csrf!==boot.csrfToken) throw Error();
      lastManualCheck=performance.now();
      const result=await request('/api/app/sales',{
        method:'POST',mode:'same-origin',redirect:'error',cache:'no-store',
        headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},
        body:JSON.stringify({printCommand:{action:'CHECK_USB1',trialId:trial.id,
          orderId:trial.orderId,attemptId:trial.attemptId,expectedRevision:1}})});
      if (!current()) return;
      if (result?.kind!=='USB1_CHECK_ONLY' || Object.keys(result).length!==4 ||
          typeof result.stage!=='string' || typeof result.reason!=='string' ||
          !Object.hasOwn(checkStages,result.stage) || !Object.hasOwn(checkHints,result.reason) ||
          result.reads!==Object.keys(checkStages).indexOf(result.stage) ||
          (result.reason==='READY' && (result.stage!=='STATUS' || result.reads!==5))) throw Error();
      if (result.reason==='READY') {
        offerCalibration({panel, check, note, confirm, current, boot});
      } else note.textContent=checkStages[result.stage]+' · '+checkHints[result.reason]+' 本次未发送。';
    } catch {
      if (current()) note.textContent='本次无法核实状态，没有发起打印。请先刷新原单。';
    } finally {
      busy=false;
      setMutationDisabled(false);
      if (!current() && panel.isConnected) note.textContent='页面已变化，检查结果未采用。';
    }
  },'full-width',{'data-mutation':''});
  const refresh=panel.querySelector('.cloud-buttons');
  refresh.style.marginTop='10px';
  refresh.before(check,note);
}

async function currentElectronicCsrf(cloud = null) {
  const original = cloud && billFingerprint();
  const before = recognitionTrialScope();
  const epoch = electronicView;
  const pageRoute = route;
  const draft = bill;
  const fail = () => { throw new Error('当前页面核验未通过，操作未发送。请在工作台刷新后重试。'); };
  if (!canReviewElectronic() || !before || document.hidden) fail();
  let boot;
  try {
    boot = await request('/api/bootstrap', { mode: 'same-origin', redirect: 'error', cache: 'no-store' });
  } catch {
    fail();
  }
  if (document.hidden || epoch !== electronicView || pageRoute !== route || draft !== bill ||
      !canReviewElectronic() || recognitionTrialScope()?.workspaceId !== before.workspaceId ||
      boot?.mode !== 'FIRST_DEVICE_TEST' || boot.workflow !== 'APP_DIRECT' ||
      boot.appElectronicReview !== true || boot.appRecognitionReview?.supported !== true ||
      boot.appRecognitionReview?.scope !== 'TEST_ONLY' || boot.appIntegratedTrial || boot.appPaperPreview ||
      boot.customerCloud?.enabled !== false || boot.testWorkbench ||
      boot.appRecognitionTrial?.cloudInstanceId !== before.cloudInstanceId ||
      boot.appRecognitionTrial?.workspaceId !== before.workspaceId ||
      typeof boot.csrfToken !== 'string' || !/^[a-f0-9]{64}$/.test(boot.csrfToken)) fail();
  if (cloud && (original !== billFingerprint() || !checkCloudSession(boot, cloud))) fail();
  return boot.csrfToken;
}

let route = 'home';
let detailOrderId = null;
let busy = false;
let priceEditor = null;
let bill = null;
let orderFilter = 'ALL';
let orderSearch = '';
let masterEditor = null;
const orderQuery = { customerId: '', from: '', to: '', rows: null, loading: false, error: null, generation: 0 };
const todayInShanghai = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const statsQuery = { period: 'day', date: todayInShanghai(), result: null, loading: false, error: null, generation: 0 };
let reviewGeneration = 0;
let loadingReviewJobId = null;
const printQuery = { loaded: false, loading: false, error: null, generation: 0 };
const diagnosticQuery = { result: null, loading: false, error: null, stale: false, generation: 0 };
let pending = null;
try { pending = JSON.parse(sessionStorage.getItem('yunjoo.pending') || 'null'); } catch { pending = { unreadable: true }; }

const trialDraftKey = 'yunjoo.integrated-trial-draft';
function trialDraftScope() {
  const scope = data?.appIntegratedTrial;
  return data?.mode === 'FIRST_DEVICE_TEST' && !isCustomerCloud() && scope?.cloudInstanceId === 'synthetic-first-device'
    && typeof scope.workspaceId === 'string' && /^first-device-[a-f0-9]{20}$/.test(scope.workspaceId) ? scope.workspaceId : null;
}
function clearTrialDraft() { try { sessionStorage.removeItem(trialDraftKey); } catch { /* Storage can be unavailable. */ } }
function saveTrialDraft() {
  if (!trialDraftScope() || route !== 'create' || !bill || pending || bill.correction || bill.sourceJobId) { clearTrialDraft(); return; }
  const string = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
  const draft = { scope: trialDraftScope(), type: bill.type, mode: bill.mode, customerId: string(bill.customerId, 200),
    credit: string(bill.credit, 30), waiver: string(bill.waiver, 30), note: string(bill.note, 2000),
    items: bill.items.slice(0, 100).map(row => ({ skuId: string(row.skuId, 200), unit: string(row.unit, 10), quantity: string(row.quantity, 30),
      price: string(row.price, 30), manualPrice: row.manualPrice === true, zeroConfirmed: row.zeroConfirmed === true })) };
  try { sessionStorage.setItem(trialDraftKey, JSON.stringify(draft)); } catch { /* Keep the live form if storage is full. */ }
}
async function restoreTrialDraft() {
  if (pending || route !== 'create' || bill || !trialDraftScope()) { clearTrialDraft(); return; }
  let draft;
  try { const raw = sessionStorage.getItem(trialDraftKey); if (!raw || raw.length > 100000) { clearTrialDraft(); return; } draft = JSON.parse(raw); } catch { clearTrialDraft(); return; }
  clearTrialDraft();
  const str = (v, max) => typeof v === 'string' && v.length <= max;
  if (draft?.scope !== trialDraftScope() || !['SALE', 'RETURN'].includes(draft.type) || !['ELECTRONIC', 'PAPER'].includes(draft.mode)
    || !str(draft.customerId, 200) || !str(draft.note, 2000) || !str(draft.credit, 30) || !str(draft.waiver, 30)
    || !Array.isArray(draft.items) || !draft.items.length || draft.items.length > 100
    || !draft.items.every(row => row && str(row.skuId, 200) && str(row.unit, 10) && str(row.quantity, 30) && str(row.price, 30))) return;
  const restored = newBill();
  Object.assign(restored, { type: draft.type, mode: draft.type === 'RETURN' ? 'ELECTRONIC' : draft.mode, customerId: byId(data.customers, draft.customerId)?.id ?? '',
    note: draft.note, credit: draft.credit, waiver: draft.waiver,
    items: draft.items.map(row => ({ key: operationId(), skuId: byId(data.products, row.skuId)?.id ?? '', unit: row.unit, quantity: row.quantity, price: row.price,
      manualPrice: draft.type === 'SALE' && row.manualPrice === true, zeroConfirmed: draft.type === 'SALE' && row.zeroConfirmed === true,
      quote: null, quoteLoading: true, packagingConfirmed: false })) });
  bill = restored;
  await Promise.all(restored.items.map(row => quoteBillLine(row, restored.type === 'RETURN' || !row.manualPrice)));
  if (bill !== restored || pending || route !== 'create') return;
  restored.items.forEach(row => { row.quoteLoading = false; });
  saveTrialDraft();
  showMessage('已恢复本标签页试点草稿，请重新核对当前价格和可退数量。录音及识别纠错关联未保留，需要重新录制或识别并采用；未自动提交。');
}

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  const { on, ...rest } = attrs;
  for (const child of children.flat(Infinity)) {
    if (child != null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  for (const [key, value] of Object.entries(rest)) {
    if (value == null) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key in node && !key.startsWith('aria-') && key !== 'role') node[key] = value;
    else node.setAttribute(key, String(value));
  }
  for (const [name, handler] of Object.entries(on ?? {})) node.addEventListener(name, handler);
  return node;
}
function icon(name, size = 21) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(key, value);
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', iconPaths[name] ?? iconPaths.orders); svg.append(path); return svg;
}
function button(text, action, kind = '', attrs = {}) { return h('button', { type: 'button', class: `btn ${kind}`, on: { click: action }, ...attrs }, text); }
function link(text, href, className = '') { return h('a', { href, class: className }, text); }
function badge(text, kind = '') { return h('span', { class: `badge ${kind}` }, text); }
function notice(text, kind = '') { return h('div', { class: `notice ${kind}` }, text); }
function field(label, control, helper, className = '') { return h('label', { class: `field ${className}` }, h('span', {}, label), control, helper ? h('span', { class: 'helper' }, helper) : null); }
function select(rows, value, onChange, attrs = {}) {
  return h('select', { value: value ?? '', on: { change: onChange }, ...attrs }, rows.map(row => h('option', { value: row.value }, row.label)));
}
function pageHeading(title, subtitle, action) {
  title = testLabel(title);
  if (presentation?.pageHeading) return presentation.pageHeading({ title, subtitle, action }, ui);
  return h('div', { class: 'heading' }, h('div', {}, h('div', { class: 'eyebrow' }, 'YUN JIU ZHANG / STORE'), h('h1', {}, title), h('p', {}, subtitle)), action);
}
function card(title, subtitle, body, action) {
  return h('section', { class: 'card' }, h('div', { class: 'card-header' }, h('div', {}, h('h2', {}, title), subtitle ? h('p', {}, subtitle) : null), action), body);
}
function empty(text, name = 'orders') { return h('div', { class: 'empty-state' }, h('div', { class: 'empty-icon' }, icon(name)), text); }
function showMessage(text, error = false) {
  const message = document.querySelector('#message');
  message.textContent = text; message.className = `message${error ? ' error' : ''}`; message.hidden = false;
}
function clearMessage() { document.querySelector('#message').hidden = true; }
function directSubmissionMessage(submission) {
  if (testPdfOnly()) return ({ ELECTRONIC_SAVED: '测试电子单已保存，仅计入本测试空间，不写云成交。', PRINT_PREPARED: '测试单已保存，测试PDF与任务已准备；不会提交真实设备或打印机。', PRINT_PREPARATION_FAILED: '测试单已保存，测试PDF待准备；请在本单继续准备，不要重复开单。', ORDER_CHANGED: '测试单已更正，请核对当前版本；没有自动准备更正版本的任务。' })[submission?.status] ?? '请核对测试单与本地测试任务。';
  if (submission?.status === 'PRINT_PREPARED' && typeof submission.message === 'string' && submission.message.trim()) return submission.message;
  return ({
    ELECTRONIC_SAVED: '电子单已保存，已计销一次；不会自动打印。',
    PRINT_PREPARED: '销售已保存，PDF和1份打印任务已准备；设备提交与实际出纸仍待确认。',
    PRINT_PREPARATION_FAILED: '销售已保存并计销一次，打印待准备。请在此单继续准备打印，不要重新开销售单。',
    ORDER_CHANGED: '该销售单已被更正，请核对当前版本；没有自动为更正版本准备打印。',
  })[submission?.status] ?? '销售结果已返回，请核对本单详情。';
}
function directSubmissionAttention(submission) {
  if (isPaperPreview() && submission?.status === 'PRINT_PREPARED' && submission.code === 'CALIBRATION_REQUIRED') return false;
  return ['PRINT_PREPARATION_FAILED', 'ORDER_CHANGED'].includes(submission?.status) ||
    ['CALIBRATION_REQUIRED', 'PRINT_UNCERTAIN', 'PRINT_PAPER_NOT_PRINTED', 'PRINT_FAILED_BEFORE_SPOOL', 'PRINT_SUBMIT_INTENT'].includes(submission?.code);
}
function validAppRecognitionRef(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 2 &&
    ['id', 'version'].every(key => Object.hasOwn(value, key) && typeof value[key] === 'string' && value[key].trim().length > 0);
}
function validDirectSaleResult(order, input) {
  if (isPaperPreview() && order?.testOnly !== true) return false;
  if (isTestWorkbench() && (order?.testOnly !== true || order.testWorkspaceId !== data.testWorkbench.workspaceId || order.sourceCloudInstanceId !== data.testWorkbench.cloudInstanceId)) return false;
  const requestedRecognition = Object.hasOwn(input ?? {}, 'appRecognition');
  if (requestedRecognition !== Object.hasOwn(order ?? {}, 'appRecognition') || requestedRecognition &&
    (!validAppRecognitionRef(input.appRecognition) || !validAppRecognitionRef(order.appRecognition) ||
      order.appRecognition.id !== input.appRecognition.id || order.appRecognition.version !== input.appRecognition.version)) return false;
  const text = value => typeof value === 'string' && value.trim().length > 0;
  const cents = value => Number.isSafeInteger(value) && value >= 0;
  const submission = order?.directSubmission;
  if (order?.type !== 'SALE' || !text(order.id) || !Number.isSafeInteger(order.revision) || order.revision < 1 ||
    !['ELECTRONIC', 'PAPER'].includes(order.mode) || !text(order.customerId) || !text(order.customerName) ||
    typeof order.createdAt !== 'string' || !Number.isFinite(new Date(order.createdAt).valueOf()) ||
    !Array.isArray(order.items) || !order.items.length || !order.items.every(row => row && text(row.skuId) &&
      text(row.productName) && text(row.unit) && Number.isSafeInteger(row.quantity) && row.quantity > 0 &&
      cents(row.priceCents) && cents(row.lineAmountCents)) || !order.totals ||
    !['goodsCents', 'creditCents', 'waiverCents', 'receivableCents'].every(key => cents(order.totals[key])) ||
    !directSubmissionStatuses.has(submission?.status) || !text(submission.message)) return false;
  if (order.mode === 'ELECTRONIC' && (!text(order.document?.id) || order.document.mimeType !== 'image/png')) return false;
  // A later correction can change the displayed customer and rows. Only that
  // explicit response may differ from the immutable original sale request.
  if (submission.status === 'ORDER_CHANGED') return order.revision > 1 && submission.code === 'ORDER_VERSION_CONFLICT';
  if (order.revision !== 1 || order.mode !== input?.mode || order.customerId !== input.customerId ||
    !Array.isArray(input.items) || order.items.length !== input.items.length ||
    !order.items.every((row, index) => ['skuId', 'unit', 'quantity', 'priceCents'].every(key => row[key] === input.items[index]?.[key])) ||
    order.totals.creditCents !== (input.creditCents ?? 0) || order.totals.waiverCents !== (input.waiverCents ?? 0)) return false;
  if (submission.status === 'ELECTRONIC_SAVED') return order.mode === 'ELECTRONIC';
  if (order.mode !== 'PAPER' || !text(submission.code)) return false;
  if (submission.status === 'PRINT_PREPARATION_FAILED') return true;
  return submission.status === 'PRINT_PREPARED' && text(submission.printAttemptId) &&
    ['CALIBRATION_REQUIRED', 'PRINT_PENDING_DEVICE', 'PRINT_SUBMIT_INTENT', 'PRINT_SPOOLER_ACCEPTED',
      'PRINT_UNCERTAIN', 'PRINT_PAPER_CONFIRMED', 'PRINT_PAPER_NOT_PRINTED', 'PRINT_FAILED_BEFORE_SPOOL'].includes(submission.code);
}
function persistPending(value) {
  pending = value;
  if (value) sessionStorage.setItem('yunjoo.pending', JSON.stringify(value)); else sessionStorage.removeItem('yunjoo.pending');
  renderPending();
}
function renderPending() {
  const banner = document.querySelector('#pending-banner'); banner.replaceChildren(); banner.hidden = !pending;
  if (!pending) {
    if (previousPrint && canCloudPrint()) {
      banner.hidden = false;
      const kind = {PRINT:'打印',REPRINT:'补打',QUERY:'查询',PAPER:'验纸'}[previousPrint.action];
      banner.append(h('details', {}, h('summary', {}, '旧' + kind + '请求已保留，不会再次提交。'),
        h('div', {}, '可继续开电子单。请在原订单核对打印记录。编号末八位 ' + previousPrint.operationId.slice(-8))));
    }
    return;
  }
  if (pending.unreadable || typeof pending.path !== 'string') {
    banner.append('上次提交记录暂时无法读取。请先核对订单，不要重复开单。');
    return;
  }
  if (cloudRequest(pending)) {
    banner.append(pending.path === '/api/app/sales'
      ? '原纸质开单结果待核对。为防重复计销，已保留原请求，不会再次提交。'
      : '旧打印请求尚未核实。已保留原记录，不会再次提交。');
    return;
  }
  const sourceRequest = pending.path?.startsWith('/api/source-pairing/');
  const customerRequest = cloudCustomers.isMutation(pending);
  const explanation = pending.path === '/api/source-pairing/issue'
    ? '保留了本次版本参数。若服务端已生成，旧验证内容不能取回；核对状态后需要重新生成。'
    : sourceRequest ? '保留了原请求。请先核对这次来源操作结果，再继续管理转单许可。' : customerRequest ? '已保留云客户原填写和操作ID；重试只核对同一次保存，不会改存本机或重复新增客户。' : '保留了原请求。重试会核对同一笔操作，不会另开一单。';
  banner.append(h('div', {}, h('strong', {}, sourceRequest ? '这次转单来源操作结果待确认' : '这次提交结果待确认'), h('div', {}, explanation)), button('查询 / 重试原请求', () => retryPending(), 'secondary small', { disabled: busy }));
}
async function request(path, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(),
    path==='/api/app/sales' && options.body?.includes?.('"CALIBRATE_ONCE"') ? 35000 : 20000);
  try {
    const response = await fetch(path, { credentials: 'same-origin', ...options, signal: controller.signal });
    let result;
    try { result = await response.json(); } catch { const error = new Error('服务暂未返回可核对的结果，请重试原请求。'); error.unknown = true; throw error; }
    if (!response.ok || result.ok !== true) {
      const error = new Error(result.error?.message || '操作未完成，请重新核对。');
      error.code = result.error?.code;
      if (error.code==='OFFSET_NOT_SENT') error.checkReason=result.error?.details?.reason;
      error.known = result.ok === false; error.status = response.status; throw error;
    }
    return result.data;
  } catch (error) {
    if (!error.known) error.unknown = true;
    throw error;
  } finally { clearTimeout(timer); }
}
async function refresh(renderPage = true) {
  const generation = ++bootstrapGeneration;
  const requestedRoute = route;
  const firstLoad = data === null;
  const result = await request('/api/bootstrap');
  if (generation !== bootstrapGeneration) return data;
  data = result;
  document.body.dataset.workflow = isLegacyWorkflow() ? 'LEGACY_WECOM' : 'APP_DIRECT';
  document.body.dataset.customerScope = isTestWorkbench() ? 'REAL_CUSTOMER_SOURCE_TEST' : isCustomerCloud() ? 'CUSTOMER_DATA_ONLY' : 'LOCAL_BUSINESS';
  document.body.dataset.testWorkspaceId = isTestWorkbench() ? data.testWorkbench.workspaceId : '';
  for (const name of ['customers', 'products', 'orders', 'batches', 'jobs', 'printAttempts', 'devices']) data[name] ??= [];
  if (firstLoad || !availableRoutes()[route]) {
    const requested = location.hash.slice(1);
    route = availableRoutes()[requested] ? requested : 'home';
    if (location.hash !== `#${route}`) history.replaceState(null, '', `#${route}`);
  }
  document.querySelector('#environment-note').textContent = canCloudPrint() ? '合成试点 · 校准样张单独记录' : canReviewElectronic() ? '合成试点 · 核对后保存电子单' : recognitionTrialScope() ? '合成试点 · 文字和语音候选' : isElectronicOnlyPhone() ? '合成试点 · 手工电子开单' : data.appIntegratedTrial ? '手机整版联调 · 合成数据 · 仅生成测试PDF' : isPaperPreview() ? '纸质开单演练 · 合成数据 · 仅生成测试PDF' : isTestWorkbench() ? '真实客户测试工作台 · 订单/价格/包装仅存本测试空间；云客户维护仍写云库，纸质仅准备' : isCustomerCloud() ? '客户模块测试 · 当前窗口只查询和保存云客户资料；开单、订单和打印请使用原业务窗口' : '本地开发版 · 合成样例数据，设备尚未接入';
  separatePrintHistory();
  if (firstLoad) await restoreTrialDraft();
  if (renderPage && (firstLoad || route === requestedRoute)) {
    if (route === 'home') { statsQuery.result = null; statsQuery.error = null; statsQuery.loading = false; statsQuery.generation += 1; }
    if (route === 'orders' && !detailOrderId) { orderQuery.rows = null; orderQuery.error = null; orderQuery.loading = false; orderQuery.generation += 1; }
    if (route === 'printing') { printQuery.loaded = false; printQuery.error = null; printQuery.loading = false; printQuery.generation += 1; }
    render();
  }
  return data;
}
async function mutate(path, payload, successMessage) {
  if (busy) return null;
  if (pending) { showMessage('上一笔提交结果还未确认，请先点击“查询 / 重试原请求”。', true); return null; }
  if (cloudRequest({ path, payload })) return null;
  persistPending({ path, payload: structuredClone(payload), successMessage });
  return sendPending(true);
}
async function retryPending() {
  if (!busy && pending) return cloudRequest(pending) ? retryCloud(pending) : sendPending();
}
async function sendPending(firstSend = false) {
  if (!pending || busy || pending.unreadable || cloudRequest(pending)) return null;
  busy = true; setMutationDisabled(true); renderPending(); clearMessage();
  const attempt = pending;
  const sourceRequest = attempt.path.startsWith('/api/source-pairing/');
  const customerRequest = cloudCustomers.isMutation(attempt);
  const workbenchRequest = testWorkbench.isMutation(attempt);
  try {
    let token = data.csrfToken;
    const cloud = cloudRequest(attempt);
    if (cloud || canReviewElectronic() && attempt.path === '/api/app/sales') {
      try {
        token = await currentElectronicCsrf(cloud ? attempt : null);
      } catch (error) {
        if (cloud && (firstSend || error.cloudChanged)) {
          persistPending(null);
          showMessage(error.cloudChanged ? error.message : '当前页面或试点权限未能核验，本次未发送。请刷新原单后核对。', true);
          return null;
        }
        showMessage('未能核验当前页面，本次没有提交。原请求已保留，请刷新后用「查询 / 重试原请求」。', true);
        return null;
      }
      if (attempt !== pending || !busy) return null;
    }
    const command = cloud && attempt.path === cloudCommands;
    if (command && attempt.payload.action === 'QUERY') localQueries.set(attempt.payload.attemptId, performance.now() + 10000);
    const result = await request(command ? '/api/app/sales' : attempt.path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token }, body: JSON.stringify(command ? { printCommand: attempt.payload } : attempt.payload) });
    if (cloud && attempt.path === cloudCommands && !validCloudResult(attempt.payload, result)) {
      throw new Error('打印结果尚不能核对。');
    }
    if (attempt.path === '/api/app/sales' && !validDirectSaleResult(result, attempt.payload)) {
      const error = new Error('开单结果尚不能完整核对，请重试原请求。'); error.unknown = true; throw error;
    }
    if (customerRequest && !cloudCustomers.validSavedCustomer(attempt, result)) {
      const error = new Error('客户保存回执尚不能完整核对，请重试原请求。'); error.unknown = true; throw error;
    }
    if (customerRequest && !cloudCustomers.recordMutationSuccess(attempt, result)) {
      const error = new Error('客户保存回执暂未持久保留，请核对原请求。'); error.unknown = true; throw error;
    }
    if (workbenchRequest && !testWorkbench.validMutationResult(attempt, result)) {
      const error = new Error('测试资料保存回执不完整，请重试原请求。'); error.unknown = true; throw error;
    }
    if (isTestWorkbench() && !customerRequest && result?.type === 'SALE' && (result.testOnly !== true || result.testWorkspaceId !== data.testWorkbench.workspaceId || result.sourceCloudInstanceId !== data.testWorkbench.cloudInstanceId)) {
      const error = new Error('测试订单空间标识不符，请重试原请求。'); error.unknown = true; throw error;
    }
    persistPending(null);
    if (sourceRequest) await sourcePairing.onMutationSuccess(attempt, result);
    const customerOutcome = customerRequest ? await cloudCustomers.onMutationSuccess(attempt, result) : null;
    const workbenchOutcome = workbenchRequest ? testWorkbench.onMutationSuccess(attempt, result) : null;
    if (workbenchRequest) {
      data.testWorkbench = result.testWorkbench;
      if (result.product) data.products = [...data.products.filter(product => product.id !== result.product.id), result.product];
    }
    if (!customerRequest && (result?.type === 'SALE' || result?.type === 'RETURN')) {
      if (cloud && cloudReceipt(result.cloudAttempt, result.id, result.revision)) {
        data.printAttempts = [...data.printAttempts.filter(a => a.id !== result.cloudAttempt.id), result.cloudAttempt];
      }
      if (result.directSubmission) directSubmissionResults.set(result.id, { revision: result.revision, ...result.directSubmission });
      data.orders = [...data.orders.filter(order => order.id !== result.id), result];
      bill = null; navigate('orders', { detailId: result.id, replace: true, clear: false, renderPage: false });
    }
    if (attempt.path.startsWith('/api/prices/') && priceEditor && priceEditor.customerId === result.customerId && priceEditor.skuId === result.skuId && priceEditor.unit === result.unit) {
      priceEditor.quote = result;
      priceEditor.price = result.priceCents == null ? '' : (result.priceCents / 100).toFixed(2);
      priceEditor.loading = false;
    }
    if (!customerRequest && (attempt.path === '/api/customers' || attempt.path === '/api/products')) {
      const kind = attempt.path.endsWith('customers') ? 'customers' : 'products';
      if (result?.id) {
        data[kind] = [...data[kind].filter(item => item.id !== result.id), result];
        if (masterEditor?.kind === kind && masterEditor.id === (attempt.payload.id ?? null)) masterEditor = makeMasterEditor(kind, result);
      }
    }
    if (attempt.path.startsWith('/api/print-attempts') && result?.id) {
      data.printAttempts = [...data.printAttempts.filter(item => item.id !== result.id), result];
      if (result.documentId || result.document?.id) directSubmissionResults.delete(result.orderId);
    }
    orderQuery.rows = null; orderQuery.error = null; orderQuery.generation += 1; orderQuery.loading = false;
    statsQuery.result = null; statsQuery.error = null; statsQuery.generation += 1; statsQuery.loading = false;
    printQuery.loaded = false; printQuery.error = null; printQuery.generation += 1; printQuery.loading = false;
    let refreshFailed = false;
    try { await refresh(false); } catch { refreshFailed = true; }
    if (workbenchRequest) {
      if (bill) { bill.items.forEach(row => invalidateBillQuote(row, false)); await quoteAllBillLines(false); }
      if (priceEditor) await loadPrice(false);
    }
    if (!sourceRequest || route === 'sources') {
      const submission = result?.directSubmission;
      const partial = customerOutcome ? customerOutcome.attention : workbenchOutcome ? workbenchOutcome.attention : directSubmissionAttention(submission);
      const savedMessage = cloud && attempt.path === cloudCommands ? result.message :
        cloud && submission?.status === 'PRINT_PREPARATION_FAILED' ? '销售已保存。打印待准备，请在本单处理，不要重复开单。' :
        customerOutcome?.message || workbenchOutcome?.message || (submission ? directSubmissionMessage(submission) : testLabel(attempt.successMessage || '已保存。'));
      render();
      if (cloud && attempt.path === cloudCommands && !cloudTarget(attempt)) return result;
      if (isElectronicOnlyPhone() && route === 'orders' && detailOrderId === result?.id && submission) window.scrollTo({ top: 0 });
      showMessage(`${savedMessage}${refreshFailed ? ' 汇总数据暂未刷新，请稍后点击右上角刷新。' : ''}`, partial);
    }
    return result;
  } catch (error) {
    // A server error can happen after the sale transaction committed. Keep its
    // original request identity until a retry can return a complete receipt.
    const authorizationExpired = error.known && (error.status === 401 && error.code === 'APP_SESSION_REQUIRED'
      || error.status === 403 && error.code === 'CSRF_REQUIRED');
    if (authorizationExpired) {
      if (!sourceRequest || route === 'sources') showMessage(`${error.message} 这笔操作及原编号已保留；${error.code === 'APP_SESSION_REQUIRED' ? '请恢复本机授权并点击右上角刷新' : '请点击右上角刷新'}后，再重试原请求。`, true);
    } else if (error.known && !(error.status >= 500 && error.status < 600)) {
      persistPending(null);
      if (sourceRequest) await sourcePairing.onMutationFailure(attempt, error);
      if (customerRequest) cloudCustomers.onMutationFailure(attempt, error);
      if (!sourceRequest || route === 'sources') showMessage(error.message, true);
      if (['PRICE_VERSION_CONFLICT', 'RETURN_PRICE_VERSION_CONFLICT', 'ORDER_VERSION_CONFLICT', 'RETURN_OVER_LIMIT', 'RETURN_CUSTOMER_OVER_LIMIT', 'RETURN_QUANTITY_HISTORY_UNVERIFIABLE'].includes(error.code)) {
        if (bill?.type === 'RETURN') showMessage(`${error.message} 客户、商品和数量已保留；正在重读历史价与累计可退数量，请重新核对后提交。`, true);
        if (bill) bill.checked = false;
        if (bill?.type === 'SALE' || bill?.type === 'RETURN') await Promise.all(bill.items.map(row => {
          if (bill.type === 'RETURN') invalidateBillQuote(row, false);
          return quoteBillLine(row, bill.type === 'RETURN' || (!row.manualPrice && !bill.correction));
        }));
        if (priceEditor) await loadPrice();
      }
    } else if (!sourceRequest || route === 'sources') showMessage('网络中断或响应未知。这笔操作已保留，请用上方按钮重试原请求。', true);
    return null;
  } finally {
    if (cloudRequest(attempt) && (cloudTarget(attempt) || pending === attempt)) window.scrollTo({ top: 0 });
    busy = false; setMutationDisabled(false); if (!sourceRequest || route === 'sources') render(); renderPending(); }
}
function setMutationDisabled(value) {
  document.querySelectorAll('[data-mutation], [data-mutation-retry]').forEach(node => {
    node.disabled = value || (!node.hasAttribute('data-mutation-retry') && Boolean(pending)) || node.dataset.mutationBlocked === 'true';
  });
}
function parseCents(value, label = '金额') {
  if (!/^\d+(?:\.\d{1,2})?$/.test(String(value).trim())) throw new Error(`${label}请填写非负金额，最多两位小数。`);
  const [whole, part = ''] = String(value).trim().split('.');
  const cents = Number(whole) * 100 + Number(part.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) throw new Error(`${label}超出可处理范围。`);
  return cents;
}
function parseQuantity(value, allowZero = false) {
  if (!/^\d+$/.test(String(value))) throw new Error('数量必须是整数。');
  const quantity = Number(value);
  if (!Number.isSafeInteger(quantity) || quantity < (allowZero ? 0 : 1)) throw new Error(allowZero ? '退货数量须为非负整数。' : '数量至少为1。');
  return quantity;
}
function safeEstimate(value) {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    const error = new Error('估算金额超出安全范围'); error.amountOverflow = true; throw error;
  }
  return Number(value);
}
function renderNavigation() {
  if (presentation?.renderNavigation) { presentation.renderNavigation(ui); return; }
  const make = key => {
    const [baseLabel, glyph] = paths[key];
    const label = isTestWorkbench() ? ({ prices: '测试客户价', masters: '云客户维护', printing: '测试PDF任务', orders: '测试订单', create: '测试图片开单' })[key] ?? baseLabel : baseLabel;
    const node = link([icon(glyph), label], `#${key}`);
    node.replaceChildren(icon(glyph), h('span', {}, label));
    node.className = `nav-item${route === key ? ' active' : ''}${key === 'create' ? ' create-nav' : ''}`;
    if (route === key) node.setAttribute('aria-current', 'page');
    return node;
  };
  document.querySelector('#desktop-nav').replaceChildren(...Object.keys(paths).filter(key => availableRoutes()[key]).map(make));
  document.querySelector('#mobile-nav').replaceChildren(...['home', 'orders', 'create', 'prices', 'pending'].filter(key => availableRoutes()[key]).map(make));
  document.querySelector('#breadcrumb').textContent = paths[route]?.[0] ?? '工作台';
}
function availableRoutes() {
  return Object.fromEntries(Object.entries({ ...paths, ...(presentation?.routes ?? {}) }).filter(([key]) =>
    isElectronicOnlyPhone() ? ['home', 'create', 'orders', 'mine', 'prices'].includes(key) : isCustomerOnlyScope() ? ['home', 'prices', 'mine'].includes(key) : isLegacyWorkflow() || !['pending', 'sources'].includes(key)));
}
function navigate(key, { detailId = null, replace = false, clear = true, renderPage = true } = {}) {
  if (!availableRoutes()[key]) return;
  if (key !== 'create') clearTrialDraft();
  if (route === 'diagnostics' && key !== route && diagnosticQuery.result) diagnosticQuery.stale = true;
  if (route === 'pending' && key !== route) intakeStatus.markStale();
  if (key !== 'pending' && loadingReviewJobId) { reviewGeneration += 1; loadingReviewJobId = null; }
  electronicView++;
  route = key; detailOrderId = detailId;
  const hash = `#${key}`;
  if (location.hash !== hash || replace) history[replace ? 'replaceState' : 'pushState'](null, '', hash);
  if (clear) clearMessage();
  if (renderPage) { render(); window.scrollTo({ top: 0 }); }
}
function openOrder(order) { data.orders = [...data.orders.filter(item => item.id !== order.id), order]; navigate('orders', { detailId: order.id }); }
function render() {
  if (!data) return;
  if (!availableRoutes()[route]) { route = 'home'; detailOrderId = null; history.replaceState(null, '', '#home'); }
  renderNavigation();
  const content = presentation?.renderers?.[route] ?? defaultScreens[route] ?? renderHome;
  const screen = content(ui);
  if (isTestWorkbench()) screen.prepend(testWorkbench.banner());
  presentation?.decorate?.(route, screen, ui);
  main.replaceChildren(screen);
  renderPending();
  setMutationDisabled(busy);
}
function newBill() {
  clearTrialDraft();
  return { type: 'SALE', mode: 'ELECTRONIC', customerId: isTestWorkbench() || canReviewElectronic() ? '' : data.customers[0]?.id ?? '', items: [], checked: false, credit: '0', waiver: '0', note: '', correction: null, sourceJobId: null, candidateVersion: null, candidateIssues: [], originalMessages: [], appRecognition: null };
}
function beginSale() { if (isCustomerOnlyScope()) { showMessage('当前窗口只处理云客户资料，请在原业务窗口开单。', true); navigate('prices', { clear: false }); return; } if (pending || busy) { showMessage('请先核对原提交结果，当前填写保留。', true); return; } reviewGeneration += 1; loadingReviewJobId = null; bill = newBill(); addBillLine(); navigate('create'); }
function beginReturn(customerId = '') { if (isElectronicOnlyPhone()) return; if (isCustomerOnlyScope()) { showMessage('当前窗口只处理云客户资料，请在原业务窗口处理退货。', true); navigate('prices', { clear: false }); return; } if (pending || busy) { showMessage('请先核对原提交结果，当前填写保留。', true); return; } reviewGeneration += 1; loadingReviewJobId = null; bill = newBill(); bill.type = 'RETURN'; bill.customerId = byId(data.customers, customerId)?.id ?? ''; addBillLine(); navigate('create'); }
function beginTestSale(cloudCustomerId) {
  if (!isTestWorkbench() || pending || busy) { showMessage('当前不能切换测试开单，请先核对原请求。', true); return; }
  const customer = data.customers.find(row => row.cloudCustomerId === cloudCustomerId);
  if (!customer) { showMessage('该云客户尚未同步到测试，请先点击“同步云资料到测试”。', true); return; }
  beginSale(); bill.customerId = customer.id; render(); void quoteAllBillLines(true);
}
function billFingerprint() {
  if (!bill) return null;
  return JSON.stringify({ type: bill.type, mode: bill.mode, customerId: bill.customerId, correction: bill.correction,
    sourceJobId: bill.sourceJobId, credit: bill.credit, waiver: bill.waiver, note: bill.note,
    items: bill.items.map(row => ({ key: row.key, skuId: row.skuId, unit: row.unit, quantity: row.quantity,
      price: row.price, manualPrice: row.manualPrice, zeroConfirmed: row.zeroConfirmed, packagingConfirmed: row.packagingConfirmed })) });
}
function clearAppRecognition(expectedBill = bill) {
  if (!expectedBill || expectedBill !== bill || (isElectronicOnlyPhone() && !canReviewElectronic())) return false;
  if (canReviewElectronic() && bill.checked) resetCheck();
  bill.appRecognition = null;
  return true;
}
function validAppRecognition(candidate) {
  const string = value => typeof value === 'string' && value.trim().length > 0;
  const strings = value => Array.isArray(value) && value.length <= 100 && value.every(item => typeof item === 'string');
  const keys = (value, allowed) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => allowed.includes(key));
  const validModel = model => keys(model, ['device', 'text', 'asr']) &&
    (model.device === 'JETSON' && string(model.text) && (candidate.inputType !== 'VOICE' || string(model.asr)) && (model.asr === undefined || string(model.asr)) ||
      model.device === 'CLOUD' && model.text === 'billing-rules-v1' && (candidate.inputType === 'VOICE' ? model.asr === 'fun-asr-flash-2026-06-15' : model.asr === undefined));
  const scope = isTestWorkbench() ? data.testWorkbench : data.mode === 'FIRST_DEVICE_TEST' ? (recognitionTrialScope() ?? data.appIntegratedTrial) : null;
  if (!scope || !keys(candidate, ['id', 'operationId', 'inputType', 'inputSha256', 'version', 'transcript', 'customerId', 'customerText', 'customerCandidates', 'items', 'issues', 'model', 'createdAt', 'testOnly', 'testWorkspaceId', 'sourceCloudInstanceId']) ||
    candidate.testOnly !== true || candidate.testWorkspaceId !== scope.workspaceId || candidate.sourceCloudInstanceId !== scope.cloudInstanceId ||
    !['id', 'operationId', 'version', 'transcript'].every(key => string(candidate[key])) || !['TEXT', 'VOICE'].includes(candidate.inputType) || !/^[a-f0-9]{64}$/.test(candidate.inputSha256) ||
    typeof candidate.createdAt !== 'string' || !Number.isFinite(Date.parse(candidate.createdAt)) || !strings(candidate.issues) ||
    !(candidate.customerText === null || typeof candidate.customerText === 'string') || !(candidate.customerId === null || byId(data.customers, candidate.customerId)) ||
    !Array.isArray(candidate.customerCandidates) || candidate.customerCandidates.length > 100 || !candidate.customerCandidates.every(row => keys(row, ['id', 'name']) && string(row.name) && byId(data.customers, row.id)) ||
    !validModel(candidate.model) ||
    !Array.isArray(candidate.items) || candidate.items.length > 100 || candidate.customerCandidates.length > 1 && candidate.customerId !== null) return false;
  return candidate.items.every(row => {
    if (!keys(row, ['skuId', 'productName', 'unit', 'quantity', 'issues']) || typeof row.productName !== 'string' || !strings(row.issues) ||
      !(row.quantity === null || Number.isSafeInteger(row.quantity) && row.quantity > 0) || !(row.unit === null || string(row.unit))) return false;
    if (row.skuId === null) return string(row.productName);
    const product = byId(data.products, row.skuId);
    return product && (row.unit === null || product.units.includes(row.unit));
  });
}
function applyAppRecognition(candidate) {
  if (isElectronicOnlyPhone() && (!canReviewElectronic() || bill?.mode !== 'ELECTRONIC')) return false;
  if (busy || pending || route !== 'create' || bill?.type !== 'SALE' || bill.correction || bill.sourceJobId) { showMessage('当前不能填入识别候选，请先核对原提交或回到新销售单。', true); return false; }
  if (!validAppRecognition(candidate)) { showMessage('识别候选不完整或不属于当前测试空间；原填写已保留。', true); return false; }
  if (!candidate.items.length) { showMessage('本次未识别到商品，原客户与明细已保留，请修改文字或手工填写。', true); return false; }
  const rows = candidate.items.map(item => ({ key: operationId(), ...candidateFields(item, data.products), price: '', quote: null, manualPrice: false, zeroConfirmed: false, quoteLoading: false, packagingConfirmed: false }));
  bill.items.forEach(row => invalidateBillQuote(row, false));
  bill.customerId = candidate.customerId ?? ''; bill.items = rows; bill.checked = false;
  bill.appRecognition = { id: candidate.id, version: candidate.version };
  render(); void quoteAllBillLines(true);
  return true;
}
async function loadPeriodStats() {
  if (statsQuery.period === 'all') return;
  const generation = ++statsQuery.generation;
  const period = statsQuery.period; const date = statsQuery.date;
  statsQuery.loading = true; statsQuery.error = null; statsQuery.result = null;
  try {
    const result = await request(`/api/stats?${new URLSearchParams({ period, date })}`);
    if (generation === statsQuery.generation) statsQuery.result = result.stats ?? result;
  } catch (error) { if (generation === statsQuery.generation) statsQuery.error = error.message; }
  finally { if (generation === statsQuery.generation) { statsQuery.loading = false; if ((route === 'orders' && !detailOrderId) || presentation?.usesPeriodStats?.includes(route)) render(); } }
}
function renderStatsControls() {
  const setPeriod = period => {
    statsQuery.period = period; statsQuery.date = period === 'month' ? todayInShanghai().slice(0, 7) : todayInShanghai();
    statsQuery.generation += 1; statsQuery.result = null; statsQuery.error = null; statsQuery.loading = false;
    if (period !== 'all') void loadPeriodStats(); render();
  };
  return h('div', { class: 'period-controls' }, h('div', { class: 'filter-pills', role: 'group', 'aria-label': '销售统计周期' }, [['day', '按日'], ['month', '按月'], ['all', '累计']].map(([period, text]) => button(text, () => setPeriod(period), '', { class: `filter-pill${statsQuery.period === period ? ' active' : ''}` }))), statsQuery.period === 'all' ? h('span', { class: 'helper' }, '全部已记销售事件') : h('input', { type: statsQuery.period === 'month' ? 'month' : 'date', value: statsQuery.date, 'aria-label': '统计日期', on: { change: event => { statsQuery.date = event.target.value; void loadPeriodStats(); render(); } } }), statsQuery.error ? h('span', { class: 'helper danger-text' }, statsQuery.error) : h('span', { class: 'helper' }, statsQuery.loading ? '正在读取统计…' : '按北京时间，冲回和退货分别核算'));
}
function renderOrderStats() {
  if (statsQuery.period !== 'all' && !statsQuery.result && !statsQuery.loading && !statsQuery.error) queueMicrotask(() => loadPeriodStats());
  const stats = statsQuery.period === 'all' ? data.stats ?? {} : statsQuery.result ?? {};
  const prefix = statsQuery.period === 'all' ? '累计' : statsQuery.period === 'month' ? '所选月' : '所选日';
  const stat = (label, value, foot, glyph, featured = false) => h('div', { class: `stat-card${featured ? ' featured' : ''}` }, h('div', { class: 'stat-label' }, label), h('div', { class: 'stat-value' }, value == null ? '—' : [h('span', { class: 'currency' }, '¥'), money(value)]), h('div', { class: 'stat-foot' }, foot), h('span', { class: 'stat-icon' }, icon(glyph)));
  return h('section', { class: 'order-stats-section' }, renderStatsControls(), h('div', { class: 'stats-grid' }, stat(`${isTestWorkbench() ? "测试 · " : ""}${prefix}净销售`, stats.netSalesCents, '销售货款减去已登记退货', 'wallet', true), stat(`${isTestWorkbench() ? "测试 · " : ""}${prefix}销售货款`, stats.salesCents, '按真实销售与更正事件计入', 'orders'), stat(`${isTestWorkbench() ? "测试 · " : ""}${prefix}退货货款`, stats.returnCents, '按实际退货登记事件计入', 'return'), stat(`${isTestWorkbench() ? "测试 · " : ""}${prefix}净应收`, stats.receivableCents, '抵扣、抹零及到角后', 'progress')), stats.saleGrossCents != null && stats.reversalCents != null ? h('p', { class: 'period-reversal' }, `本期销售事件入账 ¥${money(stats.saleGrossCents)} · 更正冲回 ¥${money(stats.reversalCents)} · 退货 ¥${money(stats.returnCents)}；按各自实际登记时间统计。`) : null);
}
function renderHome() {
  if (isCustomerOnlyScope()) return h('div', {}, pageHeading('客户模块测试', '当前窗口仅查询和保存独立云客户资料。开单、订单和打印请使用原业务窗口。'), cloudCustomers.render());
  const waiting = data.jobs.filter(job => job.status === 'WAITING_EDGE').length;
  const reviewWaiting = data.jobs.filter(job => job.status === 'AWAITING_REVIEW').length;
  const printWaiting = data.printAttempts.filter(job => ['PENDING_DEVICE', 'SPOOLER_ACCEPTED', 'UNCERTAIN'].includes(job.status)).length;
  const recent = [...data.orders].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 5);
  const quick = (label, desc, glyph, action) => h('a', { href: '#create', class: 'quick-action', on: { click: event => { event.preventDefault(); action(); } } }, h('span', { class: 'action-icon' }, icon(glyph)), label, h('small', {}, desc));
  return h('div', {}, pageHeading('工作台', '每一单，核对清楚再开出。', button([icon('plus', 16), '图片开单'], beginSale)),
    h('div', { class: 'content-grid' }, card(testLabel('最近开单'), '正式单据与销售记录在这里汇总', recent.length ? h('div', { class: 'row-list' }, recent.map(order => h('a', { href: '#orders', class: 'order-row', on: { click: event => { event.preventDefault(); openOrder(order); } } }, h('span', { class: `order-symbol ${order.type === 'RETURN' ? 'return' : ''}` }, icon(order.type === 'RETURN' ? 'return' : 'orders', 18)), h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, order.customerName), h('div', { class: 'row-sub' }, `${dateText(order.createdAt)} · ${order.items.length}项商品`)), h('div', { class: 'row-amount' }, `${order.type === 'RETURN' ? '−' : ''}¥${money(order.totals.receivableCents)}`, h('small', {}, order.type === 'RETURN' ? '退货开单' : '已确认'))))) : empty('还没有正式订单，从图片开单开始。'), link(['查看全部', h('span', { class: 'arrow' }, '→')], '#orders', 'text-link')),
      h('div', { class: 'stack' }, card('快捷开单', '日常操作，一步进入', h('div', { class: 'quick-actions' }, quick(testLabel('图片开单'), isTestWorkbench() ? '测试电子/纸质' : '手工电子单', 'image', beginSale), quick('退货开单', '按客户历史成交价', 'return', () => beginReturn()), quick(isTestWorkbench() ? '测试价与包装' : isCustomerCloud() ? '客户管理' : '客户调价', isTestWorkbench() ? '人工补齐，下次测试复用' : isCustomerCloud() ? '同一云库查询和保存' : '保存后续生效', 'customers', () => navigate('prices')), isTestWorkbench() ? quick('云客户维护', '真实资料同库保存', 'customers', () => navigate('masters')) : null)),
        card('待办与设备', null, h('div', { class: 'status-list' }, isLegacyWorkflow() ? h('a', { href: '#pending', class: 'status-row' }, h('span', { class: 'status-circle waiting' }), '识别 / 人工核对', h('span', { class: 'status-description' }, `${waiting} 等识别 · ${reviewWaiting} 待核对`)) : null, h('a', { href: '#printing', class: 'status-row' }, h('span', { class: 'status-circle waiting' }), '佳能 iP110 打印任务', h('span', { class: 'status-description' }, `${printWaiting} 次待处理 →`)), h('a', { href: '#masters', class: 'status-row' }, h('span', { class: 'status-circle' }), '客户与商品维护', h('span', { class: 'status-description' }, '新增 / 修改 →'))))))
  );
}
function orderQueryParams(filters, type) {
  const params = new URLSearchParams();
  if (filters.customerId) params.set('customerId', filters.customerId);
  if (type !== 'ALL') params.set('type', type);
  if (filters.from) params.set('from', `${filters.from}T00:00:00+08:00`);
  if (filters.to) {
    const next = new Date(`${filters.to}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
    if (!Number.isFinite(next.getTime())) throw new Error('结束日期无效。');
    params.set('to', `${next.toISOString().slice(0, 10)}T00:00:00+08:00`);
  }
  return params;
}
async function loadOrderQuery() {
  const generation = ++orderQuery.generation;
  orderQuery.loading = true; orderQuery.error = null; orderQuery.rows = null;
  try {
    const result = await request(`/api/orders?${orderQueryParams(orderQuery, orderFilter)}`);
    if (generation === orderQuery.generation) orderQuery.rows = Array.isArray(result) ? result : result.orders ?? [];
  } catch (error) { if (generation === orderQuery.generation) { orderQuery.error = error.message; orderQuery.rows = []; } }
  finally { if (generation === orderQuery.generation) { orderQuery.loading = false; if (route === 'orders' && !detailOrderId) render(); } }
}
function renderOrders() {
  if (detailOrderId) { const order = byId(data.orders, detailOrderId); if (order) return renderOrderDetail(order); detailOrderId = null; }
  if (!orderQuery.rows && !orderQuery.loading && !orderQuery.error) queueMicrotask(() => loadOrderQuery());
  const rows = presentation?.orderResults ? h('div', { class: 'phone-order-list' }) : h('tbody');
  const updateRows = () => {
    const query = orderSearch.trim().toLowerCase();
    const orders = [...(orderQuery.rows ?? [])].filter(order => !query || `${order.customerName} ${order.id}`.toLowerCase().includes(query)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (presentation?.orderResults) {
      rows.replaceChildren(presentation.orderResults(orders, { loading: orderQuery.loading || !orderQuery.rows, error: orderQuery.error }, ui));
      return;
    }
    rows.replaceChildren(...orders.map(order => h('tr', {}, h('td', {}, h('strong', {}, order.customerName), h('span', { class: 'secondary-text' }, dateText(order.createdAt))), h('td', {}, h('span', { class: 'amount' }, `${order.type === 'RETURN' ? '−' : ''}¥${money(order.totals.receivableCents)}`), h('span', { class: 'secondary-text' }, `货款 ¥${money(order.totals.goodsCents)}`)), h('td', {}, badge(testLabel(order.type === 'RETURN' ? '退货单' : '销售单'), order.type === 'RETURN' ? 'return' : ''), h('span', { class: 'secondary-text' }, `版本 ${order.revision}`)), h('td', {}, badge(printStatus(order), 'amber')), h('td', {}, button('查看 →', () => openOrder(order), 'ghost')))));
    if (!orders.length) rows.append(h('tr', {}, h('td', { colSpan: 5, class: 'no-results' }, orderQuery.loading || !orderQuery.rows ? '正在读取订单…' : orderQuery.error || '没有符合条件的订单。')));
  };
  const filters = h('div', { class: 'filter-pills' });
  const updateFilters = () => filters.replaceChildren(...[['ALL', '全部'], ['SALE', '销售单'], ['RETURN', '退货单']].map(([value, text]) => button(text, () => { orderFilter = value; void loadOrderQuery(); render(); }, '', { class: `filter-pill${orderFilter === value ? ' active' : ''}` })));
  updateFilters(); updateRows();
  const changeQuery = (name, value) => { orderQuery[name] = value; void loadOrderQuery(); render(); };
  const dateFilters = h('div', { class: 'order-date-filters' }, field('客户筛选', select([{ value: '', label: '全部客户' }, ...data.customers.map(item => ({ value: item.id, label: [item.name, item.address].filter(Boolean).join(' · ') }))], orderQuery.customerId, event => changeQuery('customerId', event.target.value))), field('开始日期（含）', h('input', { type: 'date', value: orderQuery.from, on: { change: event => changeQuery('from', event.target.value) } })), field('截至日期（含）', h('input', { type: 'date', value: orderQuery.to, on: { change: event => changeQuery('to', event.target.value) } })), button('重置筛选', () => { orderQuery.customerId = ''; orderQuery.from = ''; orderQuery.to = ''; orderFilter = 'ALL'; void loadOrderQuery(); render(); }, 'secondary small'));
  return h('div', {}, pageHeading('销售订单', '销售、更正和退货都有据可查。', button([icon('plus', 16), '图片开单'], beginSale)), (presentation?.orderIntro ? presentation.orderIntro(ui) : renderOrderStats()), dateFilters, h('div', { class: 'toolbar' }, h('div', { class: 'search-wrap' }, icon('search', 18), h('input', { type: 'search', value: orderSearch, placeholder: '搜索当前结果的客户名称或单号', 'aria-label': '搜索订单', on: { input: event => { orderSearch = event.target.value; updateRows(); } } })), filters), presentation?.orderResults ? rows : h('div', { class: 'card table-scroll' }, h('table', { class: 'orders-table' }, h('thead', {}, h('tr', {}, ['客户 / 开单时间', '应收金额', '单据类型', '打印状态', '操作'].map(text => h('th', { scope: 'col' }, text)))), rows)));
}
function printStatus(order) {
  const attempts = data.printAttempts.filter(item => item.orderId === order.id && item.revision === order.revision);
  if (canCloudPrint() && cloudOrder(order)) {
    if (!trialKnown()) return '校准状态暂时无法核对';
    const state = trialState(order);
    return state ? trialLabels[state] : regularStatus(order);
  }
  if (testPdfOnly()) return attempts.some(attempt => attempt.documentId || attempt.document?.id) ? '测试PDF已准备 · 不提交设备' : order.mode === 'ELECTRONIC' ? '测试电子单 · 未准备PDF' : '测试PDF待准备 · 无真实打印';
  if (!attempts.length) return order.mode === 'ELECTRONIC' ? '电子单 · 未打印' : '待连接打印机';
  const latest = attempts.at(-1);
  return printStatusText(latest.status);
}
function printStatusText(status) {
  return ({ PENDING_DEVICE: '等待打印设备', SUBMIT_INTENT: '提交可能 · 待设备回执', SPOOLER_ACCEPTED: '队列已接受 · 待人工看纸', UNCERTAIN: '结果不确定 · 待人工看纸', PAPER_CONFIRMED: '已人工确认出纸', PAPER_NOT_PRINTED: '已人工确认未出纸', FAILED_BEFORE_SPOOL: '提交前失败', SUPERSEDED: '已由更正版替代' })[status] ?? '打印状态待核实';
}
async function loadPrintAttempts() {
  const generation = ++printQuery.generation; printQuery.loading = true; printQuery.error = null;
  try {
    const result = await request('/api/print-attempts');
    if (generation === printQuery.generation) { data.printAttempts = Array.isArray(result) ? result : result.attempts ?? []; printQuery.loaded = true; }
  } catch (error) { if (generation === printQuery.generation) printQuery.error = error.message; }
  finally { if (generation === printQuery.generation) { printQuery.loading = false; if (route === 'printing') render(); } }
}
function renderPrintAttempt(attempt) {
  const order = byId(data.orders, attempt.orderId);
  const canInspect = ['SPOOLER_ACCEPTED', 'UNCERTAIN'].includes(attempt.status);
  const childAttempt = data.printAttempts.find(child => child.reprintOf === attempt.id);
  const canReprint = ['PAPER_NOT_PRINTED', 'FAILED_BEFORE_SPOOL'].includes(attempt.status) && order?.revision === attempt.revision && !childAttempt;
  const pdfId = attempt.documentId ?? attempt.document?.id;
  if (testPdfOnly()) return h('section', { class: 'card batch-card test-print-attempt' }, h('h3', {}, `测试任务 · ${order?.customerName ?? '测试单'}`), badge('仅准备 · 未提交真实设备', 'amber'), h('p', { class: 'helper section-spacer' }, `测试单版本 ${attempt.revision} · 每次1份`), pdfId ? link('下载测试变量PDF', `/api/documents/${encodeURIComponent(pdfId)}.pdf`, 'btn secondary small') : notice('测试PDF尚未准备，可从该测试单详情继续准备。', 'amber'));
  const pdfLink = pdfId ? link('下载变量 PDF', `/api/documents/${encodeURIComponent(pdfId)}.pdf`, 'btn secondary small') : null;
  if (pdfLink) pdfLink.setAttribute('download', `套打-${attempt.orderId}-v${attempt.revision}.pdf`);
  const paper = printed => mutate(`/api/print-attempts/${encodeURIComponent(attempt.id)}/paper`, { operationId: operationId(), printed }, printed ? '已记录人工看纸：已出纸。销售未重复计入。' : '已记录人工看纸：未出纸，可手动补打 1 份。');
  const reprint = () => mutate(`/api/print-attempts/${encodeURIComponent(attempt.id)}/reprint`, { operationId: operationId() }, '已新建 1 份补打请求，引用同一冻结单据；未新增销售。');
  return h('section', { class: 'card batch-card' }, h('div', { class: 'batch-head' }, h('h3', {}, order?.customerName ?? '已确认销售单'), badge(printStatusText(attempt.status), attempt.status === 'PAPER_CONFIRMED' ? '' : 'amber')), h('p', { class: 'batch-meta' }, `单据版本 ${attempt.revision} · 每次 1 份 · ${dateText(attempt.createdAt)}`, h('br'), `打印请求：${attempt.id}`),
    h('div', { class: 'detail-actions section-spacer' }, pdfLink, canInspect ? [button('已看到出纸', () => paper(true), 'secondary small', { 'data-mutation': '', disabled: busy || Boolean(pending) }), button('确认未出纸', () => paper(false), 'secondary small', { 'data-mutation': '', disabled: busy || Boolean(pending) })] : null, canReprint ? button([icon('print', 15), '补打 1 份'], reprint, 'secondary small', { 'data-mutation': '', disabled: busy || Boolean(pending) }) : null),
    h('div', { class: 'section-spacer' }, notice(attempt.status === 'PENDING_DEVICE' ? '当前仅登记待设备任务，没有提交或出纸回执，暂不提供人工出纸确认。' : attempt.status === 'SUBMIT_INTENT' ? '可能已提交设备，不能自动重印。等待设备受控回执后再人工看纸。' : canInspect ? '请实际查看打印机是否出纸，再选择上方结果。队列接受不等于纸张已经出来。' : printStatusText(attempt.status), 'amber')),
    pdfId ? h('p', { class: 'helper section-spacer' }, attempt.calibrationStatus === 'VALIDATED' || attempt.document?.calibrationStatus === 'VALIDATED' ? '130×190mm 预印纸变量模板 · 模板状态 VALIDATED；实际出纸仍需人工确认。' : '130×190mm 预印纸变量模板 · UNVALIDATED · 尚未实纸校准，PDF 下载不代表套打对齐已验收。') : null,
    childAttempt ? h('p', { class: 'helper section-spacer' }, `已关联 1 份补打任务：${childAttempt.id}，请处理该任务。`) : null,
    order && order.revision !== attempt.revision ? h('p', { class: 'helper section-spacer' }, '此请求属于旧版本；保留原打印记录，请在订单中使用当前更正版。') : null);
}
function renderPrinting() {
  if (!printQuery.loaded && !printQuery.loading && !printQuery.error) queueMicrotask(() => loadPrintAttempts());
  const attempts = [...data.printAttempts].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  const registered = data.devices.filter(device => device.active && device.capabilities?.includes('PRINT')).length;
  return h('div', {}, pageHeading(testPdfOnly() ? '测试PDF任务' : '打印任务', testPdfOnly() ? '只准备本地测试PDF和任务，不提交真实设备，不登记真实出纸。' : '每次一份，实际看纸后登记；未知状态不自动重印。', button('刷新任务', () => { void loadPrintAttempts(); render(); }, 'secondary')), h('div', { class: 'selection-summary' }, testPdfOnly() ? '测试空间未放行真实设备；列表只有测试PDF/任务。' : `已登记打印设备 ${registered} 台；登记信息不等于打印机在线。`), printQuery.error ? notice(printQuery.error, 'amber') : null, attempts.length ? attempts.map(renderPrintAttempt) : h('section', { class: 'card' }, empty(printQuery.loading ? '正在读取打印任务…' : '暂无打印任务，请从已确认销售单选择纸质打印。', 'print')));
}
function renderOrderDetail(order) {
  const albumAvailable = document.body.dataset.presentation === 'mobile'
    && data?.mode === 'FIRST_DEVICE_TEST'
    && /(?:^|\s)YJZAlbum\/1(?=\s|$)/.test(globalThis.navigator?.userAgent ?? '')
    && order.document?.mimeType === 'image/png'
    && typeof order.document.id === 'string'
    && order.document.id.length === 36
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(order.document.id)
    && typeof order.document.sha256 === 'string'
    && order.document.sha256.length === 64
    && /^[0-9a-f]{64}$/.test(order.document.sha256);
  const attempts = isElectronicOnlyPhone() ? [] : data.printAttempts.filter(item => item.orderId === order.id);
  const currentAttempts = attempts.filter(item => item.revision === order.revision && item.status !== 'SUPERSEDED');
  const print = async () => {
    await mutate('/api/print-attempts', { operationId: operationId(), orderId: order.id, expectedRevision: order.revision }, testPdfOnly() ? '已准备测试PDF/任务，不提交真实设备；未重复计入测试销售。' : '已准备本单的 1 份打印任务，实际出纸待确认；未新增销售。');
  };
  const needsPdf = currentAttempts.some(attempt => attempt.status === 'PENDING_DEVICE' && !attempt.documentId && !attempt.document?.id);
  let submission = directSubmissionResults.get(order.id);
  const latest = currentAttempts.at(-1);
  const currentPdf = latest?.documentId || latest?.document?.id;
  const expectedPreparedCode = latest?.status === 'PENDING_DEVICE'
    ? (latest.calibrationStatus === 'VALIDATED' || latest.document?.calibrationStatus === 'VALIDATED' ? 'PRINT_PENDING_DEVICE' : 'CALIBRATION_REQUIRED')
    : latest ? `PRINT_${latest.status}` : null;
  if (submission && (submission.revision !== order.revision || (submission.status !== 'ORDER_CHANGED' && currentPdf &&
    (submission.status === 'PRINT_PREPARATION_FAILED' || (submission.status === 'PRINT_PREPARED' &&
      (submission.printAttemptId !== latest.id || submission.code !== expectedPreparedCode)))))) {
    directSubmissionResults.delete(order.id); submission = null;
  }
  const preparationMissing = submission?.status !== 'ORDER_CHANGED' && (needsPdf || submission?.status === 'PRINT_PREPARATION_FAILED');
  const submissionStatus = submission?.status === 'ORDER_CHANGED' ? 'ORDER_CHANGED' : preparationMissing ? 'PRINT_PREPARATION_FAILED' : submission?.status;
  const alertSubmission = { ...submission, status: submissionStatus };
  const submissionAttention = directSubmissionAttention(alertSubmission);
  const cloudPanel = renderCloudPrint(order);
  const submissionNotice = (!cloudPanel || submissionStatus === 'ORDER_CHANGED') && order.type === 'SALE' && submissionStatus && submissionStatus !== 'ELECTRONIC_SAVED'
    ? h('div', { class: `notice direct-submission-alert ${submissionAttention ? 'amber' : 'green'}`, role: submissionAttention ? 'alert' : 'status' }, h('strong', {}, submissionStatus === 'PRINT_PREPARATION_FAILED' ? '销售已保存，打印待准备' : submissionStatus === 'ORDER_CHANGED' ? '请核对已更正的订单' : '销售已保存 · 当前打印情况'), h('p', {}, directSubmissionMessage(alertSubmission))) : null;
  const printAction = order.type === 'SALE' && canPreparePaper() && (currentAttempts.length === 0 || needsPdf)
    ? button([icon('print', 16), preparationMissing ? '继续准备打印' : testPdfOnly() ? '准备测试PDF 1份' : '纸质打印 1 份'], print, 'secondary', { 'data-mutation': '', disabled: busy || Boolean(pending) })
    : currentAttempts.length ? link('查看打印任务', '#printing', 'btn secondary') : null;
  const actions = h('div', { class: 'detail-actions' }, albumAvailable ? link('保存到相册', `/mobile-native/album/${order.document.id}/${order.document.sha256}`, 'btn secondary') : order.document ? link([icon('image', 16), testPdfOnly() ? '下载测试图片' : '下载正式图片'], `/api/documents/${encodeURIComponent(order.document.id)}.png`, 'btn secondary') : null, printAction);
  if (order.document && !albumAvailable) actions.querySelector('a').setAttribute('download', `${isTestWorkbench() ? '测试-' : ''}${order.type === 'RETURN' ? '退货' : '销售'}单-${order.id}.png`);
  const detail = h('section', { class: 'card form-card' }, h('div', { class: 'detail-head' }, h('div', {}, badge(order.type === 'RETURN' ? '退货单' : '销售单', order.type === 'RETURN' ? 'return' : ''), h('h2', { class: 'section-spacer' }, order.customerName), h('p', {}, `${dateText(order.createdAt)} · 当前版本 ${order.revision}`)), actions),
    cloudPanel,
    h('div', { class: 'table-scroll' }, h('table', { class: 'detail-items' }, h('thead', {}, h('tr', {}, ['商品名称', '数量', '单位', '单价', '金额'].map(text => h('th', { scope: 'col' }, text)))), h('tbody', {}, order.items.map(item => h('tr', {}, h('td', {}, item.productName), h('td', {}, item.quantity), h('td', {}, item.unit), h('td', {}, money(item.priceCents)), h('td', {}, money(item.lineAmountCents))))))),
    summary(order.totals, false, order.type === 'RETURN'), order.note ? h('p', { class: 'detail-meta section-spacer' }, `备注：${order.note}`) : null,
    h('p', { class: 'detail-meta section-spacer' }, `单号：${order.id}`), order.sourceOrderId ? h('p', { class: 'detail-meta' }, `关联销售单：${order.sourceOrderId} · 原版本 ${order.sourceRevision}`) : null,
    order.type === 'RETURN' && order.returnBasis === 'CUSTOMER_HISTORY' ? h('p', { class: 'detail-meta section-spacer' }, '按客户历史成交价退货；历史销售记录仅作为取价依据。', order.items.map(item => item.priceSource ? h('span', { class: 'secondary-text' }, `${item.productName}：${returnPriceDescription(item.priceSource, false)}`) : null)) : null,
    !isElectronicOnlyPhone() && order.type === 'SALE' ? h('div', { class: 'detail-actions section-spacer' }, button('老板更正此单', () => beginCorrection(order), 'ghost'), button('为该客户开退货单', () => beginReturn(order.customerId), 'ghost')) : null,
    order.revisions?.length > 1 ? h('details', { class: 'history' }, h('summary', {}, `查看 ${order.revisions.length} 个保留版本`), order.revisions.map(version => h('div', { class: 'history-item' }, `版本 ${version.revision} · ${version.customerName} · 货款 ¥${money(version.totals.goodsCents)} · 应收 ¥${money(version.totals.receivableCents)}`, h('div', {}, version.items.map(item => `${item.productName} ${item.quantity}${item.unit} × ¥${money(item.priceCents)}`).join('；'))))) : null);
  const doc = order.document ? card(albumAvailable ? '试点电子单' : testPdfOnly() ? '测试电子单' : '正式电子单', '引用确认时冻结的客户、商品及价格', h('div', { class: 'card-body' }, h('div', { class: 'document-preview' }, h('img', { class: 'bill-image', src: `/api/documents/${encodeURIComponent(order.document.id)}.png`, alt: `${order.customerName}的${testPdfOnly() ? '测试' : '正式'}${order.type === 'RETURN' ? '退货' : '销售'}单据` })), h('p', { class: 'document-caption' }, albumAvailable ? '点击「保存到相册」交由APP保存本单冻结图片，保存结果以APP提示为准。' : testPdfOnly() ? '这是测试图片，计入本地测试统计。' : '浏览器可下载图片。华为原生相册保存能力尚待 APK 接入验证。'))) : cloudPanel ? null : card('纸质开单', null, h('div', { class: 'card-body' }, notice(testPdfOnly() ? '仅本地测试单已保存并计入测试统计；纸质仅准备PDF，未放行真实设备。' : '本单已确认计销。打印设备未连接，待设备接入后处理；没有用浏览器预览冒充真实出纸。', 'amber')));
  return h('div', {}, button('← 返回订单列表', () => { detailOrderId = null; render(); }, 'ghost page-back'), submissionNotice, detail, doc, order.type === 'SALE' && canPreparePaper() ? h('div', { class: 'section-spacer' }, notice(testPdfOnly() ? `${printStatus(order)}。` : `${printStatus(order)}。打印状态单独记录；每次补打 1 份，不会计入第二次销售。`, 'amber')) : null, h('div', { class: 'section-spacer' }, attempts.map(renderPrintAttempt)));
}
function summary(totals, estimated = true, isReturn = false) {
  if (totals.unverified) return h('div', {}, h('div', { class: 'summary-line' }, '商品货款', h('span', {}, '待服务端校验')), h('div', { class: 'summary-line total' }, '预计应收', h('span', {}, '待服务端校验')), h('p', { class: 'summary-note' }, '当前估算超出安全范围，不显示可能失真的金额；请核对输入，正式金额由服务端校验。'));
  return h('div', {}, h('div', { class: 'summary-line' }, '商品货款', h('span', {}, `¥${money(totals.goodsCents)}`)), !isReturn ? h('div', { class: 'summary-line' }, '抵扣', h('span', {}, `− ¥${money(totals.creditCents)}`)) : null, !isReturn ? h('div', { class: 'summary-line' }, '抹零', h('span', {}, `− ¥${money(totals.waiverCents)}`)) : null, h('div', { class: 'summary-line total' }, isReturn ? estimated ? '预计退货金额' : '确认退货金额' : estimated ? '预计应收' : '确认应收', h('strong', {}, `¥${money(totals.receivableCents)}`)), h('p', { class: 'summary-note' }, estimated ? `此处为${isTestWorkbench() ? '测试' : ''}核对估算；${isTestWorkbench() ? '测试确认' : '正式'}金额由服务端确认，最终${isReturn ? '退货金额' : '应收'}四舍五入到角。` : `最终${isReturn ? '退货金额' : '应收'}到角，舍入差额 ¥${money(totals.roundingCents ?? 0)}。`));
}
function preferredReturnUnit(units = []) { return ['瓶', '箱'].find(unit => units.includes(unit)) ?? ''; }
function addBillLine() {
  const blank = bill.sourceJobId || canReviewElectronic();
  const product = data.products[0];
  const defaultUnit = bill.type === 'RETURN' ? preferredReturnUnit(product?.units) : product?.units[0] ?? '箱';
  const row = { key: operationId(), skuId: blank ? '' : product?.id ?? '', unit: blank ? '' : defaultUnit, quantity: blank ? '' : '1', price: '', quote: null, manualPrice: false, zeroConfirmed: false, quoteLoading: false, packagingConfirmed: false };
  bill.items.push(row); bill.checked = false;
  if (bill.customerId && row.skuId) void quoteBillLine(row, true);
}
function electronicReady() {
  if (!byId(data.customers, bill.customerId) || !bill.items.length) return false;
  try {
    parseCents(bill.credit); parseCents(bill.waiver);
    return bill.items.every(row => {
      const quote = row.quote;
      if (!quote || row.quoteLoading || row.quoteError || quote.customerId !== bill.customerId ||
          quote.skuId !== row.skuId || quote.unit !== row.unit || !byId(data.products, row.skuId)?.units.includes(row.unit)) return false;
      const price = parseCents(row.price);
      return parseQuantity(row.quantity) > 0 && (price > 0 || row.zeroConfirmed) && (row.manualPrice || price === quote.priceCents);
    });
  } catch { return false; }
}
function updateElectronicReview() {
  if (!canReviewElectronic()) return;
  const control = document.querySelector('#bill-checked');
  const saves = document.querySelectorAll('.bill-submit-card button[type="submit"], .cloud-sale');
  const ready = electronicReady();
  if (control) control.disabled = !ready || busy || Boolean(pending);
  for (const save of saves) {
    save.dataset.mutationBlocked = String(!ready || !bill.checked);
    save.disabled = busy || Boolean(pending) || !ready || !bill.checked;
  }
}
function resetCheck() {
  bill.checked = false;
  const control = document.querySelector('#bill-checked'); if (control) control.checked = false;
  const totals = document.querySelector('#bill-summary'); if (totals) totals.replaceChildren(summary(estimateBill(), true, bill.type === 'RETURN'));
  updateElectronicReview();
  presentation?.refreshBillPreview?.(ui);
}
function estimateBill() {
  let goods = 0n;
  try {
    goods = bill.items.reduce((sum, row) => sum + BigInt(parseCents(row.price || '0')) * BigInt(parseQuantity(row.quantity || '0', true)), 0n);
    const credit = bill.type === 'RETURN' ? 0 : parseCents(bill.credit || '0');
    const waiver = bill.type === 'RETURN' ? 0 : parseCents(bill.waiver || '0');
    const raw = goods - BigInt(credit) - BigInt(waiver);
    return { goodsCents: safeEstimate(goods), creditCents: credit, waiverCents: waiver, receivableCents: safeEstimate(((raw > 0n ? raw : 0n) + 5n) / 10n * 10n) };
  } catch (error) { return error.amountOverflow ? { unverified: true } : { goodsCents: 0, creditCents: 0, waiverCents: 0, receivableCents: 0 }; }
}
function beginRowQuoteRequest(row, identity) {
  row.quoteIdentity = identity;
  row.quoteRequestGeneration = (row.quoteRequestGeneration ?? 0) + 1;
  return { identity, generation: row.quoteRequestGeneration, priceEditGeneration: row.priceEditGeneration ?? 0 };
}
function isCurrentRowQuoteRequest(row, token) {
  return row.quoteIdentity === token.identity && row.quoteRequestGeneration === token.generation;
}
function markRowPriceEdited(row) { row.priceEditGeneration = (row.priceEditGeneration ?? 0) + 1; }
function applyRowQuoteResponse(row, token, quote, replacePrice) {
  if (!isCurrentRowQuoteRequest(row, token)) return false;
  if (row.quote?.version !== quote.version) row.packagingConfirmed = false;
  row.quote = quote;
  if (replacePrice && (row.priceEditGeneration ?? 0) === token.priceEditGeneration) {
    row.price = quote.priceCents == null ? '' : (quote.priceCents / 100).toFixed(2);
    row.manualPrice = false; row.zeroConfirmed = false;
  }
  return true;
}
async function quoteBillLine(row, replacePrice) {
  if (!bill?.customerId || !row.skuId || !row.unit) return;
  const isReturn = bill.type === 'RETURN';
  const identity = `${bill.type}:${bill.customerId}:${row.skuId}:${row.unit}`;
  const token = beginRowQuoteRequest(row, identity);
  row.quoteLoading = true; row.quoteError = null;
  try {
    const quote = await request(`${isReturn ? '/api/return-prices' : '/api/prices'}?${new URLSearchParams({ customerId: bill.customerId, skuId: row.skuId, unit: row.unit })}`);
    if (canReviewElectronic() && isCurrentRowQuoteRequest(row, token) &&
        (!quote || quote.customerId !== bill.customerId || quote.skuId !== row.skuId || quote.unit !== row.unit ||
          typeof quote.version !== 'string' || !quote.version.trim() ||
          (quote.source === 'MISSING' ? quote.priceCents !== null : !Number.isSafeInteger(quote.priceCents) || quote.priceCents < 0))) {
      throw new Error('客户、商品、单位或价格回执不符，请重读客户价。');
    }
    applyRowQuoteResponse(row, token, quote, replacePrice);
  } catch (error) { if (isCurrentRowQuoteRequest(row, token)) { row.quote = null; row.quoteError = error.message; } }
  finally {
    if (isCurrentRowQuoteRequest(row, token)) {
      row.quoteLoading = false;
      if (route === 'create' && bill?.items.includes(row)) { const section = document.querySelector(`[data-row-key="${row.key}"]`); if (section) section.replaceWith(renderBillLine(row, bill.items.indexOf(row))); resetCheck(); }
    }
  }
}
async function quoteAllBillLines(replacePrice) { if (bill) await Promise.all(bill.items.map(row => quoteBillLine(row, replacePrice))); }
function invalidateBillQuote(row, clearPrice = true) {
  row.quoteRequestGeneration = (row.quoteRequestGeneration ?? 0) + 1; row.quoteIdentity = null;
  row.quote = null; row.quoteLoading = false; row.quoteError = null;
  row.packagingConfirmed = false;
  if (clearPrice) { row.price = ''; row.manualPrice = false; row.zeroConfirmed = false; }
}
function electronicPriceSource(quote, product) {
  if (quote.source === 'MISSING') return '暂无客户价，请手填单价';
  const price = `¥${money(quote.priceCents)}/${quote.unit}`;
  if (quote.source === 'CASE_DERIVED') return `箱价拆瓶 · 每箱 ${product.bottlesPerCase} 瓶 · 到角 ${price}`;
  return ['ORDER_MANUAL', 'CORRECTION_MANUAL'].includes(quote.source) ? `该客户历史开单价 ${price}` : `该客户有效价 ${price}`;
}
function renderBillLine(row, index) {
  const isReturn = bill.type === 'RETURN';
  const product = byId(data.products, row.skuId);
  const productSelect = select([{ value: '', label: '请选择商品' }, ...data.products.map(item => ({ value: item.id, label: item.name }))], row.skuId, event => {
    row.skuId = event.target.value;
    const productUnits = byId(data.products, row.skuId)?.units ?? [];
    row.unit = bill.sourceJobId || canReviewElectronic() ? '' : (isReturn ? preferredReturnUnit(productUnits) : productUnits[0]) ?? '';
    invalidateBillQuote(row); resetCheck(); render(); void quoteBillLine(row, true);
  }, { 'aria-label': `第${index + 1}行商品` });
  const units = isReturn ? ['瓶', '箱'].filter(value => product?.units.includes(value)) : product?.units ?? [];
  const changeUnit = unit => { if (row.unit === unit) return; row.unit = unit; invalidateBillQuote(row); resetCheck(); render(); void quoteBillLine(row, true); };
  const unitSelect = isReturn ? h('div', { class: 'return-unit-buttons', role: 'group', 'aria-label': `第${index + 1}行退货单位` }, units.map(unit => button(unit === '瓶' ? '瓶（散瓶）' : '箱（整箱）', () => changeUnit(unit), 'secondary', { class: `btn return-unit-button${row.unit === unit ? ' active' : ''}`, 'aria-pressed': row.unit === unit ? 'true' : 'false' })), !units.length ? h('span', { class: 'helper' }, '该商品未配置箱或瓶单位') : null) : select([{ value: '', label: '请选择单位' }, ...units.map(value => ({ value, label: value }))], row.unit, event => changeUnit(event.target.value), { 'aria-label': `第${index + 1}行单位` });
  const unitField = isReturn ? h('div', { class: 'field return-unit-field' }, h('span', {}, '退货单位'), unitSelect, h('span', { class: 'helper' }, units.includes('瓶') ? '最少可退 1 瓶，散瓶与整箱都按整数填写数量。' : units.includes('箱') ? '当前商品仅配置箱单位，数量按整箱填写。' : '请先核对商品资料中支持的箱或瓶单位。')) : field('单位', unitSelect);
  const zeroLabel = h('label', { class: 'check-label zero-label', hidden: row.price === '' || Number(row.price) !== 0 }, h('input', { type: 'checkbox', checked: row.zeroConfirmed, on: { change: event => { markRowPriceEdited(row); row.zeroConfirmed = event.target.checked; resetCheck(); } } }), '我明确确认本行 0 元，不改变以后售价');
  const totalLabel = h('span', { class: 'line-total' });
  const updateTotal = () => { try { totalLabel.textContent = `小计 ¥${money(safeEstimate(BigInt(parseCents(row.price || '0')) * BigInt(parseQuantity(row.quantity || '0', true))))}`; } catch (error) { totalLabel.textContent = error.amountOverflow ? '小计待服务端校验' : '请核对金额'; } };
  const quantity = h('input', { type: 'number', inputMode: 'numeric', min: 1, step: 1, value: row.quantity, on: { input: event => { row.quantity = event.target.value; resetCheck(); updateTotal(); } } });
  const price = h('input', { type: 'text', inputMode: 'decimal', readOnly: isReturn, 'aria-label': `第${index + 1}行单价`, placeholder: isReturn ? '历史价待核对' : row.quote?.source === 'MISSING' ? '请手工填写' : '读取价格中…', value: row.price, on: { input: event => { if (isReturn) return; markRowPriceEdited(row); row.price = event.target.value; row.manualPrice = true; row.zeroConfirmed = false; zeroLabel.hidden = row.price === '' || Number(row.price) !== 0; zeroLabel.querySelector('input').checked = false; resetCheck(); updateTotal(); } } });
  updateTotal();
  const source = row.quoteLoading ? `正在读取${isReturn ? '历史成交价' : isTestWorkbench() ? '测试参考价' : '最新客户价'}…` : row.quoteError ? `取价失败：${row.quoteError}` : !row.quote ? '请先补全客户、商品和单位' : isReturn ? returnPriceDescription(row.quote) : isTestWorkbench() ? testWorkbench.quoteDescription(row.quote, product) : canReviewElectronic() ? electronicPriceSource(row.quote, product) : row.quote.source === 'MISSING' ? '暂无客户价，需人工填写' : row.quote.source === 'CASE_DERIVED' ? '箱价拆瓶 · 已到角' : '已读取当前客户有效价';
  const packaging = isReturn && row.quote?.requiresPackagingConfirmation ? h('label', { class: 'check-label packaging-check' }, h('input', { type: 'checkbox', checked: Boolean(row.packagingConfirmed), 'aria-label': `第${index + 1}行包装瓶数确认`, on: { change: event => { row.packagingConfirmed = event.target.checked; resetCheck(); } } }), `历史单未冻结包装，现按商品资料每箱 ${row.quote.bottlesPerCase} 瓶；我已核对瓶数`) : null;
  return h('div', { class: 'line-card', 'data-row-key': row.key }, h('div', { class: 'line-top' }, `商品 ${String(index + 1).padStart(2, '0')}`, button('移除', () => { bill.items = bill.items.filter(item => item !== row); resetCheck(); render(); }, 'ghost', { disabled: bill.items.length === 1, 'aria-label': `移除第${index + 1}行商品` })), row.candidateProductName ? h('p', { class: 'candidate-hint' }, `原识别商品提示：${row.candidateProductName}`) : null, h('div', { class: `line-grid${isReturn ? ' return-line-grid' : ''}` }, field('商品名称', productSelect, presentation?.showProductName && product?.name.length > 20 ? product.name : null, 'product-field'), unitField, field(isReturn ? `退货数量${row.unit ? ` / ${row.unit}` : ''}` : '数量', quantity), field('单价 / 元', price, null, 'price-field')), h('div', { class: 'line-meta' }, h('span', { class: `price-source${['MISSING', 'AMBIGUOUS'].includes(row.quote?.source) || row.quoteError || !row.quote ? ' missing' : ''}` }, source), totalLabel), packaging, !isReturn ? zeroLabel : null, isReturn || isTestWorkbench() || canReviewElectronic() ? button(isReturn ? '重读历史价与可退数量' : canReviewElectronic() ? '重读客户价' : '重读测试参考价', () => { if (canReviewElectronic()) resetCheck(); void quoteBillLine(row, !row.manualPrice); }, 'ghost small', { disabled: busy || Boolean(pending) || row.quoteLoading }) : null, testWorkbench.packagingEditor(product));
}
function returnPriceDescription(quote, includeQuantity = true) {
  if (quote.source === 'MISSING') return '暂无该客户历史箱价，不能办理此项退货';
  if (quote.source === 'AMBIGUOUS') return '最近历史成交存在多个价格，需先核对，不能保存';
  const price = quote.source === 'HISTORY_CASE_DERIVED' ? `历史箱价 ¥${money(quote.casePriceCents)} ÷ ${quote.bottlesPerCase} 瓶，单瓶已四舍五入到角` : '已读取该客户历史箱价';
  return `${price}${quote.sourceOrderId ? ` · 取价记录 ${quote.sourceOrderId}${quote.sourceRevision ? ` / v${quote.sourceRevision}` : ''}` : ''}${includeQuantity ? ` · ${returnQuantityDescription(quote)}` : ''}`;
}
function returnQuantityDescription(quote) {
  const balance = quote?.returnQuantity;
  if (!balance) return '累计可退数量待服务端核验；未返回额度不代表无限可退';
  const valid = ['purchasedQuantity', 'returnedQuantity', 'availableQuantity'].every(key => typeof balance[key] === 'string' && /^(0|[1-9][0-9]*)$/.test(balance[key]) && !balance[key].endsWith('\n'));
  if (!valid || !['瓶', '条'].includes(balance.baseUnit)) return '累计可退数量回执不完整，请重读后核对；保存仍由服务端校验';
  return `累计已购 ${balance.purchasedQuantity}${balance.baseUnit} · 已退 ${balance.returnedQuantity}${balance.baseUnit} · 可退 ${balance.availableQuantity}${balance.baseUnit}${balance.canSave === false ? ' · 历史数量无法核定，暂不能保存' : ''}${balance.warnings?.length ? ' · 历史记录含警告，请核对' : ''}；整箱按冻结包装折算，重复行及并发提交由服务端合并校验`;
}
function renderCreate() {
  if (!bill) { bill = newBill(); addBillLine(); }
  const correction = Boolean(bill.correction);
  const chooseType = type => { if (bill.type !== type) { if (type === 'RETURN') beginReturn(); else beginSale(); } };
  const modeSwitch = isElectronicOnlyPhone() ? null : correction ? notice(`正在更正原销售单版本 ${bill.correction.expectedRevision}。保存后保留前后记录、冲回旧销售；非零更正单价成为以后售价。`, 'amber') : h('div', { class: 'segmented', role: 'group', 'aria-label': '开单类型' }, button('销售开单', () => chooseType('SALE'), '', { class: bill.type === 'SALE' ? 'active' : '' }), button('退货开单', () => chooseType('RETURN'), '', { class: bill.type === 'RETURN' ? 'active' : '' }));
  const sourceInfo = bill.sourceJobId ? h('section', { class: 'card form-card' }, badge('识别候选 · 必须人工核对', 'amber'), h('p', { class: 'helper section-spacer' }, `任务 ${bill.sourceJobId} · 候选版本 ${bill.candidateVersion}`), bill.candidateIssues.length ? h('ul', { class: 'candidate-issues' }, bill.candidateIssues.map(issue => h('li', {}, issue))) : null, bill.originalMessages.length ? h('details', { class: 'history' }, h('summary', {}, '查看转发原文'), bill.originalMessages.map(message => h('div', { class: 'history-item' }, message.text || (message.type === 'IMAGE' ? '图片消息' : message.type === 'VOICE' ? '语音消息' : '无文字内容'), message.media?.length ? h('p', {}, `附件 ${message.media.length} 份，按受控媒体引用保留`) : null))) : null) : null;
  return h('div', {}, pageHeading(correction ? '更正销售单' : bill.sourceJobId ? '人工核对开单' : bill.type === 'RETURN' ? '退货开单' : '图片开单', bill.type === 'RETURN' ? '选择客户与退回商品，按该客户历史箱价取价；散瓶除以每箱瓶数并四舍五入到角。' : bill.sourceJobId ? '识别结果只是候选；补全缺项、核对价格后再确认。' : isTestWorkbench() ? '真实客户与来源价仅用于测试；价格、包装可在手机补齐，下次测试复用。' : canCloudPrint() ? '填入识别结果或手工填写，核对后保存电子单。' : canReviewElectronic() ? '填入识别候选或手工填写，核对后保存试点电子单。' : '手工填写并核对，生成可下载的正式电子单。', link('查看订单 →', '#orders', 'text-link')), modeSwitch, sourceInfo,
    bill.type === 'RETURN' ? renderReturnForm() : renderSaleForm(),
    h('div', { class: 'section-spacer' }, notice(canCloudPrint() ? '电子单可保存到相册。普通打印和补打暂停。' : document.body.dataset.presentation === 'mobile' ? '文字与语音识别状态见开单内容区；识别只提供候选，需人工填入并保存。原生相册能力仍按 APK 实测。' : '文字与语音识别请使用手机版开单内容区；当前表单仍可手工填写。原生相册能力仍按 APK 实测。')));
}
function renderSaleForm() {
  const customer = byId(data.customers, bill.customerId);
  const customerSelect = select([{ value: '', label: '请选择客户' }, ...data.customers.map(item => ({ value: item.id, label: `${item.name}${item.address ? ` · ${item.address}` : ''}` }))], bill.customerId, event => { bill.customerId = event.target.value; bill.items.forEach(row => invalidateBillQuote(row, !bill.correction)); resetCheck(); render(); void quoteAllBillLines(!bill.correction); });
  const credit = h('input', { type: 'text', inputMode: 'decimal', value: bill.credit, on: { input: event => { bill.credit = event.target.value; resetCheck(); } } });
  const waiver = h('input', { type: 'text', inputMode: 'decimal', value: bill.waiver, on: { input: event => { bill.waiver = event.target.value; resetCheck(); } } });
  const modeField = bill.sourceJobId ? field('开单方式', select([{ value: 'PAPER', label: '纸质开单 · 确认后登记 1 份打印' }, { value: 'ELECTRONIC', label: '电子图片 · 保存后计销，不自动打印' }], bill.mode, event => { bill.mode = event.target.value; resetCheck(); render(); }), '纸质确认即计销；PDF 准备、设备出纸单独处理。', 'full') : null;
  return h('form', { on: { submit: event => { event.preventDefault(); void submitBill(event.submitter?.value || bill.mode || 'ELECTRONIC'); } } }, h('section', { class: 'card form-card' }, h('div', { class: 'section-label' }, h('span', {}, '1'), '选择客户'), h('div', { class: 'form-grid' }, field('客户名称', customerSelect), field('客户地址', h('input', { value: customer?.address || '未填写地址', readOnly: true })), modeField)),
    h('section', { class: 'card form-card bill-items-card' }, h('div', { class: 'section-label' }, h('span', {}, '2'), '商品明细'), h('div', {}, bill.items.map(renderBillLine)), button([icon('plus', 16), '添加商品'], () => { addBillLine(); render(); }, 'secondary small', { disabled: bill.items.length >= 100 })),
    h('div', { class: 'form-bottom' }, h('section', { class: 'card form-card' }, h('div', { class: 'section-label' }, h('span', {}, '3'), '抵扣与备注'), h('div', { class: 'form-grid' }, field('抵扣 / 元', credit), field('抹零 / 元', waiver), field('订单备注', h('textarea', { maxLength: 2000, value: bill.note, placeholder: '例如：送货时间、换盖说明', on: { input: event => { bill.note = event.target.value; resetCheck(); } } }), null, 'full'))), renderSubmitCard()));
}
function renderReturnForm() {
  const customer = byId(data.customers, bill.customerId);
  const customerSelect = select([{ value: '', label: '请选择退货客户' }, ...data.customers.map(item => ({ value: item.id, label: `${item.name}${item.address ? ` · ${item.address}` : ''}` }))], bill.customerId, event => { bill.customerId = event.target.value; bill.items.forEach(row => invalidateBillQuote(row)); resetCheck(); render(); void quoteAllBillLines(true); });
  return h('form', { on: { submit: event => { event.preventDefault(); void submitBill(); } } }, h('section', { class: 'card form-card' }, h('div', { class: 'section-label' }, h('span', {}, '1'), '选择退货客户'), h('div', { class: 'form-grid' }, field('客户名称', customerSelect), field('客户地址', h('input', { value: customer?.address || '未填写地址', readOnly: true })))), h('section', { class: 'card form-card bill-items-card' }, h('div', { class: 'section-label' }, h('span', {}, '2'), '退货商品明细'), h('div', {}, bill.items.map(renderBillLine)), button([icon('plus', 16), '添加退货商品'], () => { addBillLine(); render(); }, 'secondary small', { disabled: bill.items.length >= 100 })), h('div', { class: 'form-bottom' }, h('section', { class: 'card form-card' }, field('退货备注', h('textarea', { maxLength: 2000, value: bill.note, placeholder: '记录退货原因或说明', on: { input: event => { bill.note = event.target.value; resetCheck(); } } })), h('div', { class: 'section-spacer' }, notice(isTestWorkbench() ? '测试退货仅抵减本测试空间销售，不写真实云成交。按该客户确认订单累计已购减已退核验可退数量；并发提交以服务端原子校验为准。历史价只读，不改常规售价，不办理现金退款。' : '按该客户确认订单累计已购减已退核验可退数量；多行同商品合并校验，并发提交以服务端原子校验为准。历史价只读，不改常规售价，不办理现金退款。'))), renderSubmitCard()));
}
function customerReturnUnavailableReason() {
  return bill?.type === 'RETURN' && data.customerHistoryReturn?.canSave === false ? data.customerHistoryReturn.unavailableReason || '当前入口暂未开放退货保存，可保留填写；累计可退数量由服务端核验。' : '';
}
function renderSubmitCard() {
  const unavailableReason = customerReturnUnavailableReason();
  const review = canReviewElectronic();
  const incomplete = review && !electronicReady();
  const blocked = Boolean(unavailableReason) || review && (incomplete || !bill.checked);
  const legacyCheck = isLegacyWorkflow() || review ? h('label', { class: 'check-label' }, h('input', { id: 'bill-checked', type: 'checkbox', checked: bill.checked, disabled: incomplete || review && (busy || Boolean(pending)), on: { change: event => {
    bill.checked = event.target.checked && (!review || electronicReady()); updateElectronicReview();
  } } }), review ? '已核对客户、商品、数量、单位、单价和应收' : '已核对客户、商品、数量和单价') : null;
  const submit = (text, mode, secondary = false) => h('button', { type: 'submit', value: mode, class: `btn${secondary ? ' secondary' : ''}`, 'data-mutation': '', 'data-mutation-blocked': blocked, disabled: busy || Boolean(pending) || blocked, on: { click: () => { bill.mode = mode; } } }, icon(mode === 'PAPER' ? 'print' : 'check', 17), text);
  const directSale = bill.type === 'SALE' && !bill.correction && !bill.sourceJobId;
  const buttons = directSale ? h('div', { class: 'direct-submit-actions' }, submit(testPdfOnly() ? '保存测试电子单' : '保存电子单', 'ELECTRONIC'), (canPreparePaper() ? submit(testPdfOnly() ? '准备测试纸质单' : '纸质打印开单', 'PAPER', true) : null)) : submit(bill.correction ? '确认更正并保存' : bill.type === 'RETURN' ? isTestWorkbench() ? '确认测试退货并保存图片' : '确认退货并保存图片' : bill.mode === 'PAPER' ? '纸质打印开单' : '保存电子单', bill.mode);
  const directNote = canCloudPrint() ? '保存电子单只计销一次，不发送打印任务。' : testPdfOnly() ? '开单计入本地测试统计。纸质单仅生成测试PDF。'
    : canPreparePaper() ? '电子保存不自动打印。纸质开单准备1份PDF与打印任务，实际出纸另记。' : '保存后计入试点销售统计。';
  return h('section', { class: 'card form-card bill-submit-card' }, h('div', { class: 'section-label' }, h('span', {}, bill.type === 'RETURN' ? '3' : '4'), bill.type === 'RETURN' ? '确认退货' : '核对并开单'), h('div', { id: 'bill-summary' }, summary(estimateBill(), true, bill.type === 'RETURN')), h('div', { class: 'submit-area' }, unavailableReason ? notice(unavailableReason, 'amber') : null, legacyCheck, buttons, h('p', { class: 'summary-note' }, bill.correction ? '保留原版本并冲回，计入更正后的结果。' : bill.type === 'RETURN' ? isTestWorkbench() ? '测试退货只抵减本测试空间的销售，不写真实云成交，也不改变客户常规售价。' : '退货图片保存成功后抵减销售；不改变客户以后售价。' : directSale ? directNote : '确认即一次计销；PDF准备和实际出纸分别记录。')));
}
async function submitBill(modeOverride) {
  if (busy || pending) { if (pending) showMessage('请先核对上一笔提交结果。', true); return; }
  try {
    const unavailableReason = customerReturnUnavailableReason();
    if (unavailableReason) throw new Error(unavailableReason);
    if (isElectronicOnlyPhone() && (bill.type !== 'SALE' || bill.correction || bill.sourceJobId ||
        (modeOverride ?? bill.mode) !== 'ELECTRONIC')) throw new Error('此试点仅支持保存电子销售单。');
    if (canReviewElectronic() && !electronicReady()) throw new Error('请先补全客户、商品、数量、单位和单价，再核对应收。');
    if ((isLegacyWorkflow() || canReviewElectronic()) && !bill.checked) throw new Error('请先勾选人工核对。');
    if (bill.type === 'RETURN') {
      if (!byId(data.customers, bill.customerId) || !bill.items.length) throw new Error('请选择退货客户并添加退货商品。');
      const items = bill.items.map(row => {
        if (!byId(data.products, row.skuId) || !['箱', '瓶'].includes(row.unit) || !byId(data.products, row.skuId).units.includes(row.unit)) throw new Error('请逐行选择退货商品及箱或瓶单位。');
        if (row.quoteLoading || row.quoteError || !row.quote) throw new Error('历史成交价尚未读取，请稍候或重新选择商品重试。');
        if (row.quote.returnQuantity?.canSave === false) throw new Error('该商品历史数量无法核定，暂不能保存；客户和明细已保留，请重读历史价与累计可退数量。');
        if (!['HISTORY_CASE', 'HISTORY_CASE_DERIVED'].includes(row.quote.source) || row.quote.priceCents == null || !row.quote.version) throw new Error(returnPriceDescription(row.quote));
        if (row.quote.requiresPackagingConfirmation && !row.packagingConfirmed) throw new Error('请逐行核对并确认每箱瓶数。');
        const priceCents = parseCents(row.price, '退货单价');
        if (priceCents !== row.quote.priceCents) throw new Error('退货价格与历史报价不一致，请重新取价核对。');
        return { skuId: row.skuId, unit: row.unit, quantity: parseQuantity(row.quantity), priceCents, returnPriceVersion: row.quote.version, ...(row.quote.requiresPackagingConfirmation ? { packagingConfirmed: Boolean(row.packagingConfirmed) } : {}) };
      });
      await mutate('/api/returns', { operationId: operationId(), returnBasis: 'CUSTOMER_HISTORY', checked: true, customerId: bill.customerId, items, note: bill.note }, isTestWorkbench() ? '测试退货图片已保存，仅抵减本测试空间销售，不写真实云成交，原客户售价保持。' : '退货单图片已保存，已抵减销售，原客户售价保持。');
      return;
    }
    if (!bill.customerId || !bill.items.length) throw new Error('请选择客户并添加商品。');
    const items = bill.items.map(row => {
      if (!byId(data.products, row.skuId)) throw new Error('请逐行选择正式商品，不能用未识别商品自动开单。');
      if (!byId(data.products, row.skuId).units.includes(row.unit)) throw new Error('请逐行选择商品计价单位。');
      if (row.quoteLoading || !row.quote) throw new Error('商品客户价尚未读取，请稍候或重新选择商品重试。');
      const priceCents = parseCents(row.price, '商品单价');
      if (priceCents === 0 && !row.zeroConfirmed) throw new Error('0 元商品需要逐行明确确认。');
      return { ...(row.lineId ? { lineId: row.lineId } : {}), skuId: row.skuId, unit: row.unit, quantity: parseQuantity(row.quantity), priceCents, priceVersion: row.quote.version, manualPrice: row.manualPrice || Boolean(bill.correction), zeroConfirmed: row.zeroConfirmed };
    });
    const payload = { operationId: operationId(), customerId: bill.customerId, items, creditCents: parseCents(bill.credit, '抵扣'), waiverCents: parseCents(bill.waiver, '抹零'), note: bill.note };
    if (bill.correction) { payload.expectedRevision = bill.correction.expectedRevision; await mutate(`/api/orders/${encodeURIComponent(bill.correction.orderId)}/corrections`, payload, '更正已保存，前后版本已保留，旧销售已冲回。'); }
    else {
      payload.checked = true; payload.mode = modeOverride ?? bill.mode;
      if (!['ELECTRONIC', 'PAPER'].includes(payload.mode)) throw new Error('请选择电子保存或纸质打印开单。');
      if (bill.sourceJobId) {
        if (!isLegacyWorkflow()) throw new Error('当前使用APP直接开单，历史识别来源不能从此提交。');
        payload.sourceJobId = bill.sourceJobId; payload.candidateVersion = bill.candidateVersion;
      }
      if (bill.appRecognition != null) {
        if (isLegacyWorkflow() || bill.sourceJobId || !validAppRecognitionRef(bill.appRecognition)) throw new Error('APP识别关联无效，原填写保留，请重新识别并采用候选。');
        if (!(canReviewElectronic() || isTestWorkbench() || data.mode === 'FIRST_DEVICE_TEST' && data.appIntegratedTrial) || data.appRecognitionReview?.supported !== true || data.appRecognitionReview.scope !== 'TEST_ONLY') throw new Error('当前服务尚不支持APP识别纠错关联；原填写与关联已保留，请更新服务后再保存。');
        payload.appRecognition = { id: bill.appRecognition.id, version: bill.appRecognition.version };
      }
      await mutate(bill.sourceJobId ? '/api/sales' : '/api/app/sales', payload, payload.mode === 'PAPER' ? '纸质销售结果已返回，请核对本单打印准备状态。' : '电子单已保存，已计销一次。');
    }
  } catch (error) { showMessage(error.message, true); }
}
function beginCorrection(order) {
  if (isCustomerOnlyScope()) { showMessage('当前云客户窗口未接入销售更正，请使用原业务窗口。', true); return; }
  if (pending || busy) { showMessage('请先核对原提交结果。', true); return; }
  reviewGeneration += 1; loadingReviewJobId = null;
  bill = newBill(); bill.customerId = order.customerId; bill.credit = (order.totals.creditCents / 100).toFixed(2); bill.waiver = (order.totals.waiverCents / 100).toFixed(2); bill.note = order.note || ''; bill.correction = { orderId: order.id, expectedRevision: order.revision };
  bill.items = order.items.map(item => ({ key: operationId(), lineId: item.lineId, skuId: item.skuId, unit: item.unit, quantity: String(item.quantity), price: (item.priceCents / 100).toFixed(2), quote: null, manualPrice: false, zeroConfirmed: item.priceCents === 0, quoteLoading: false }));
  navigate('create'); void quoteAllBillLines(false);
}
function makeMasterEditor(kind, record = null) {
  const recognitionAliases = record?.recognitionAliases?.map(alias => ({ ...alias })) ?? null;
  return { kind, id: record?.id ?? null, expectedVersion: String(record?.version ?? 1), name: record?.name ?? '', address: record?.address ?? '', contact: record?.contact ?? '', phone: record?.phone ?? '', aliasesText: (record?.aliases ?? []).join('\n'), units: [...(record?.units ?? ['箱', '瓶'])], bottlesPerCase: String(record?.bottlesPerCase ?? 24), recognitionAliases };
}
async function saveMaster() {
  const editor = masterEditor;
  if (busy || pending || !editor) return;
  if (isCustomerCloud()) { showMessage('请在云客户资料页新增或修改客户；本模式不保存本机客户或商品。', true); return; }
  try {
    if (!editor.name.trim()) throw new Error('请填写名称。');
    const payload = { operationId: operationId(), name: editor.name.trim() };
    if (editor.id) { payload.id = editor.id; payload.expectedVersion = editor.expectedVersion; }
    if (editor.kind === 'customers') {
      if (!editor.address.trim()) throw new Error('请填写客户地址，用于区分同名客户。');
      Object.assign(payload, { address: editor.address.trim(), contact: editor.contact.trim(), phone: editor.phone.trim(), aliases: editor.aliasesText.split(/[\n,，]/).map(value => value.trim()).filter(Boolean) });
    } else {
      if (!editor.units.length) throw new Error('请至少选择一个计价单位。');
      Object.assign(payload, { units: [...editor.units], bottlesPerCase: parseQuantity(editor.bottlesPerCase) });
      if (editor.recognitionAliases !== null) {
        if (editor.recognitionAliases.some(alias => !alias.name.trim())) throw new Error('请填写商品别名，或移除空白行。');
        payload.recognitionAliases = editor.recognitionAliases.map(({ name, customerId }) => ({ name: name.trim(), customerId }));
      }
    }
    await mutate(`/api/${editor.kind}`, payload, editor.kind === 'customers' ? '客户资料已保存；同名客户按地址区分。' : '商品资料已保存，包装修改只影响后续派生价。');
  } catch (error) { showMessage(error.message, true); }
}
function renderProductAliases(editor) {
  const aliases = editor.recognitionAliases ?? [];
  const options = [{ value: '', label: '全部客户' },
    ...data.customers.map(item => ({ value: item.id, label: [item.name, item.address].filter(Boolean).join(' · ') }))];
  function addAlias() {
    editor.recognitionAliases ??= [];
    editor.recognitionAliases.push({ name: '', customerId: null });
    render();
    document.getElementById(`product-alias-${editor.recognitionAliases.length - 1}`)?.focus();
  }
  return h('section', { class: 'field full', 'aria-label': '商品别名' },
    h('span', {}, '商品别名'),
    aliases.map((alias, index) => h('div', { class: 'form-grid section-spacer' },
      field('别名名称', h('input', { id: `product-alias-${index}`, value: alias.name, required: true, maxLength: 200,
        on: { input: event => { alias.name = event.target.value; } } })),
      field('适用客户', select(options, alias.customerId, event => { alias.customerId = event.target.value || null; })),
      button('移除此别名', () => { aliases.splice(index, 1); render(); }, 'ghost small'))),
    h('div', { class: 'detail-actions' }, button('添加商品别名', addAlias, 'secondary small', { disabled: aliases.length >= 100 })));
}
function renderMasters() {
  if (isCustomerCloud()) return cloudCustomers.render();
  masterEditor ??= makeMasterEditor('customers');
  const editor = masterEditor;
  const customers = editor.kind === 'customers';
  const inputFor = (key, attrs = {}) => h('input', { value: editor[key], on: { input: event => { editor[key] = event.target.value; } }, ...attrs });
  const choose = id => { masterEditor = makeMasterEditor(editor.kind, byId(data[editor.kind], id) ?? null); render(); };
  const options = [{ value: '', label: customers ? '＋ 新增客户' : '＋ 新增商品' }, ...data[editor.kind].map(item => ({ value: item.id, label: customers ? `${item.name} · ${item.address || '地址未填'}` : item.name }))];
  const fields = customers ? [field('客户地址', inputFor('address', { required: true, maxLength: 500 }), '同名客户以地址区分。'), field('联系人', inputFor('contact', { maxLength: 100 })), field('联系电话', inputFor('phone', { type: 'tel', maxLength: 100 })), field('常用别名', h('textarea', { value: editor.aliasesText, placeholder: '每行一个，例如：好运店', on: { input: event => { editor.aliasesText = event.target.value; } } }), '不同客户可有相同别名；有歧义时必须人工选择。', 'full')] : [field('每箱瓶数', inputFor('bottlesPerCase', { type: 'number', inputMode: 'numeric', min: 1, step: 1, required: true }), '用于箱价拆瓶并四舍五入到角。'), h('div', { class: 'field full' }, h('span', {}, '可用计价单位'), h('div', { class: 'unit-options' }, ['箱', '瓶'].map(unit => h('label', { class: 'check-label' }, h('input', { type: 'checkbox', checked: editor.units.includes(unit), on: { change: event => { editor.units = event.target.checked ? [...new Set([...editor.units, unit])] : editor.units.filter(value => value !== unit); } } }), unit))))];
  if (!customers && data.mode !== 'FIRST_DEVICE_TEST') fields.push(renderProductAliases(editor));
  return h('div', {}, pageHeading('客户与商品', '维护正式主档；重名保留、版本冲突时重新核对。', link('客户调价 →', '#prices', 'text-link')), h('div', { class: 'segmented', role: 'group', 'aria-label': '主档类别' }, button('客户资料', () => { masterEditor = makeMasterEditor('customers'); render(); }, '', { class: customers ? 'active' : '' }), button('商品资料', () => { masterEditor = makeMasterEditor('products'); render(); }, '', { class: customers ? '' : 'active' })),
    h('section', { class: 'card form-card' }, field(customers ? '选择客户或新增' : '选择商品或新增', select(options, editor.id ?? '', event => choose(event.target.value))), h('div', { class: 'detail-actions section-spacer' }, button(customers ? '新增客户' : '新增商品', () => choose(''), 'secondary small'), editor.id ? button('重新载入当前记录', async () => { try { await refresh(false); if (masterEditor !== editor) return; choose(editor.id); clearMessage(); } catch (error) { showMessage(error.message, true); } }, 'ghost') : null), editor.id ? h('p', { class: 'helper section-spacer' }, `记录 ${editor.id} · 当前编辑版本 ${editor.expectedVersion}`) : null),
    h('form', { class: 'card form-card', on: { submit: event => { event.preventDefault(); void saveMaster(); } } }, h('fieldset', { class: 'master-fieldset', 'data-mutation': '', disabled: busy || Boolean(pending) }, h('div', { class: 'section-label' }, editor.id ? '修改资料' : customers ? '新增客户' : '新增商品'), h('div', { class: 'form-grid' }, field(customers ? '客户名称' : '商品名称', inputFor('name', { required: true, maxLength: 200 })), fields), h('div', { class: 'detail-actions section-spacer' }, h('button', { type: 'submit', class: 'btn', 'data-mutation': '', disabled: busy || Boolean(pending) }, '保存资料')))), notice(customers ? '这里维护客户身份和别名，不会授权其成为转单人或管理账号。版本冲突时保留当前填写内容，点击“重新载入当前记录”后再核对。' : '包装和单位修改影响后续取价；已确认订单和单据保持冻结。当前不开放删除历史商品或改动历史单。'));
}
function renderPrices() {
  if (isCustomerOnlyScope()) return cloudCustomers.render();
  if (!priceEditor) {
    priceEditor = { customerId: data.customers[0]?.id ?? '', skuId: data.products[0]?.id ?? '', unit: data.products[0]?.units[0] ?? '箱', quote: null, price: '', loading: false };
    queueMicrotask(() => loadPrice());
  }
  const editor = priceEditor;
  const product = byId(data.products, editor.skuId);
  const reload = () => { editor.quote = null; editor.price = ''; void loadPrice(); render(); };
  if (isElectronicOnlyPhone()) return h('div', {}, pageHeading('客户查询', '合成试点 · 客户和价格只读'),
    h('section', { class: 'card form-card price-editor' }, h('h2', { class: 'section-label' }, '客户价'),
      field('商品名称', select(data.products.map(item => ({ value: item.id, label: item.name })), editor.skuId, event => {
        editor.skuId = event.target.value; editor.unit = byId(data.products, editor.skuId).units[0]; reload();
      })),
      field('计价单位', select((product?.units ?? []).map(value => ({ value, label: value })), editor.unit, event => { editor.unit = event.target.value; reload(); })),
      h('p', {}, editor.loading ? '正在读取客户价…' : editor.quote?.source === 'MISSING' ? '暂无客户价' :
        editor.quote ? electronicPriceSource(editor.quote, product) : '价格待查询')));
  const priceInput = h('input', { type: 'text', inputMode: 'decimal', value: editor.price, 'aria-label': '编辑客户单价', placeholder: '输入新单价', disabled: editor.loading || !editor.quote, on: { input: event => { editor.priceEditGeneration = (editor.priceEditGeneration ?? 0) + 1; editor.price = event.target.value; } } });
  const step = direction => { try { const value = Math.max(0, parseCents(priceInput.value || '0') + direction * 100); editor.priceEditGeneration = (editor.priceEditGeneration ?? 0) + 1; editor.price = (value / 100).toFixed(2); priceInput.value = editor.price; } catch (error) { showMessage(error.message, true); } };
  const save = async () => { try { if (!editor.quote) throw new Error('请先读取当前价格。'); const priceCents = parseCents(editor.price, '客户价'); if (!priceCents) throw new Error('常规客户价不能保存为 0。0 元商品请在开单时单独确认。'); await mutate('/api/prices/save', { operationId: operationId(), customerId: editor.customerId, skuId: editor.skuId, unit: editor.unit, priceCents, expectedVersion: editor.quote.version }, isTestWorkbench() ? '测试客户价已保存，下次测试复用；云来源价未修改。' : '客户价已保存，后续开单按新价读取。'); } catch (error) { showMessage(error.message, true); } };
  const restore = async () => { if (!editor.quote?.canRestore) return; await mutate('/api/prices/restore', { operationId: operationId(), customerId: editor.customerId, skuId: editor.skuId, unit: editor.unit, expectedVersion: editor.quote.version }, '已恢复至最近一次调价前有效价，原调价记录保留。'); };
  return h('div', {}, pageHeading(isTestWorkbench() ? '测试客户价格与包装' : '客户价格', isTestWorkbench() ? '人工补齐仅在本测试空间持续复用，不修改云来源价与包装。' : '按客户、商品和单位保存价格，已确认历史单保持原样。', link(isTestWorkbench() ? '云客户维护 →' : '客户与商品 →', '#masters', 'text-link')), h('div', { class: 'price-editor' }, h('section', { class: 'card form-card' }, h('div', { class: 'section-label' }, h('span', {}, '1'), '选择客户与商品'), h('div', { class: 'form-grid' }, field('客户名称', select(data.customers.map(item => ({ value: item.id, label: [item.name, item.address].filter(Boolean).join(' · ') })), editor.customerId, event => { editor.customerId = event.target.value; reload(); })), field('商品名称', select(data.products.map(item => ({ value: item.id, label: item.name })), editor.skuId, event => { editor.skuId = event.target.value; editor.unit = byId(data.products, editor.skuId).units[0]; reload(); })), field('计价单位', select((product?.units ?? []).map(value => ({ value, label: value })), editor.unit, event => { editor.unit = event.target.value; reload(); })))),
      h('section', { class: 'card form-card' }, h('div', { class: 'section-label' }, h('span', {}, '2'), isTestWorkbench() ? '补齐/调整测试价' : '调整客户售价'), h('div', { class: 'price-display' }, h('div', {}, h('div', { class: 'price-label' }, isTestWorkbench() ? '当前测试参考/人工价' : '当前有效单价'), h('div', { class: 'price-current' }, editor.loading ? '读取中…' : editor.quote?.priceCents == null ? '暂无价格' : `¥${money(editor.quote.priceCents)}`, h('small', {}, ` / ${editor.unit}`))), badge(isTestWorkbench() ? testWorkbench.quoteDescription(editor.quote, product) : editor.quote?.source === 'CASE_DERIVED' ? '箱价拆瓶 · 到角' : editor.quote?.source === 'MISSING' ? '待人工建价' : '客户有效价', editor.quote?.source === 'MISSING' ? 'amber' : '')),
        h('div', { class: 'price-label' }, '新单价 / 元'), h('div', { class: 'stepper' }, button('−1', () => step(-1), '', { 'aria-label': '单价减1元', disabled: editor.loading || !editor.quote }), priceInput, button('＋1', () => step(1), '', { 'aria-label': '单价加1元', disabled: editor.loading || !editor.quote })), h('p', { class: 'helper' }, '加减按钮每次 1 元；点击保存后生效。'), h('div', { class: 'price-buttons section-spacer' }, button(isTestWorkbench() ? '保存测试价格' : '保存新价格', save, '', { 'data-mutation': '', 'data-mutation-blocked': editor.loading || !editor.quote, disabled: busy || editor.loading || !editor.quote || Boolean(pending) }), button(editor.quote?.canRestore ? `小恢复 · ¥${money(editor.quote.restorePriceCents)}` : '小恢复 · 暂无前价', restore, 'secondary small', { 'data-mutation': '', 'data-mutation-blocked': !editor.quote?.canRestore, disabled: busy || !editor.quote?.canRestore || Boolean(pending) }))), testWorkbench.packagingEditor(product), notice('小恢复回到最近一次已保存调价前的有效价，并保留新事件。不会修改历史单，也不会把其他客户的价格一起改动。')));
}
async function loadPrice(replacePrice = true) {
  const editor = priceEditor; if (!editor?.customerId || !editor.skuId) return;
  const identity = `${editor.customerId}:${editor.skuId}:${editor.unit}`;
  const requestGeneration = (editor.requestGeneration ?? 0) + 1;
  const priceEditGeneration = editor.priceEditGeneration ?? 0;
  editor.requestIdentity = identity; editor.requestGeneration = requestGeneration; editor.loading = true;
  const isCurrent = () => priceEditor === editor && editor.requestIdentity === identity && editor.requestGeneration === requestGeneration;
  try {
    const quote = await request(`/api/prices?${new URLSearchParams({ customerId: editor.customerId, skuId: editor.skuId, unit: editor.unit })}`);
    if (!isCurrent()) return;
    editor.quote = quote;
    if (replacePrice && (editor.priceEditGeneration ?? 0) === priceEditGeneration) editor.price = quote.priceCents == null ? '' : (quote.priceCents / 100).toFixed(2);
  } catch (error) { if (isCurrent()) showMessage(error.message, true); }
  finally { if (isCurrent()) { editor.loading = false; if (route === 'prices') render(); } }
}
function candidateFields(item, products) {
  const product = byId(products, item?.skuId);
  return { skuId: product?.id ?? '', unit: product?.units.includes(item?.unit) ? item.unit : '', quantity: Number.isSafeInteger(item?.quantity) && item.quantity > 0 ? String(item.quantity) : '', candidateProductName: typeof item?.productName === 'string' ? item.productName : '' };
}
async function openReviewJob(jobId) {
  const generation = ++reviewGeneration; loadingReviewJobId = jobId; clearMessage(); render();
  try {
    const result = await request(`/api/review-jobs/${encodeURIComponent(jobId)}`);
    if (generation !== reviewGeneration || route !== 'pending') return;
    if (result.sourceJobId !== jobId || typeof result.candidateVersion !== 'string' || !result.candidateVersion || !Array.isArray(result.draft?.items)) throw new Error('候选草稿不完整，暂不能进入确认。请刷新待核状态。');
    const next = newBill(); next.mode = 'PAPER';
    next.customerId = byId(data.customers, result.draft.customerId)?.id ?? '';
    next.sourceJobId = result.sourceJobId; next.candidateVersion = result.candidateVersion;
    next.candidateIssues = Array.isArray(result.issues) ? result.issues.filter(issue => typeof issue === 'string') : [];
    next.originalMessages = Array.isArray(result.originalMessages) ? result.originalMessages : [];
    next.items = result.draft.items.map(item => ({ key: operationId(), ...candidateFields(item, data.products), price: '', quote: null, manualPrice: false, zeroConfirmed: false, quoteLoading: false }));
    bill = next; navigate('create'); void quoteAllBillLines(true);
  } catch (error) { if (generation === reviewGeneration) showMessage(error.message, true); }
  finally { if (generation === reviewGeneration) { loadingReviewJobId = null; if (route === 'pending') render(); } }
}
async function refreshBatches() {
  try {
    await Promise.all([refresh(false), intakeStatus.load()]);
    if (route === 'pending') render();
  } catch (error) { if (route === 'pending') showMessage(error.message, true); }
}
function renderBatches() {
  const batches = [...data.batches].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const cards = batches.map(batch => {
    const job = data.jobs.find(row => row.batchId === batch.id);
    const needsReview = job?.status === 'AWAITING_REVIEW';
    const status = needsReview ? '识别候选 · 待人工核对' : job?.status === 'REVIEWED' ? '已人工核对开单' : job?.status === 'WAITING_EDGE' ? '等待 Jetson 识别' : job?.status === 'LEASED' ? '设备识别处理中' : batch.status === 'OPEN' ? batch.deadline ? '正在组单' : '等待商品消息' : '批次已封存';
    return h('section', { class: 'card batch-card' }, h('div', { class: 'batch-head' }, h('h3', {}, batch.customerHint || '待识别客户'), badge(status, needsReview || job?.status !== 'REVIEWED' ? 'amber' : '')), h('p', { class: 'batch-meta' }, `${dateText(batch.createdAt)} · ${batch.productCount ?? 0} 条商品消息`, h('br'), batch.deadline && batch.status === 'OPEN' ? `静默截止：${dateText(batch.deadline)}` : job ? `识别任务：${job.id}` : '暂无识别任务'), needsReview ? h('div', { class: 'detail-actions section-spacer' }, button(loadingReviewJobId === job.id ? '正在读取候选…' : '人工核对开单', () => openReviewJob(job.id), '', { disabled: loadingReviewJobId !== null || busy || Boolean(pending) })) : job?.reviewOrderId && byId(data.orders, job.reviewOrderId) ? h('div', { class: 'detail-actions section-spacer' }, button('查看已确认单', () => openOrder(byId(data.orders, job.reviewOrderId)), 'secondary small')) : null, h('div', { class: 'section-spacer' }, notice(needsReview ? '识别候选尚未计销。进入核对页补齐客户、商品、单位、数量和价格，再明确确认；不会自动开单。' : job?.status === 'WAITING_EDGE' ? '消息已存云端并完成组单，尚未收到设备识别结果，暂不能确认销售。' : '组单和识别本身不计销、不打印。已确认结果保留任务与订单关联。')));
  });
  const sampleCount = data.sampleCount ?? data.correctionSampleCount;
  return h('div', {}, pageHeading('待核订单', '先识别，再由老板核对；缺少真实识别结果时保持等待。', button('刷新状态', () => { void refreshBatches(); }, 'secondary')), cards.length ? cards : null, intakeStatus.render(), !cards.length ? notice('暂无已组单批次，等待消息见上方收单状态。') : null, typeof sampleCount === 'number' ? h('div', { class: 'section-spacer' }, notice(`已记录纠错样本 ${sampleCount} 条。样本记录不代表模型已训练或上线。`)) : null, h('div', { class: 'section-spacer' }, notice('图片、语音及真实纠错训练仍在首期范围。此页显示服务端实际批次，不用预设文字模拟模型识别结果。')));
}
const diagnosticStatuses = Object.freeze({ OK: '本项通过', ATTENTION: '需要留意', ERROR: '检查异常', NOT_VERIFIED: '未验证', NOT_CONNECTED: '未接入', NOT_CHECKED: '未检查' });
const legacyDiagnosticItemIds = ['LOCAL_SERVICE', 'DATA', 'DOCUMENT_PNG', 'DOCUMENT_PDF', 'CLOUD', 'WECHAT', 'JETSON', 'PRINTER', 'NOTIFICATION', 'ALBUM'];
const legacyDiagnosticQueues = [['waitingRecognition', '等待识别'], ['awaitingReview', '待人工核对'], ['expiredInferenceLeases', '识别领取已过期'], ['uncertainPrints', '打印结果不确定'], ['awaitingPaperConfirmation', '等待人工看纸'], ['uncalibratedPrints', '套打尚未校准']];
const diagnosticItemIds = () => legacyDiagnosticItemIds.filter(id => isLegacyWorkflow() || id !== 'WECHAT');
const diagnosticQueues = () => legacyDiagnosticQueues.filter(([key]) => isLegacyWorkflow() || !['waitingRecognition', 'awaitingReview', 'expiredInferenceLeases'].includes(key));
function diagnosticTime(value) {
  return value && Number.isFinite(new Date(value).valueOf()) ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(value)) : '无可核对时间';
}
function validDiagnosticResult(result) {
  const itemIds = diagnosticItemIds();
  return result?.scope === 'LOCAL_DEVELOPMENT' && typeof result.diagnosticId === 'string' && typeof result.dataAvailable === 'boolean' && typeof result.checkedAt === 'string' && Number.isFinite(new Date(result.checkedAt).valueOf()) && Array.isArray(result.items) && result.items.length === itemIds.length && itemIds.every(id => result.items.filter(item => item?.id === id && Object.hasOwn(diagnosticStatuses, item.status) && ['label', 'reason', 'advice'].every(key => typeof item[key] === 'string')).length === 1) && result.queues && diagnosticQueues().every(([key]) => result.queues[key] === null || (Number.isSafeInteger(result.queues[key]) && result.queues[key] >= 0));
}
async function loadDiagnostics() {
  if (diagnosticQuery.loading) return;
  const generation = ++diagnosticQuery.generation;
  diagnosticQuery.loading = true; diagnosticQuery.error = null;
  if (diagnosticQuery.result) diagnosticQuery.stale = true;
  if (route === 'diagnostics') render();
  try {
    const result = await request('/api/diagnostics', { method: 'GET' });
    if (generation !== diagnosticQuery.generation) return;
    if (!validDiagnosticResult(result)) { const error = new Error('自检结果不完整，本次未完成，请重新自检。'); error.known = true; throw error; }
    diagnosticQuery.result = result; diagnosticQuery.stale = route !== 'diagnostics';
  } catch (error) {
    if (generation === diagnosticQuery.generation) diagnosticQuery.error = error.known ? error.message : '暂时无法读取自检结果，请检查本地服务后重试。';
  } finally {
    if (generation === diagnosticQuery.generation) {
      diagnosticQuery.loading = false;
      if (route === 'diagnostics') render();
    }
  }
}
function renderDiagnostics() {
  const { result, loading, error, stale } = diagnosticQuery;
  const start = button(loading ? '正在自检…' : result ? '重新自检' : '开始自检', () => { void loadDiagnostics(); }, '', { disabled: loading, 'aria-label': loading ? '正在自检' : result ? '重新自检' : '开始自检' });
  const intro = notice('自检只读取现有状态，不会修改订单和价格、清空任务或重新打印。外部连接和手机原生能力仍需实际验证。');
  const state = h('div', { class: 'diagnostic-run-state', role: 'status', 'aria-live': 'polite' }, loading ? notice(result ? '正在重新自检，下方保留上次结果；本次结果尚未完成。' : '正在读取本次自检结果，请稍候。', 'amber') : error ? notice(`本次自检未完成：${error}${result ? ' 下方为上次结果，不能代表当前状态。' : ''}`, 'amber') : null);
  if (!result) return h('div', {}, pageHeading('连接自检', '查看每项检查结果、任务积压及处理建议。', start), intro, state, h('section', { class: 'card form-card diagnostic-empty' }, empty(error ? '本次未取得完整结果，可重新自检。' : loading ? '正在自检，尚未得出结论。' : '尚未开始自检。点击“开始自检”后查看实际结果。', 'check')));
  const heading = stale || error || loading ? '上次完成的自检结果' : '本次自检结果';
  const queues = h('section', { class: 'card form-card' }, h('h2', {}, '待处理任务'), h('p', { class: 'helper section-spacer' }, '以下按任务或打印请求计数；查看结果不会自动处理任务。'), h('div', { class: 'diagnostic-queue-grid' }, diagnosticQueues().map(([key, label]) => h('div', { class: 'diagnostic-queue' }, h('span', {}, label), h('strong', {}, result.queues[key] === null ? '未知' : result.queues[key])))), h('div', { class: 'detail-actions section-spacer' }, isLegacyWorkflow() ? button('查看待核订单', () => navigate('pending'), 'secondary') : null, button('查看打印任务', () => navigate('printing'), 'secondary')));
  const items = result.items.map(item => h('article', { class: `card form-card diagnostic-item diagnostic-${item.status.toLowerCase()}` }, h('div', { class: 'diagnostic-item-head' }, h('h2', {}, item.label), h('span', { class: `diagnostic-status diagnostic-status-${item.status.toLowerCase()}` }, diagnosticStatuses[item.status])), h('p', { class: 'helper diagnostic-evidence' }, `检查时间：${diagnosticTime(result.checkedAt)}`), h('p', { class: 'diagnostic-reason' }, item.reason), h('p', { class: 'diagnostic-advice' }, h('strong', {}, '处理建议：'), item.advice), item.evidenceAt ? h('p', { class: 'helper diagnostic-evidence' }, `依据记录时间：${diagnosticTime(item.evidenceAt)}${['JETSON', 'PRINTER'].includes(item.id) ? '；不代表设备现在在线。' : '。'}`) : null));
  return h('div', {}, pageHeading('连接自检', '查看每项检查结果、任务积压及处理建议。', start), intro, state, h('section', { class: 'card form-card diagnostic-result-heading' }, h('h2', {}, heading), h('p', { class: 'diagnostic-time' }, `检查时间：${diagnosticTime(result.checkedAt)}`), h('p', { class: 'helper diagnostic-id' }, '诊断编号：', h('span', {}, result.diagnosticId)), h('p', { class: 'helper' }, `本地开发环境检查；本项通过只代表所述范围，不代表阿里云、${isLegacyWorkflow() ? '企业微信、' : ''}Jetson、打印机或华为原生能力已验收。`), !result.dataAvailable ? h('div', { class: 'section-spacer' }, notice('订单数据暂不可读取，队列数量未知，不能据此认定没有待处理任务。', 'amber')) : null), queues, h('div', { class: 'diagnostic-items' }, items));
}
const defaultScreens = { home: renderHome, orders: renderOrders, create: renderCreate, prices: renderPrices, masters: renderMasters, pending: renderBatches, printing: renderPrinting, diagnostics: renderDiagnostics, sources: () => sourcePairing.render() };
function selectPriceCustomer(customerId) {
  if (isCustomerOnlyScope()) { void cloudCustomers.select(customerId); return; }
  if (!byId(data.customers, customerId)) return;
  priceEditor ??= { skuId: data.products[0]?.id ?? '', unit: data.products[0]?.units[0] ?? '箱', price: '', quote: null, loading: false };
  priceEditor.customerId = customerId; priceEditor.quote = null; priceEditor.price = '';
  void loadPrice(); render();
}
export const ui = Object.freeze({
  h, icon, button, link, badge, notice, money, dateText, byId, card, empty,
  navigate, openOrder, beginSale, beginCorrection, refresh, showMessage, clearMessage, retryPending, resetCheck,
  recognitionTrialScope, isElectronicOnlyPhone, canReviewElectronic, currentElectronicCsrf, canCloudPrint, openTrialCard, trialSummary,
  request, mutate, operationId, isLegacyWorkflow, isCustomerCloud, isCustomerOnlyScope, isTestWorkbench, beginTestSale, testLabel, billFingerprint, validAppRecognition, applyAppRecognition, clearAppRecognition,
  rerender: render,
  state: () => ({ data, route, detailOrderId, bill, priceEditor, masterEditor, statsQuery, orderQuery, busy, pending }),
  printStatus,
  statsControls: renderStatsControls,
  ensureStats: () => { if (statsQuery.period !== 'all' && !statsQuery.result && !statsQuery.loading && !statsQuery.error) void loadPeriodStats(); },
  billEstimate: estimateBill,
  summary,
  selectPriceCustomer,
  editMaster: (kind, id = null) => { if (!['customers', 'products'].includes(kind)) return; if (isCustomerCloud()) { if (kind === 'customers') void cloudCustomers.openEditor(id); else showMessage('来源商品包装仍待核对，本页只维护云客户资料。', true); return; } masterEditor = makeMasterEditor(kind, byId(data[kind], id) ?? null); },
  masterForm: () => renderMasters().querySelector('form'),
  customerOrders: customerId => { if (isCustomerCloud()) { showMessage('云客户来源资料尚未关联销售订单。', true); return; } orderQuery.customerId = customerId; orderQuery.from = ''; orderQuery.to = ''; orderFilter = 'ALL'; void loadOrderQuery(); navigate('orders'); },
  beginReturn,
});
const sourcePairing = createSourcePairingPage(ui);
const intakeStatus = createIntakeStatusPanel(ui);
const cloudCustomers = createCloudCustomersPanel(ui);
const testWorkbench = createTestWorkbench(ui);
export function startApp(options = {}) {
  if (started) return;
  started = true; presentation = options.presentation ?? null;
  for (const event of ['input', 'change']) document.addEventListener(event, () => { queueMicrotask(saveTrialDraft); });
  window.addEventListener('pagehide', saveTrialDraft);
  window.addEventListener('pagehide', () => { electronicView++; });
  document.addEventListener('visibilitychange', () => { if (document.hidden) electronicView++; });
  document.querySelector('#date-label').textContent = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric', weekday: 'short' }).format(new Date());
  document.querySelector('#refresh-button').addEventListener('click', async event => { const refreshButton = event.currentTarget; refreshButton.disabled = true; try { if (route === 'diagnostics') await loadDiagnostics(); else if (route === 'sources') await sourcePairing.load(); else if (route === 'pending') await refreshBatches(); else { await refresh(); showMessage('数据已刷新。'); } } catch (error) { showMessage(error.message, true); } finally { refreshButton.disabled = false; } });
  window.addEventListener('hashchange', () => {
    electronicView++;
    const requested = location.hash.slice(1);
    const target = availableRoutes()[requested] ? requested : 'home';
    if (requested !== target) history.replaceState(null, '', `#${target}`);
    if (target !== route) {
      if (target !== 'create') clearTrialDraft();
      if (route === 'diagnostics' && diagnosticQuery.result) diagnosticQuery.stale = true;
      if (route === 'pending') intakeStatus.markStale();
      detailOrderId = null;
      if (loadingReviewJobId) { reviewGeneration += 1; loadingReviewJobId = null; }
    }
    route = target; clearMessage(); render(); window.scrollTo({ top: 0 });
  });
  route = availableRoutes()[location.hash.slice(1)] ? location.hash.slice(1) : 'home';
  renderPending();
  refresh().catch(error => { main.replaceChildren(h('section', { class: 'card form-card' }, h('h2', {}, '工作台暂未连接'), h('p', { class: 'helper section-spacer' }, error.message), button('重新连接', () => location.reload(), 'secondary section-spacer'))); });
  setInterval(() => { if (!busy && !document.hidden) { if (route === 'pending') void refreshBatches(); else if (route === 'home') refresh().catch(() => {}); } }, 20000);
}
if (document.body.dataset.presentation !== 'mobile') startApp();
