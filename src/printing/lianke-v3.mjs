// Chain: https://docs.liankenet.com/api_doc/ -> Postman 1758872/SWE83H6u.
// Server only. Never log request URLs: the documented GETs carry the device key.
import { createHash } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

const origin = 'https://cloud.liankenet.com';
const hardware = 'LP-N110W_D2';
const printer = 'Canon iP110 series';
const devicePort = 1;
const maxReply = 1024 * 1024;
const maxPdf = 16 * 1024 * 1024;
const maxPreflightAge = 60_000;
const refused = new Set([5001, 5002, 5011, 11203]);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const only = (x, names) => record(x) && Object.keys(x).every(k => names.includes(k));
const one = value => value === 1 || value === '1';
const off = value => value === false || value === 0 || value === '0';
const positive = value => Number.isSafeInteger(value) && value > 0;
const historyPath = '/api/print/query_device_task';
const inProgress = new Set(['READY', 'PARSING', 'SENDING', 'SET_REVOKE']);
const fail = (code, message, status = 409) => { throw new DomainError(code, message, status); };
const unknown = () => ({ status: 'UNKNOWN' });
const failureCategories = new Set(['TIMEOUT', 'TRANSPORT', 'HTTP', 'FORMAT', 'STREAM', 'JSON', 'SCHEMA', 'TICKET', 'OTHER']);

// A06 has already rotated the content for 19 cm edge first. The custom media
// coordinates are 190 x 130 mm. "100%" is a percentage of the sheet in v3.
const paper = Object.freeze({
  dmPaperSize: '0', dmPaperWidth: '1900', dmPaperLength: '1300', dmOrientation: '1',
  dmCopies: '1', dmDuplex: '1', jpAutoScale: '0', jpScale: 'none', jpAutoRotate: '0',
  jpAutoAlign: 'z1', pdfRev: '0', reportDeviceStatus: '1', reportPrinterStatus: '1'
});

function frozenPdf(input) {
  const reject = () => fail('LIANKE_PDF_INVALID', '冻结套打文件、摘要或进纸尺寸不符，未发送。');
  if (!only(input, ['pdf', 'sha256']) || !Buffer.isBuffer(input.pdf) || input.pdf.length > maxPdf ||
      typeof input.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.sha256)) reject();
  const bytes = Buffer.from(input.pdf);
  if (createHash('sha256').update(bytes).digest('hex') !== input.sha256) reject();
  // Guard against accidentally passing the upright preview or an A4 document.
  // Only the trusted renderer's frozen output is accepted, never phone uploads.
  const raw = bytes.toString('latin1');
  const count = Number(/\/Type\s*\/Pages\s*\/Count\s+(\d+)/.exec(raw)?.[1]);
  if (!raw.startsWith('%PDF-') || !/%%EOF\s*$/.test(raw) || !positive(count) ||
      (raw.match(/\/MediaBox\b/g) ?? []).length !== count ||
      (raw.match(/\/Rotate\b/g) ?? []).length !== count) reject();
  let pages = 0;
  for (const match of raw.matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]\s*\/Rotate\s+0\b/g)) {
    const close = (points, mm) => Math.abs(Number(points) * 25.4 / 72 - mm) < 0.01;
    if (!close(match[1], 190) || !close(match[2], 130)) reject();
    pages++;
  }
  if (pages !== count) reject();
  return new Blob([bytes], { type: 'application/pdf' });
}

async function readReply(response, url, trace) {
  const cancel = () => { response?.body?.cancel()?.catch(() => {}); };
  trace.category = response == null ? 'OTHER' : 'HTTP';
  if (response?.status !== 200 || response.redirected || (response.url && response.url !== url)) {
    cancel();
    return null;
  }
  trace.category = 'FORMAT';
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
      Number(response.headers.get('content-length')) > maxReply || !response.body) {
    cancel();
    return null;
  }
  trace.category = 'STREAM';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxReply) {
        reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks);
  trace.category = 'JSON';
  const reply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  trace.category = 'SCHEMA';
  return record(reply) ? reply : null;
}

