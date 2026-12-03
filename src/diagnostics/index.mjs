import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

const queueNames = ['waitingRecognition', 'awaitingReview', 'expiredInferenceLeases', 'uncertainPrints', 'awaitingPaperConfirmation', 'uncalibratedPrints'];
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const item = (id, label, status, reason, advice, evidenceAt) => ({ id, label, status, reason, advice, ...(evidenceAt ? { evidenceAt } : {}) });
function timestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}
function firstTime(...values) { return values.map(timestamp).find(Boolean) ?? null; }
function latestTime(values) {
  const times = values.map(timestamp).filter(Boolean);
  return times.length ? times.reduce((latest, value) => value > latest ? value : latest) : undefined;
}
const expired = (value, at) => timestamp(value) == null || Date.parse(value) <= at;

function documentCheck({ id, label, format, candidates, documentStore, dataAvailable }) {
  const name = format === 'png' ? '正式图片' : '打印文件';
  if (!dataAvailable) return item(id, label, 'NOT_CHECKED', `订单数据未能读取，本次未检查${name}。`, '先重新检查订单数据，保留现有单据。');
  if (!candidates.length) return item(id, label, 'NOT_CHECKED', `尚无${name}记录，本次未检查文件。`, '完成实际业务后可再次自检；无需为检查另开单。');
  // Never guess the latest record from a malformed or absent timestamp.
  if (candidates.some(candidate => !candidate.recordedAt)) {
    return item(id, label, 'ERROR', `${name}记录时间异常，本次未能确定最近一份文件。`, '保留现有单据，由维护人员核对记录；不要重新开单。');
  }
  const candidate = candidates.reduce((latest, value) => value.recordedAt >= latest.recordedAt ? value : latest);
  try {
    const metadata = candidate.metadata;
    const mimeType = format === 'png' ? 'image/png' : 'application/pdf';
    if (!metadata || !uuid.test(metadata.id) || metadata.mimeType !== mimeType || !/^[a-f0-9]{64}$/i.test(metadata.sha256)) throw new Error('Invalid controlled metadata');
    const raw = documentStore.read(metadata.id, format);
    if (!(raw instanceof Uint8Array)) throw new Error('Invalid document bytes');
    const bytes = Buffer.from(raw);
    const header = format === 'png' ? pngHeader : Buffer.from('%PDF-');
    if (!bytes.subarray(0, header.length).equals(header)
      || createHash('sha256').update(bytes).digest('hex') !== metadata.sha256.toLowerCase()) throw new Error('Invalid document integrity');
    return item(id, label, 'OK', `本次仅检查最近一份${name}，文件可读取，格式头和内容摘要一致。`, '此结果仅覆盖这一份文件，不代表所有单据或实际出纸正常。', candidate.recordedAt);
  } catch {
    return item(id, label, 'ERROR', `最近一份${name}未通过读回核验，可能缺失或内容异常。`, '保留现有单据并检查数据存放与备份；不要重新开单或自动补打。', candidate.recordedAt);
  }
}

