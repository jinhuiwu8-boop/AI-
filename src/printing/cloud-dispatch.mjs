import { createHash } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

// One bound, synthetic pilot. No edge lease, arbitrary uploaded files or public
// PDF URLs. The existing print service owns frozen bytes and paper decisions.
const profile = 'W49_TRIAL';
const capability = Object.freeze({ profile, printer: 'Canon iP110 series', port: 'USB1', copies: 1 });
const hash = data => createHash('sha256').update(data).digest('hex');
const canonical = value => JSON.stringify(value, (_, obj) => obj && typeof obj === 'object' && !Array.isArray(obj)
  ? Object.fromEntries(Object.keys(obj).sort().map(key => [key, obj[key]])) : obj);
const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const terminal = new Set(['SUCCEEDED', 'REVOKED', 'FAILED']);
const fail = (code, message, status = 409) => { throw new DomainError(code, message, status); };
const check = (value, code, message, status) => { if (!value) fail(code, message, status); };
const badInput = () => fail('PRINT_INVALID_INPUT', '请从原订单重新核对打印操作。', 400);
const latest = (state, orderId, revision) => state.printAttempts.filter(a =>
  a.orderId === orderId && a.revision === revision && a.status !== 'SUPERSEDED').at(-1);
const byId = (state, id) => state.printAttempts.find(a => a.id === id);
const active = a => ['SUBMIT_INTENT', 'PENDING_DEVICE'].includes(a.status) && Boolean(a.cloud);
const safeTaskId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);

function validateInput(input) {
  if (!input || !uuid(input.operationId) || !uuid(input.orderId) ||
      !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1 ||
      !['PRINT','REPRINT','PAPER','QUERY'].includes(input.action)) badInput();
  const fields = ['action','operationId','orderId','expectedRevision'];
  if (input.action !== 'PRINT') {
    if (!uuid(input.attemptId)) badInput();
    fields.push('attemptId');
  }
  if (input.action === 'PRINT' || input.action === 'REPRINT') {
    if (input.cloudConsent !== 'TEST_USB1') badInput();
    fields.push('cloudConsent');
  }
  if (input.action === 'PAPER') {
    if (typeof input.printed !== 'boolean') badInput();
    fields.push('printed');
    if (!input.printed) {
      if (input.queueChecked !== true) badInput();
      fields.push('queueChecked');
    }
  }
  if (Object.keys(input).some(key => !fields.includes(key))) badInput();
}

function checkOrder(state, id, revision, scope) {
  const o = state.orders.find(row => row.id === id);
  check(o?.type === 'SALE' && o.revision === revision, 'ORDER_VERSION_CONFLICT', '销售单已变化，请打开最新版本。');
  const scoped = (o.testWorkspaceId === scope.workspaceId && o.sourceCloudInstanceId === scope.cloudInstanceId);
  const legacy = o.testWorkspaceId == null && o.sourceCloudInstanceId == null && !o.appRecognition;
  check(state.uiScope === 'FIRST_DEVICE_TEST' && o.testOnly === true && (scoped || legacy) &&
    !o.sourceJobId && ['PAPER','ELECTRONIC'].includes(o.mode),
  'PRINT_SCOPE', '仅限本试点的合成销售单。');
  const events = state.salesEvents.filter(row => row.orderId === id && row.revision === revision && row.type === 'SALE');
  const { revisions, ...current } = o;
  const frozen = revisions?.find(row => row.revision === revision);
  check(frozen && revisions.filter(row => row.revision === revision).length === 1 &&
    canonical(frozen) === canonical(current) && events.length === 1 &&
    (events[0].testWorkspaceId ?? null) === (o.testWorkspaceId ?? null) &&
    (events[0].sourceCloudInstanceId ?? null) === (o.sourceCloudInstanceId ?? null) &&
    events[0].testOnly === true && events[0].customerId === o.customerId &&
    events[0].amountCents === o.totals.goodsCents && events[0].receivableCents === o.totals.receivableCents,
  'PRINT_SNAPSHOT_MISMATCH', '原单、冻结版本或销售记录不一致，未派单。');
  return frozen;
}