// The v3 list documents printer_state for network printers (port 631).
// Some USB rows also carry it. Only this exact USB1 model can consult the
// device's separate live status AND its task history to resolve 'printing'.
function knownUsbInkjet(row) {
  const types = [row.printer_species, row.species].filter(value => value != null);
  const empty = value => value == null || value === '';
  const ids = (x, hex) => empty(x) || x === Number.parseInt(hex, 16) ||
    (typeof x === 'string' && [hex, '0x' + hex, String(Number.parseInt(hex, 16))].includes(x.toLowerCase()));
  return one(row.port) && row.isPrinter === 1 && row.driver_type === 1 && row.support_status === true &&
    row.printer_name === printer && row.driver_name === printer &&
    types.length > 0 && types.every(x => x === 5 || x === '5') &&
    row.product === 'iP110 series' &&
    empty(row.ip_addr) && empty(row.markers) &&
    (empty(row.vendor) || (typeof row.vendor === 'string' && /^canon(?:[ ,]+inc\.?)?$/i.test(row.vendor))) &&
    ids(row.idVendor, '04a9') && ids(row.idProduct, '10e6');
}

function selectPrinter(list, usbTrial) {
  const rows = Array.isArray(list.row) ? list.row.filter(row => one(row?.port)) : [];
  if (rows.length !== 1) fail('LIANKE_USB1_UNAVAILABLE', '未找到唯一 USB1 打印机，请核对云盒。');
  const [row] = rows;
  const matches = name => typeof name === 'string' && /^Canon iP110 series$/i.test(name);
  if (!one(row.driver_type) || !matches(row.printer_name) || !matches(row.driver_name)) {
    fail('LIANKE_PRINTER_MISMATCH', 'USB1 打印机或驱动与试点不符。');
  }
  // A matched USB printer can report isPrinter=0 while printing. Only
  // diagnose "busy" with an explicit state. A zero alone is ambiguous.
  if (row.printer_state === 'printing') {
    if (usbTrial && knownUsbInkjet(row) && list.row.length === 1) return row;
    fail('LIANKE_PRINTER_BUSY', '云盒报告打印机正在打印。');
  }
  if (!one(row.isPrinter) || typeof row.support_status !== 'boolean') {
    fail('LIANKE_USB1_UNCONFIRMED', '尚未确认 USB1 上的佳能打印机可以接单。');
  }
  if (row.printer_state != null && row.printer_state !== '' && row.printer_state !== 'idle') {
    fail('LIANKE_PRINTER_NOT_READY', '打印机未就绪，请先检查设备。');
  }
  return row;
}

function requireClearHistory(reply, deviceId) {
  const data = reply?.data;
  const rows = data?.task_list;
  const unclear = () => fail('LIANKE_HISTORY_UNCLEAR', '无法确认云盒任务是否已结束。');
  if (reply?.code !== 200 || !record(data) || !Array.isArray(rows) ||
      (data.device_id != null && data.device_id !== deviceId) ||
      (data.total != null && data.total !== rows.length) || (data.has_more != null && !off(data.has_more))) unclear();
  const observed = new Set();
  for (const task of rows) {
    if (!record(task) || (task.device_id != null && task.device_id !== deviceId) ||
        (task.task_state != null && task.task_state !== task.status)) unclear();
    if (inProgress.has(task.status)) fail('LIANKE_PRINTER_BUSY', '云盒仍有未结束的任务。');
    if (typeof task.task_id !== 'string' || !uuid.test(task.task_id) || observed.has(task.task_id.toLowerCase())) unclear();
    observed.add(task.task_id.toLowerCase());
    // v3 history differs from the single-job endpoint. The public examples
    // include SUCCESS with 500/502. These are ended failures, never paper proof.
    const code = task.result?.code;
    if (task.status !== 'SUCCESS' || !((task.job_status === 1 && code === 200) ||
        (task.job_status === 0 && (code === 500 || code === 502)))) unclear();
  }
}