/** Local, read-only diagnostics. No transaction, network probe or device command. */
export function createDiagnosticService({ store, documentStore, now = () => new Date().toISOString(), workflow = 'LEGACY_WECOM' }) {
  const appDirect = workflow === 'APP_DIRECT';
  return {
    run() {
      let checkedAt;
      try { checkedAt = timestamp(now()); } catch { /* Report a controlled clock failure below. */ }
      if (!checkedAt) throw new DomainError('INVALID_CLOCK', '自检时间无效，检查未完成。', 500);
      const at = Date.parse(checkedAt);
      let state, dataAvailable = false;
      try {
        state = store.read();
        dataAvailable = Boolean(state && typeof state === 'object'
          && ['orders', 'edgeJobs', 'printAttempts'].every(key => Array.isArray(state[key]))
          && (state.edgeDevices == null || Array.isArray(state.edgeDevices)));
      } catch { /* Raw database failures must never reach the response. */ }
      const queues = Object.fromEntries(queueNames.map(key => [key, null]));
      const orders = dataAvailable ? state.orders : [];
      const jobs = dataAvailable ? state.edgeJobs : [];
      const prints = dataAvailable ? state.printAttempts : [];
      const devices = dataAvailable ? state.edgeDevices ?? [] : [];
      if (dataAvailable) {
        queues.waitingRecognition = jobs.filter(row => row?.status === 'WAITING_EDGE').length;
        queues.awaitingReview = jobs.filter(row => row?.status === 'AWAITING_REVIEW').length;
        queues.expiredInferenceLeases = jobs.filter(row => row?.status === 'INFER_RUNNING' && expired(row.leaseUntil, at)).length;
        queues.uncertainPrints = prints.filter(row => row?.status === 'UNCERTAIN' || (row?.status === 'SUBMIT_INTENT' && expired(row.leaseUntil, at))).length;
        queues.awaitingPaperConfirmation = prints.filter(row => row?.status === 'SPOOLER_ACCEPTED').length;
        queues.uncalibratedPrints = prints.filter(row => row?.status !== 'SUPERSEDED' && row?.document?.mimeType === 'application/pdf' && row.document.calibrationStatus === 'UNVALIDATED').length;
      }
      const pngCandidates = orders.filter(row => row?.document != null).map(order => ({
        metadata: order.document, recordedAt: firstTime(order.correctedAt, order.createdAt, order.document?.createdAt),
      }));
      const pdfCandidates = prints.filter(row => row?.document != null).map(attempt => ({
        metadata: attempt.document, recordedAt: firstTime(attempt.createdAt, attempt.document?.createdAt),
      }));
      const inferenceDevices = devices.filter(row => row?.active === true && Array.isArray(row.capabilities) && row.capabilities.includes('INFER')).length;
      const printDevices = devices.filter(row => row?.active === true && Array.isArray(row.capabilities) && row.capabilities.includes('PRINT')).length;
      const inferenceEvidence = latestTime(jobs.flatMap(row => [row?.claimedAt, row?.renewedAt, row?.completedAt]));
      const printEvidence = latestTime(prints.flatMap(row => [row?.claimedAt, row?.submittedAt, row?.paperConfirmedAt]));
      const registration = count => dataAvailable ? `已有效登记 ${count} 台相关设备；` : '设备登记数据未能读取；';
      if (appDirect) for (const key of ['waitingRecognition', 'awaitingReview', 'expiredInferenceLeases']) delete queues[key];
      return {
        diagnosticId: randomUUID(), checkedAt, scope: 'LOCAL_DEVELOPMENT', dataAvailable,
        items: [
          item('LOCAL_SERVICE', '本地服务', 'OK', '本次本地自检服务已响应。', '本结果只证明本地服务可响应，不代表阿里云或设备已经连接。'),
          dataAvailable ? item('DATA', '订单数据', 'OK', '当前订单数据已实际读取。', '本次只检查读取能力，不代表备份、写入或生产数据已经验收。')
            : item('DATA', '订单数据', 'ERROR', '当前订单数据未能读取或内容异常。', '请保留现有业务，重新自检；仍失败时由维护人员检查数据与备份。'),
          documentCheck({ id: 'DOCUMENT_PNG', label: '电子单图片', format: 'png', candidates: pngCandidates, documentStore, dataAvailable }),
          documentCheck({ id: 'DOCUMENT_PDF', label: '打印文件', format: 'pdf', candidates: pdfCandidates, documentStore, dataAvailable }),
          item('CLOUD', '阿里云服务', 'NOT_VERIFIED', '本次仅检查本机，未验证阿里云现网连接。', '正式接入后再核对云端实际连接；本地可用不代表云端正常。'),
          ...(appDirect ? [] : [item('WECHAT', '微信收单', 'NOT_CONNECTED', '企业微信实际收单链路尚未接入本版本。', '现有本地消息记录不能证明微信已收单；请等待实际链路接入和验证。')]),
          item('JETSON', '边缘识别设备', 'NOT_VERIFIED', `${registration(inferenceDevices)}登记或已有任务记录不能证明设备在线、模型可用。`, appDirect ? 'APP内自动识别尚待设备接入；实际设备电源、网络和模型需要现场核对。' : '可查看待核订单；实际设备电源、网络和模型需要现场核对。', inferenceEvidence),
          item('PRINTER', '打印机', 'NOT_VERIFIED', `${registration(printDevices)}登记、提交或人工记录不能证明打印机当前在线或实际出纸。`, '有结果未知的打印任务时，请先人工看纸，再在打印任务页处理。', printEvidence),
          item('NOTIFICATION', '手机锁屏提醒', 'NOT_CONNECTED', '华为原生锁屏提醒尚未接入，未验证手机通知权限。', '浏览器提示不能代替手机锁屏提醒；需在目标手机安装与实测。'),
          item('ALBUM', '手机相册', 'NOT_CONNECTED', '华为原生相册保存尚未接入，未验证手机相册权限。', '浏览器下载不等于保存到手机相册；需在目标手机验证。'),
        ],
        queues,
      };
    },
  };
}