// Explicit codes only. Vendor errors may embed authenticated URLs.
const reasons = Object.freeze({
  LIANKE_OFFLINE: '云盒不在线，请检查店内电源和无线网络。',
  LIANKE_PRINTER_BUSY: '佳能 iP110 正忙。请等电源灯常亮、警告灯熄灭后再从原单操作。',
  LIANKE_PRINTER_NOT_READY: '打印机未就绪，请检查警告灯、纸张、墨量和暂停状态。',
  LIANKE_USB1_UNCONFIRMED: '云盒识别到佳能 iP110，但未确认可用。请检查电源灯和 USB1 占用情况。',
  LIANKE_HISTORY_UNCLEAR: '无法确认云盒上的任务都已结束，请先查看云盒任务记录。',
  LIANKE_DEVICE_MISMATCH: '云盒型号与本次试点不符。',
  LIANKE_PRINTER_MISMATCH: 'USB1 打印机或驱动与佳能 iP110 不符。',
  LIANKE_USB1_UNAVAILABLE: '未找到 USB1 上的唯一打印机。',
  LIANKE_API_UNAVAILABLE: '云盒的开放平台授权未生效或已到期。',
  LIANKE_PARAMS_UNSUPPORTED: '驱动尚未确认支持本次打印参数。',
  LIANKE_PREFLIGHT_FAILED: '无法核实厂商服务或授权，请稍后检查。',
  PRINT_DOCUMENT_MISMATCH: '原单打印文件校验失败。',
});
const messages = {
  CHECKING: '正在核对云盒和打印机，请稍后刷新。',
  SUBMITTING: '正在派单，请勿重复打印。',
  ACCEPTED: '厂商已接单，请查看实际出纸情况。',
  PENDING: '厂商仍在处理，暂不补打。',
  SUCCEEDED: '厂商报告任务完成，请核对实纸。',
  REVOKED: '厂商报告任务已取消，请确认是否出纸。',
  FAILED: '厂商报告任务失败，请核对出纸和队列。',
  UNKNOWN: '派单结果待核。请先检查云盒队列和实纸，不会自动重发。',
  REJECTED: '厂商未受理，请核对设备和打印权限。',
  PREFLIGHT_FAILED: '打印前检查未通过，请检查云盒、USB1、纸张和服务授权。尚未派单。',
  NOT_SENT: '打印尚未发送，请核对原单，不要再开单。',
};
function present(a) {
  const cloudStatus = a.cloud?.state ?? 'NOT_SENT';
  const canConfirm = ['SPOOLER_ACCEPTED','UNCERTAIN'].includes(a.status);
  const canQuery = canConfirm && Boolean(a.cloud?.taskId) && !terminal.has(cloudStatus);
  const message = a.status === 'PAPER_CONFIRMED' ? '已人工确认出纸。'
    : a.status === 'PAPER_NOT_PRINTED' ? '已人工确认未出纸。补打沿用原单，不重复计销。'
    : cloudStatus === 'PREFLIGHT_FAILED' && Object.hasOwn(reasons, a.cloud.reason)
      ? reasons[a.cloud.reason] + '尚未派单。'
      : messages[cloudStatus] || messages.UNKNOWN;
  return { id: a.id, orderId: a.orderId, revision: a.revision, createdAt: a.createdAt, copies: 1,
    status: a.status, cloudStatus, message, canQuery, canConfirm,
    canConfirmMissing: canConfirm && !canQuery && !['PENDING','ACCEPTED'].includes(cloudStatus),
    canReprint: ['PAPER_NOT_PRINTED','FAILED_BEFORE_SPOOL'].includes(a.status) && Boolean(a.documentId),
    ...(a.documentId && { documentId: a.documentId }),
    ...(a.reprintOf && { reprintOf: a.reprintOf }),
    ...(a.cloud?.lastCheckedAt && { lastCheckedAt: a.cloud.lastCheckedAt }) };
}