function checkUsbEvidence(data) {
  // Require the complete live response observed on this firmware. A message
  // can veto the checks but cannot replace any flag. Never log vendor text.
  const problem = /busy|printing|processing|prepar|offline|pause|error|fault|jam|no paper|out of|low ink|not\b|unready|cover open|maintenance|正在打印|打印中|繁忙|占用|处理中|准备中|离线|脱机|暂停|异常|错误|故障|卡纸|缺纸|无纸|缺墨|墨量不足|开盖|未|不就绪|非空闲|维护/i;
  const ready = /\b(?:ready|idle)\b|就绪|空闲|待机/i;
  if (data.errCode !== null || data.statusCode !== '0' ||
      ['headOpened','outOfPaper','paperJam','pause','printing','outOfInk'].some(k => data[k] !== false) ||
      (data.outOfRibbon != null && data.outOfRibbon !== false) ||
      typeof data.msg !== 'string' || data.msg.length > 512 || problem.test(data.msg) || !ready.test(data.msg)) {
    fail('LIANKE_PRINTER_NOT_READY', 'USB1 实时状态未能确认空闲。');
  }
}

function checkParams(data) {
  const c = data.Capabilities;
  const supportsOne = options => record(options) && Object.values(options).some(one);
  if (!record(c) || !positive(c.Copies) || !supportsOne(c.Orientation) ||
      !(supportsOne(c.Duplex) || (c.Duplex == null && one(data.DevMode?.Duplex)))) {
    fail('LIANKE_PARAMS_UNSUPPORTED', '打印机份数、方向或单面能力未能核实。');
  }
  // Papers lists presets only. It cannot certify custom paper or actual scale.
}

function checkReady(data) {
  const flags = ['headOpened', 'outOfPaper', 'paperJam', 'pause'];
  if (flags.some(key => !off(data[key])) ||
      ['outOfInk', 'outOfRibbon', 'errCode'].some(key => data[key] != null && !off(data[key]))) {
    fail('LIANKE_PRINTER_NOT_READY', '打印机状态异常或不完整，请核对实机。');
  }
  if (data.printing === true || one(data.printing)) fail('LIANKE_PRINTER_BUSY', '打印机报告正在打印。');
  if (!off(data.printing)) fail('LIANKE_PRINTER_NOT_READY', '暂时无法确认打印机是否空闲。');
}

function jobStatus(data) {
  const state = data.task_state;
  switch (state) {
    case 'READY': case 'PARSING': case 'SENDING': case 'SET_REVOKE':
      return { status: 'PENDING', state };
    case 'REVOKED': return { status: 'REVOKED', state };
    case 'FAILURE': return { status: 'FAILED', state };
    case 'SUCCESS': {
      const code = data.task_result?.code;
      if (!Number.isSafeInteger(code)) return unknown();
      return { status: code === 200 ? 'SUCCEEDED' : 'FAILED', state };
    }
    default: return unknown();
  }
}

/**
 * Only the caller persists submission intent, the PDF digest and accepted task ID.
 * A lost POST response must never trigger another submission. Query is read-only.
 */
export function createLiankeV3Client(config) {
  return buildClient(config, false);
}

// Selected by the fixed server-side loader only. No phone-settable switch.
export function createLiankeUsb1TrialClient(config) {
  return buildClient(config, true);
}

// Calibration is selected by trusted server code, never a configuration field.
export function createLiankeOffsetTrialClient(config) {
  let hint;
  const client=buildClient(config,true,true,live=>{hint=flags(live);});
  return Object.freeze({submit:client.submit,async preflight() {
    hint=null;
    try { return await client.preflight(); }
    catch(error) {
      const reason=error?.code==='LIANKE_PRINTER_NOT_READY' && hint ? hint :
        (Object.hasOwn(errors,error?.code) ? errors[error.code] : 'UNAVAILABLE');
      throw new DomainError('LIANKE_PREFLIGHT_FAILED','打印复查未通过。',409,{reason});
    } finally { hint=null; }
  }});
}