export function createCloudDispatch({ store, documents, printing, directSales, now, scope, client }) {
  check(scope?.cloudInstanceId === 'synthetic-first-device' &&
    ['preflight','submit','query'].every(k => typeof client?.[k] === 'function'),
  'PRINT_SCOPE', '试点云打印配置不完整。', 503);
  let submitting = false;
  const queries = new Set();
  const inflight = new Set();
  const own = a => a.testOnly === true && (a.cloud?.profile === profile ||
    (!a.cloud && (!a.document || a.document.templateId === 'w49-ip110-right-edge-trial')));
  const timestamp = () => new Date(now()).toISOString();
  // A crash after recording submit intent must never turn into a fresh POST.
  // A crash before it is safe to label "not sent", but still needs a human.
  const stranded = a => own(a) && (active(a) || (a.status === 'PENDING_DEVICE' && a.document));
  if (store.read().printAttempts.some(stranded)) store.transact(state => {
    for (const a of state.printAttempts.filter(stranded)) {
      const uncertain = a.status === 'SUBMIT_INTENT';
      a.status = uncertain ? 'UNCERTAIN' : 'FAILED_BEFORE_SPOOL';
      a.cloud = { profile, state: uncertain ? 'UNKNOWN' : 'NOT_SENT', recoveredAt: timestamp() };
    }
  });
  function list(state) {
    return state.printAttempts.filter(own).map(a => {
      const view = present(a);
      if (a !== latest(state, a.orderId, a.revision)) {
        view.canReprint = view.canQuery = view.canConfirm = view.canConfirmMissing = false;
      }
      return view;
    });
  }
  function payload(state, a) {
    const frozen = checkOrder(state, a.orderId, a.revision, scope);
    const m = a.document;
    check(a === latest(state, a.orderId, a.revision) && a.testOnly === true && a.copies === 1 &&
      (a.testWorkspaceId ?? null) === (frozen.testWorkspaceId ?? null) &&
      (a.sourceCloudInstanceId ?? null) === (frozen.sourceCloudInstanceId ?? null) &&
      a.snapshotSha256 === hash(canonical(frozen)) &&
      m?.templateId === 'w49-ip110-right-edge-trial' && m.calibrationStatus === 'UNVALIDATED' &&
      m.widthMm === 130 && m.heightMm === 190 && m.mimeType === 'application/pdf' && uuid(m.id) &&
      m.relativePath === m.id + '.pdf' && m.id === a.documentId && m.sha256 === a.documentSha256,
    'PRINT_DOCUMENT_MISMATCH', '原单打印内容未通过核对，未派单。');
    const pdf = documents.read(m.id, 'pdf');
    check(hash(pdf) === m.sha256 && pdf.subarray(0,5).equals(Buffer.from('%PDF-')),
      'PRINT_DOCUMENT_MISMATCH', '原单打印文件无法校验，未派单。');
    return { pdf, sha256: m.sha256 };
  }
  function outcome(id, status, stage, taskId, reason) {
    return store.transact(state => {
      const a = byId(state, id);
      check(active(a), 'PRINT_CONFLICT', '打印任务有变化，请查看原单。');
      a.status = status;
      a.cloud.state = stage;
      a.cloud.respondedAt = timestamp();
      if (taskId !== undefined) a.cloud.taskId = taskId;
      if (typeof reason === 'string' && Object.hasOwn(reasons, reason)) a.cloud.reason = reason;
      return present(a);
    });
  }
  async function send(id, verifySession) {
    try {
      const pre = await client.preflight();
      if (pre?.ready !== true || pre.devicePort !== 1) throw Error('Not ready');
      // The phone may have been revoked while GET checks were running.
      verifySession();
      const file = store.transact(state => {
        const a = byId(state, id);
        check(a?.status === 'PENDING_DEVICE' && a.cloud?.state === 'CHECKING', 'PRINT_CONFLICT', '请核对原单。');
        const material = payload(state, a);
        a.status = 'SUBMIT_INTENT';
        a.cloud.state = 'SUBMITTING';
        a.cloud.sentAt = timestamp();
        return material;
      });
      // A transport exception or malformed response after this point is
      // ambiguous. Never use a catch-all retry around a vendor submission.
      let reply;
      try { reply = await client.submit({ pdf: Buffer.from(file.pdf), sha256: file.sha256 }); }
      catch { reply = null; }
      if (reply?.status === 'ACCEPTED' && safeTaskId(reply.taskId))
        return outcome(id, 'SPOOLER_ACCEPTED', 'ACCEPTED', reply.taskId);
      if (reply?.status === 'REJECTED') return outcome(id, 'FAILED_BEFORE_SPOOL', 'REJECTED');
      return outcome(id, 'UNCERTAIN', 'UNKNOWN');
    } catch (error) {
      const before = byId(store.read(), id)?.status === 'PENDING_DEVICE';
      return outcome(id, before ? 'FAILED_BEFORE_SPOOL' : 'UNCERTAIN', before ? 'PREFLIGHT_FAILED' : 'UNKNOWN',
        undefined, before ? error?.code : undefined);
    } finally { submitting = false; }
  }
  async function dispatch(id, verifySession) {
    const current = byId(store.read(), id);
    if (!current || !own(current)) fail('PRINT_SCOPE', '非本试点的打印任务。');
    if (current.status !== 'PENDING_DEVICE' || current.cloud || !current.document) return present(current);
    check(!submitting, 'PRINT_BUSY', '另一笔打印正在提交，请稍候。');
    store.transact(state => {
      const a = byId(state, id);
      check(a?.status === 'PENDING_DEVICE' && !a.cloud, 'PRINT_CONFLICT', '请刷新原单。');
      payload(state, a);
      a.cloud = { profile, state: 'CHECKING', startedAt: timestamp() };
    });
    submitting = true;
    const response = send(id, verifySession);
    inflight.add(response);
    response.then(() => inflight.delete(response), () => inflight.delete(response));
    // Keep the WebView responsive even when the printer's live status is slow.
    let timer;
    try {
      return await Promise.race([response, new Promise(resolve => {
        timer = setTimeout(() => resolve(null), 6000);
      })]) ?? present(byId(store.read(), id));
    } finally { clearTimeout(timer); }
  }
  async function query(a) {
    if (!present(a).canQuery || queries.has(a.id) ||
        (a.cloud.lastCheckedAt && Date.parse(timestamp()) - Date.parse(a.cloud.lastCheckedAt) < 10000)) return present(a);
    queries.add(a.id);
    try {
      let result;
      try { result = await client.query({ taskId: a.cloud.taskId }); } catch { result = null; }
      return store.transact(state => {
        const found = byId(state, a.id);
        if (present(found).canQuery && found.cloud.taskId === a.cloud.taskId) {
          found.cloud.lastCheckedAt = timestamp();
          found.cloud.state = ['PENDING','SUCCEEDED','FAILED','REVOKED'].includes(result?.status) ? result.status : 'UNKNOWN';
        }
        return present(found);
      });
    } finally { queries.delete(a.id); }
  }
  return {
    capability, list,
    async command(input, actor, verifySession) {
      validateInput(input);
      const state = store.read();
      checkOrder(state, input.orderId, input.expectedRevision, scope);
      const current = latest(state, input.orderId, input.expectedRevision);
      const common = { operationId: input.operationId, orderId: input.orderId, expectedRevision: input.expectedRevision };
      if (input.action === 'PRINT') {
        if (current?.document && !Object.hasOwn(state.operations, input.operationId)) {
          check(own(current), 'PRINT_SCOPE', '非本试点打印任务。');
          return present(current);
        }
        if (!current && submitting) fail('PRINT_BUSY', '另一笔打印正在提交，请稍候。');
        const a = printing.queue(common, actor);
        return dispatch(a.id, verifySession);
      }
      const a = byId(state, input.attemptId);
      check(a && own(a) && a.orderId === input.orderId && a.revision === input.expectedRevision,
        'PRINT_CONFLICT', '打印任务与原单不一致，请刷新。');
      if (input.action === 'QUERY') return query(a);
      const repeated = Object.hasOwn(state.operations, input.operationId);
      const identity = { operationId: input.operationId, attemptId: a.id };
      if (input.action === 'PAPER') {
        if (!repeated) {
          const view = present(a);
          check(a === current && view.canConfirm && (input.printed || view.canConfirmMissing) && !queries.has(a.id),
            'PRINT_REVIEW_REQUIRED', '请先核对原任务和现场出纸，处理中不能补打。');
        }
        printing.confirmPaper({ ...identity, printed: input.printed }, actor);
        return present(byId(store.read(), a.id));
      }
      if (!repeated) {
        if (current?.reprintOf === a.id) return present(current);
        check(a === current && present(a).canReprint, 'PRINT_REVIEW_REQUIRED', '请先核对原任务和现场出纸。');
        check(!submitting, 'PRINT_BUSY', '另一笔打印正在提交，请稍候。');
        payload(state, a);
      }
      return dispatch(printing.reprint(identity, actor).id, verifySession);
    },
    async sale(input, actor, verifySession) {
      if (input.cloudConsent !== 'TEST_USB1' || input.mode !== 'PAPER' || !uuid(input.operationId)) badInput();
      if (submitting && !Object.hasOwn(store.read().operations, input.operationId))
        fail('PRINT_BUSY', '另一笔打印正在提交，本单尚未保存。请稍候。');
      const result = directSales.submit(input, actor);
      const id = result.directSubmission?.printAttemptId;
      if (result.directSubmission?.status !== 'PRINT_PREPARED' || !id) return result;
      const a = await dispatch(id, verifySession);
      result.cloudAttempt = a;
      result.directSubmission.code = 'PRINT_' + a.status;
      result.directSubmission.message = '销售已保存并计销一次。' + a.message;
      return result;
    },
    async close() { await Promise.allSettled([...inflight]); },
  };
}