function buildClient(config, usbTrial, offsetTrial = false, observeLive) {
  const invalid = () => fail('LIANKE_CONFIG_INVALID', '云打印私有配置无效。', 503);
  if (!only(config, ['apiKey', 'deviceId', 'deviceKey', 'fetchImpl', 'timeoutMs'])) invalid();
  const { apiKey, deviceId, deviceKey, timeoutMs = 15000, fetchImpl = globalThis.fetch } = config;
  if (![apiKey, deviceId, deviceKey].every(value => typeof value === 'string' && /^[\x21-\x7e]{1,1024}$/.test(value)) ||
      typeof fetchImpl !== 'function' || !positive(timeoutMs) || timeoutMs > 120000) invalid();
  const device = { deviceId, deviceKey };
  const validId = id => typeof id === 'string' && uuid.test(id) && ![apiKey, deviceId, deviceKey].includes(id);
  let busy = false, permit = null, cachedModel = null;

  async function request(path, params, form, trace = {}) {
    const history = path === historyPath;
    if (history && (!usbTrial || params || form)) return null;
    const url = origin + path + (params ? '?' + new URLSearchParams(params) : '');
    const controller = new AbortController();
    let timer;
    try {
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => { trace.timedOut = true; controller.abort(); resolve(null); }, offsetTrial && !form ? Math.min(3000,timeoutMs) : timeoutMs);
      });
      const send = async () => {
        trace.category = 'TRANSPORT';
        const response = await fetchImpl(url, {
          method: form || history ? 'POST' : 'GET', headers: { ApiKey: apiKey, Accept: 'application/json',
            ...(history && { 'Content-Type': 'application/json' }) },
          credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
          signal: controller.signal, ...(history ? { body: JSON.stringify(device) } : form ? { body: form } : {})
        });
        trace.http=response?.status;
        return readReply(response, url, trace);
      };
      return await Promise.race([send(), deadline]);
    } catch {
      // Exceptions can include the entire URL, credentials, or a vendor response.
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function get(path, params) {
    const trace={};
    const reply = await request(path, params,null,trace);
    if (offsetTrial && (reply?.code!==200 || !record(reply.data))) {
      const reason=trace.timedOut ? 'TIMEOUT' :
        [401,403].includes(trace.http) || [401,403].includes(reply?.code) ? 'ACCESS' :
        trace.http===429 || reply?.code===429 ? 'THROTTLED' :
        trace.category==='TRANSPORT' ? 'OFF_NETWORK' :
        trace.category==='HTTP' ? 'BAD_HTTP' :
        !reply || !Number.isSafeInteger(reply.code) ? 'BAD_FORMAT' :
        reply.code!==200 ? 'DECLINED' : 'NO_STATUS';
      fail('LIANKE_READ_'+reason,'未能核实云打印查询结果。');
    }
    if (reply?.code !== 200 || !record(reply.data)) {
      fail('LIANKE_PREFLIGHT_FAILED', '未能核实云打印服务响应或权限，未发送任务。', 503);
    }
    return reply.data;
  }

  async function preflight() {
    if (busy) fail('LIANKE_BUSY', '云打印机正在核验或派单。');
    busy = true;
    permit = null;
    try {
      const { info, version } = await get('/api/device/device_info', device);
      if (version?.hardware !== hardware || !positive(info?.usb_port_num) ||
          (usbTrial && version.software !== '2.1.177')) {
        fail('LIANKE_DEVICE_MISMATCH', '云盒型号或 USB 端口与试点不符。');
      }
      if (!one(info.online)) fail('LIANKE_OFFLINE', '云盒目前未确认在线。');
      if (!one(info.api_support) || !off(info.is_expire)) {
        fail('LIANKE_API_UNAVAILABLE', '云盒未确认开通有效 API 服务。');
      }
      const list = await get('/api/external_api/printer_list', { ...device, printerType: 1 });
      const row = selectPrinter(list, usbTrial);
      if (offsetTrial && (!knownUsbInkjet(row) || list.row.length!==1 ||
          (list.total!=null && list.total!==1))) {
        fail('LIANKE_USB1_UNCONFIRMED','USB1 的机型或接口资料与原设备不符。');
      }
      const reconcile = offsetTrial || row.printer_state === 'printing';
      const printerModel = row.driver_name;
      if (offsetTrial || printerModel !== cachedModel) {
        checkParams(await get('/api/print/printer_params', { printerModel }));
        cachedModel = printerModel;
      }
      if (usbTrial && !row.support_status) fail('LIANKE_USB1_UNCONFIRMED', 'USB1 未确认支持实时查询。');
      if (reconcile) requireClearHistory(await request(historyPath), deviceId);
      if (row.support_status) {
        const live = await get('/api/device/printer_status', { ...device, usbPort: devicePort });
        observeLive?.(live);
        checkReady(live);
        if (usbTrial) checkUsbEvidence(live);
      }
      permit = { printerModel, until: performance.now() + (usbTrial ? 10000 : maxPreflightAge) };
      return { ready: true, devicePort, printerModel: printer, statusChecked: row.support_status, customPaperVerified: false,
        ...(reconcile && { usbHistoryChecked: true }) };
    } finally {
      busy = false;
    }
  }

  async function submit(input) {
    if (busy || !permit || performance.now() >= permit.until) {
      fail('LIANKE_PREFLIGHT_REQUIRED', '请先核验本次云打印设备。');
    }
    const { printerModel } = permit;
    permit = null;
    const file = frozenPdf(input);
    const form = new FormData();
    for (const [key, value] of Object.entries({ ...device, devicePort, printerModel, ...paper })) {
      form.set(key, String(value));
    }
    form.set('jobFile', file, 'overlay.pdf');
    busy = true;
    try {
      // Never pass this per-attempt marker to fetch or copy vendor/error fields into it.
      const trace = { category: 'OTHER', timedOut: false };
      const result = await request('/api/print/job', null, form, trace);
      if (result?.code === 200 && validId(result.data?.task_id)) {
        return { status: 'ACCEPTED', taskId: result.data.task_id };
      }
      if (refused.has(result?.code) && result.data == null && result.task_id == null) {
        return { status: 'REJECTED', code: result.code };
      }
      if (offsetTrial) {
        const category = trace.timedOut ? 'TIMEOUT' : result?.code === 200 ? 'TICKET' : trace.category;
        return { ...unknown(), category: failureCategories.has(category) ? category : 'OTHER' };
      }
      return unknown();
    } finally {
      busy = false;
    }
  }

  async function query(input) {
    if (!only(input, ['taskId']) || !validId(input.taskId)) fail('LIANKE_TASK_INVALID', '云打印任务编号无效。', 400);
    const { taskId } = input;
    const result = await request('/api/print/job', { ...device, devicePort, task_id: taskId });
    const data = result?.data;
    if (result?.code !== 200 || !record(data) ||
        (data.task_id !== undefined && data.task_id !== taskId) ||
        (data.device_id !== undefined && data.device_id !== deviceId) ||
        (data.device_port !== undefined && !one(data.device_port))) return unknown();
    return jobStatus(data);
  }
  return Object.freeze({ preflight, submit, query });
}

  const errors = Object.freeze({
    LIANKE_READ_TIMEOUT:'TIMEOUT',LIANKE_READ_OFF_NETWORK:'OFF_NETWORK',LIANKE_READ_BAD_HTTP:'BAD_HTTP',LIANKE_READ_THROTTLED:'THROTTLED',LIANKE_READ_BAD_FORMAT:'BAD_FORMAT',LIANKE_READ_DECLINED:'DECLINED',LIANKE_READ_NO_STATUS:'NO_STATUS',LIANKE_READ_ACCESS:'ACCESS',
    LIANKE_OFFLINE:'OFFLINE', LIANKE_PRINTER_BUSY:'BUSY', LIANKE_PRINTER_NOT_READY:'NOT_READY',
    LIANKE_USB1_UNCONFIRMED:'UNCONFIRMED', LIANKE_HISTORY_UNCLEAR:'HISTORY_UNCLEAR',
    LIANKE_DEVICE_MISMATCH:'DEVICE_MISMATCH', LIANKE_PRINTER_MISMATCH:'WRONG_PRINTER',
    LIANKE_USB1_UNAVAILABLE:'USB_MISSING', LIANKE_API_UNAVAILABLE:'ACCESS',
    LIANKE_PARAMS_UNSUPPORTED:'DRIVER_UNVERIFIED', LIANKE_PREFLIGHT_FAILED:'UNAVAILABLE'
  });
  function flags(live) {
    const set = key => live[key] === true || one(live[key]);
    for (const [key, reason] of [['paperJam','JAM'],['headOpened','COVER'],['outOfPaper','PAPER'],
      ['outOfInk','INK'],['pause','PAUSED'],['printing','BUSY']]) if (set(key)) return reason;
    if (['headOpened','outOfPaper','paperJam','pause','printing','outOfInk'].some(k=>live[k]!==false) ||
        (live.outOfRibbon!=null && live.outOfRibbon!==false)) return 'FLAGS_UNCLEAR';
    if (live.errCode !== null || live.statusCode !== '0') return 'STATUS_UNCLEAR';
    return 'MESSAGE_UNCLEAR';
  }

// Appended to the pinned supplier adapter by the offline builder. This export
// only exposes a read operation. A new client is discarded after each check.
// Nothing from the check can be used as a later submission permit.
export function createReadinessOnly(config) {
  const {deviceId, deviceKey, apiKey, fetchImpl = globalThis.fetch} = config;
  const device = {deviceId,deviceKey};
  const steps = [
    ['DEVICE','/api/device/device_info',device],
    ['USB1','/api/external_api/printer_list',{...device,printerType:1}],
    ['DRIVER','/api/print/printer_params',{printerModel:printer}],
    ['HISTORY',historyPath,null],
    ['STATUS','/api/device/printer_status',{...device,usbPort:devicePort}]
  ];
  return async function check() {
    const began = performance.now();
    let stage = 'START', reads = 0, hint = null;
    const restricted = async (url,init) => {
      const step=steps[reads];
      if (!step || performance.now()-began>=12000) throw Error();
      const [label, path, params]=step;
      const expected = origin+path+(params?'?'+new URLSearchParams(params):'');
      const history=label==='HISTORY';
      if (expected!==url || init.method!==(history?'POST':'GET') ||
          init.redirect!=='error' || init.credentials!=='omit' || init.cache!=='no-store' ||
          init.referrerPolicy!=='no-referrer' || init.headers?.ApiKey!==apiKey ||
          init.headers.Accept!=='application/json' ||
          (history ? init.headers['Content-Type']!=='application/json'||init.body!==JSON.stringify(device)
                   : init.body!==undefined)) throw Error();
      stage=label;
      reads++;
      return fetchImpl(url,init);
    };
    const answer=reason=>({kind:'USB1_CHECK_ONLY',stage,reason,reads});
    try {
      const {preflight}=buildClient({...config,fetchImpl:restricted,timeoutMs:3000},
        true,true,live=>{hint=flags(live);});
      const proof=await preflight();
      if (stage==='STATUS' && reads===steps.length && proof.ready===true && proof.statusChecked===true &&
          proof.usbHistoryChecked===true && proof.devicePort===devicePort && proof.printerModel===printer &&
          proof.customPaperVerified===false) return answer('READY');
    } catch (error) {
      const code = error?.code;
      if (stage==='STATUS' && hint && code==='LIANKE_PRINTER_NOT_READY') return answer(hint);
      if (typeof code==='string' && Object.hasOwn(errors,code)) return answer(errors[code]);
    }
    return answer('UNAVAILABLE');
  };
}
