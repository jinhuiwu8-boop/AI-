import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { createLiankeV3Client, createLiankeUsb1TrialClient } from '../../src/printing/lianke-v3.mjs';

// All requests end inside fakeFetch. No account, printer, network or live database.
const credentials = { apiKey: 'synthetic-key', deviceId: 'synthetic-id', deviceKey: 'synthetic+key&?/%=' };
const taskId = '00000000-0000-4000-8000-000000000049';
const model = 'Canon iP110 series';
const root = 'https://cloud.liankenet.com';
const paths = {
  device: '/api/device/device_info', list: '/api/external_api/printer_list',
  params: '/api/print/printer_params', status: '/api/device/printer_status', job: '/api/print/job',
  history: '/api/print/query_device_task'
};
const privateText = 'fixture-secret-never-return';
const scrubbed = value => {
  const visible = inspect(value, { depth: 6, showHidden: true });
  for (const secret of [...Object.values(credentials), encodeURIComponent(credentials.deviceKey), privateText]) {
    assert.ok(!visible.includes(secret), 'Unexpected private field in result');
  }
};
const reject = (promise, code) => assert.rejects(promise, error => {
  scrubbed(error);
  return error.name === 'DomainError' && error.code === code;
});
const sha = pdf => createHash('sha256').update(pdf).digest('hex');

// Standalone synthetic document with the same feed coordinates as the A06 overlay.
function frozen(count = 1, geometry = '/MediaBox [0 0 538.582677 368.503937] /Rotate 0') {
  const pages = Array.from({ length: count }, (_, i) => (i + 3) + ' 0 R');
  const objects = ['<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /PrintScaling /None >> >>',
    '<< /Type /Pages /Count ' + count + ' /Kids [' + pages.join(' ') + '] >>',
    ...pages.map(() => '<< /Type /Page /Parent 2 0 R ' + geometry + ' /Resources << >> >>')];
  let body = '%PDF-1.6\n';
  const offsets = [];
  for (const [i, obj] of objects.entries()) {
    offsets.push(String(body.length).padStart(10, '0'));
    body += (i + 1) + ' 0 obj\n' + obj + '\nendobj\n';
  }
  const xref = body.length;
  body += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
  for (const offset of offsets) body += offset + ' 00000 n \n';
  body += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  const pdf = Buffer.from(body);
  return { pdf, sha256: sha(pdf) };
}

function fixture({ timeoutMs = 3000, override = {}, factory = createLiankeV3Client } = {}) {
  const calls = [];
  const usb = { port: 1, isPrinter: 1, driver_type: 1, printer_name: model, driver_name: model,
    support_status: true, printer_state: 'idle', vendor: privateText };
  const data = {
    device: { info: { online: 1, api_support: 1, usb_port_num: 2, is_expire: false },
      network: { address: privateText }, version: { hardware: 'LP-N110W_D2', software: '2.1.177' } },
    list: { total: 3, row: [{ ...usb, port: 2 }, { ...usb, port: 631 }, usb] },
    params: { Capabilities: { Copies: 99, Duplex: { '关闭': 1 }, Orientation: { '竖向': 1, '横向': 2 }, Papers: { A4: 9 } },
      DevMode: { Duplex: 1, Orientation: 2, PaperSize: 9 } },
    status: { headOpened: false, outOfPaper: false, paperJam: false, printing: false, pause: false,
      outOfInk: false, outOfRibbon: false, errCode: null, msg: privateText },
    submit: { task_id: taskId },
    query: { task_state: 'SUCCESS', task_result: { code: 200, msg: privateText, data: { total_page: 1 } } }
  };
  const fakeFetch = async (url, options) => {
    const parsed = new URL(url);
    const endpoint = Object.keys(paths).find(key => paths[key] === parsed.pathname);
    const kind = endpoint === 'job' ? (options.method === 'POST' ? 'submit' : 'query') : endpoint;
    calls.push({ kind, parsed, options });
    if (override[kind]) return override[kind](url, options);
    return Response.json({ code: 200, data: data[kind], msg: privateText });
  };
  const client = factory({ ...credentials, fetchImpl: fakeFetch, timeoutMs });
  return { client, calls, data, usb, override, count: kind => calls.filter(c => c.kind === kind).length };
}

function conflicting(factory = createLiankeUsb1TrialClient) {
  const f = fixture({ factory });
  f.data.list = { total:1, row:[f.usb] };
  Object.assign(f.usb, { vendor:null, printer_state:'printing', species:5, product:'iP110 series' });
  Object.assign(f.data.status, {statusCode:'0', errCode:null, msg:'打印机已就绪'});
  f.data.history = { task_list: [
    {task_id:'00000000-0000-4000-8000-000000000047', status:'SUCCESS', job_status:1, result:{code:200}},
    {task_id:'00000000-0000-4000-8000-000000000048', status:'SUCCESS', job_status:0, result:{code:502}}
  ] };
  return f;
}

test('USB1 conflict needs two fresh reads on each preflight, without changing the standard client', async () => {
  const normal = conflicting(createLiankeV3Client);
  await reject(normal.client.preflight(),'LIANKE_PRINTER_BUSY');
  assert.deepEqual(normal.calls.map(x=>x.kind),['device','list']);
  const f=conflicting();
  for (let i=0;i<2;i++) {
    const p=await f.client.preflight();
    assert.equal(p.usbHistoryChecked,true);
    assert.equal(p.statusChecked,true);
    scrubbed(p);
    const history=f.calls.at(-2);
    assert.equal(history.parsed.href,root+paths.history);
    assert.equal(history.options.method,'POST');
    assert.equal(history.options.redirect,'error');
    assert.equal(history.options.credentials,'omit');
    assert.equal(history.options.headers.ApiKey,credentials.apiKey);
    assert.equal(history.options.headers['Content-Type'],'application/json');
    assert.deepEqual(JSON.parse(history.options.body),{deviceId:credentials.deviceId,deviceKey:credentials.deviceKey});
    assert.equal(f.calls.at(-1).kind,'status');
    assert.equal(f.count('submit'),0);
    f.data.history.task_list=[];
  }
  assert.deepEqual(f.calls.map(x=>x.kind),['device','list','params','history','status','device','list','history','status']);
  const receipt=await f.client.submit(frozen());
  assert.equal(receipt.status,'ACCEPTED');
  await reject(f.client.submit(frozen()),'LIANKE_PREFLIGHT_REQUIRED');
  assert.equal(f.count('submit'),1);
});

test('USB1 conflict resolution requires the single matching USB inkjet with live status support',async()=>{
  for(const row of [{port:631},{isPrinter:0},{isPrinter:'1'},{driver_type:0},{driver_type:'1'},
    {printer_name:'other'},{driver_name:'other'},{species:4},{species:null},{printer_species:7},
    {support_status:false},{support_status:'true'},{ip_addr:'127.0.0.1'},{markers:'network'},
    {product:'unrelated'},{product:'ip110 series'},{product:null},{vendor:'other'},{idVendor:'dead'},{idProduct:'c0de'},
    {printer_state:'stopped'},{printer_state:'outOfPaper'}]){
    const f=conflicting();
    Object.assign(f.usb,row);
    await assert.rejects(f.client.preflight());
    assert.equal(f.count('history'),0);
    await reject(f.client.submit(frozen()),'LIANKE_PREFLIGHT_REQUIRED');
  }
  const f=conflicting();
  f.data.list.row.push({...f.usb,port:631});
  await reject(f.client.preflight(),'LIANKE_PRINTER_BUSY');
  assert.equal(f.count('history'),0);
});

test('USB1 conflict requires complete terminal rows, no live, ambiguous, partial, or duplicated history',async()=>{
  for (const state of ['READY','PARSING','SENDING','SET_REVOKE','NEW',null,'FAILURE','REVOKED']) {
    const f=conflicting();
    f.data.history.task_list[1].status=state;
    await assert.rejects(f.client.preflight());
    assert.equal(f.count('status'),0);
    assert.equal(f.count('submit'),0);
  }
  for(const update of [
    h=>h.task_list=null, h=>h.total=600, h=>h.has_more=true, h=>h.device_id='other',
    h=>h.task_list.push(null),h=>h.task_list.push(h.task_list[0]),
    h=>h.task_list[0].task_id='', h=>h.task_list[0].task_state='SENDING',
    h=>h.task_list[0].job_status=0,h=>h.task_list[1].result.code=200,
    h=>delete h.task_list[1].result,h=>delete h.task_list[0].job_status
  ]){
    const f=conflicting();
    await f.client.preflight();
    update(f.data.history);
    await reject(f.client.preflight(),'LIANKE_HISTORY_UNCLEAR');
    await reject(f.client.submit(frozen()),'LIANKE_PREFLIGHT_REQUIRED');
    assert.equal(f.count('status'),1);
    assert.equal(f.count('submit'),0);
  }
});

test('USB1 live telemetry wins over an empty queue, and any failure invalidates old permission',async()=>{
  for(const change of [{printing:true},{printing:0},{headOpened:true},{outOfPaper:true},{paperJam:true},{pause:true},
    {outOfInk:true},{outOfInk:undefined},{outOfRibbon:true},{statusCode:'41208'},{statusCode:undefined},
    {statusCode:0},{statusCode:false},{msg:null},{msg:undefined},{msg:'未知'},{msg:'就绪，缺墨'},
    {msg:'未准备就绪'},{msg:'not yet ready'},{msg:'unready'},{msg:'already'},
    {errCode:undefined},{errCode:0},{errCode:false},{errCode:'0'},{msg:'正在打印'},{msg:'Printer not ready'}]){
    const f=conflicting();
    await f.client.preflight();
    f.data.history.task_list=[];
    Object.assign(f.data.status,change);
    await assert.rejects(f.client.preflight());
    await reject(f.client.submit(frozen()),'LIANKE_PREFLIGHT_REQUIRED');
    assert.equal(f.count('history'),2);
    assert.equal(f.count('submit'),0);
  }
  const f=conflicting();
  f.override.history=()=>{throw Error(privateText)};
  await reject(f.client.preflight(),'LIANKE_HISTORY_UNCLEAR');
  assert.equal(f.count('submit'),0);
  assert.equal(f.count('status'),0);
});

test('USB1 trial pins the observed firmware and live response even after a list turns idle',async()=>{
  for(const state of ['printing','idle']) {
    const f=conflicting();
    f.usb.printer_state=state;
    f.data.status.msg='Ready';
    await f.client.preflight();
    f.data.device.version.software='2.1.178';
    await reject(f.client.preflight(),'LIANKE_DEVICE_MISMATCH');
    await reject(f.client.submit(frozen()),'LIANKE_PREFLIGHT_REQUIRED');
    delete f.data.device.version.software;
    await reject(f.client.preflight(),'LIANKE_DEVICE_MISMATCH');
    f.data.device.version.software='2.1.177';
    delete f.data.status.errCode;
    await reject(f.client.preflight(),'LIANKE_PRINTER_NOT_READY');
    assert.equal(f.count('submit'),0);
  }
});

test('only injected credentials and a fixed HTTPS destination, redacted configuration failure', () => {
  for (const change of [{ apiKey: '' }, { apiKey: 'bad\r\nheader' }, { deviceId: ' ' }, { deviceKey: undefined },
    { timeoutMs: NaN }, { timeoutMs: -1 }, { fetchImpl: 1 }, { baseUrl: 'https://other.invalid' },
    { devicePort: 2 }, { printerModel: 'Other' }, { callbackUrl: 'https://other.invalid/' }]) {
    assert.throws(() => createLiankeV3Client({ ...credentials, fetchImpl() {}, ...change }), error => {
      scrubbed(error);
      return error.code === 'LIANKE_CONFIG_INVALID';
    });
  }
  scrubbed(fixture().client);
});

test('GET-only preflight, USB1 selection, driver cache, no optional status request without support', async () => {
  const f = fixture();
  const summary = await f.client.preflight();
  assert.deepEqual(summary, { ready: true, devicePort: 1, printerModel: model, statusChecked: true, customPaperVerified: false });
  scrubbed(summary);
  assert.deepEqual(f.calls.map(c => c.kind), ['device', 'list', 'params', 'status']);
  f.usb.support_status = false;
  assert.equal((await f.client.preflight()).statusChecked, false);
  assert.deepEqual(f.calls.slice(4).map(c => c.kind), ['device', 'list']);
  for (const { kind, parsed, options } of f.calls) {
    assert.equal(parsed.origin, root);
    assert.equal(parsed.pathname, paths[kind]);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.headers.ApiKey, credentials.apiKey);
    assert.equal(options.body, undefined);
    assert.ok(options.signal instanceof AbortSignal);
    const device = { deviceId: credentials.deviceId, deviceKey: credentials.deviceKey };
    const expected = { device, list: { ...device, printerType: '1' }, params: { printerModel: model },
      status: { ...device, usbPort: '1' } }[kind];
    assert.deepEqual([...parsed.searchParams], Object.entries(expected));
  }
});

test('wrong hardware, offline, expired or unsupported API prevents all writes', async () => {
  for (const [block, field, value, reason] of [
    ['version', 'hardware', 'other', 'LIANKE_DEVICE_MISMATCH'], ['info', 'usb_port_num', 0, 'LIANKE_DEVICE_MISMATCH'],
    ['info', 'online', null, 'LIANKE_OFFLINE'], ['info', 'online', 0, 'LIANKE_OFFLINE'],
    ['info', 'api_support', 0, 'LIANKE_API_UNAVAILABLE'], ['info', 'is_expire', true, 'LIANKE_API_UNAVAILABLE']
  ]) {
    const f = fixture();
    f.data.device[block][field] = value;
    await reject(f.client.preflight(), reason);
    await reject(f.client.submit(frozen()), 'LIANKE_PREFLIGHT_REQUIRED');
    assert.equal(f.calls.length, 1);
  }
});

test('no fallback to USB2, IP printer, similar names, unadapted driver or ambiguous USB1', async () => {
  for (const delta of [{ port: 2 }, { port: 631 }, { printer_name: 'Canon iP1100 series' },
    { driver_name: 'Other' }, { isPrinter: 0 }, { driver_type: 0 }, { driver_type: 2 }, { support_status: 'false' },
    { printer_state: 'printing' }, { printer_state: 'outOfPaper' }, { duplicate: true }]) {
    const f = fixture();
    if (delta.duplicate) f.data.list.row.push({ ...f.usb, port: '1' });
    else Object.assign(f.usb, delta);
    await assert.rejects(f.client.preflight(), error => error.code.startsWith('LIANKE_'));
    assert.equal(f.count('params'), 0);
    assert.equal(f.count('submit'), 0);
  }
});

test('USB1 busy, unconfirmed and model mismatch are distinct failures, never dispatch permissions', async () => {
  for (const [delta,code] of [
    [{isPrinter:0,printer_state:''}, 'LIANKE_USB1_UNCONFIRMED'],
    [{isPrinter:'0',printer_state:'idle'}, 'LIANKE_USB1_UNCONFIRMED'],
    [{isPrinter:0,printer_state:'printing'}, 'LIANKE_PRINTER_BUSY'],
    [{isPrinter:1,printer_state:'printing'}, 'LIANKE_PRINTER_BUSY'],
    [{isPrinter:0,printer_state:'printing',driver_name:'Other'}, 'LIANKE_PRINTER_MISMATCH'],
    [{isPrinter:0,printer_state:'printing',driver_type:2}, 'LIANKE_PRINTER_MISMATCH'],
    [{printer_state:'stopped'}, 'LIANKE_PRINTER_NOT_READY'],
    [{printer_state:privateText}, 'LIANKE_PRINTER_NOT_READY'],
    [{support_status:'true'}, 'LIANKE_USB1_UNCONFIRMED']
  ]) {
    const f = fixture();
    await f.client.preflight();
    Object.assign(f.usb,delta);
    await reject(f.client.preflight(),code);
    await reject(f.client.submit(frozen()),'LIANKE_PREFLIGHT_REQUIRED');
    assert.deepEqual(f.calls.slice(4).map(c=>c.kind),['device','list']);
  }
});

test('explicit live printing cannot override a simultaneous fault or an incomplete reply', async () => {
  for (const [change,code] of [
    [{printing:'1'},'LIANKE_PRINTER_BUSY'],
    [{printing:1},'LIANKE_PRINTER_BUSY'],
    [{printing:true,headOpened:true},'LIANKE_PRINTER_NOT_READY'],
    [{printing:true,pause:undefined},'LIANKE_PRINTER_NOT_READY'],
    [{printing:true,errCode:'E1'},'LIANKE_PRINTER_NOT_READY'],
    [{printing:null},'LIANKE_PRINTER_NOT_READY'],
    [{printing:'false'},'LIANKE_PRINTER_NOT_READY']
  ]) {
    const f=fixture();
    Object.assign(f.data.status,change);
    await reject(f.client.preflight(),code);
    await reject(f.client.submit(frozen()),'LIANKE_PREFLIGHT_REQUIRED');
    assert.deepEqual(f.calls.map(c=>c.kind),['device','list','params','status']);
  }
});

test('capabilities and live error flags checked; failed recheck invalidates previous readiness', async () => {
  for (const caps of [{ Copies: 0 }, { Duplex: { on: 2 } }, { Orientation: { other: 2 } }]) {
    const f = fixture();
    Object.assign(f.data.params.Capabilities, caps);
    await reject(f.client.preflight(), 'LIANKE_PARAMS_UNSUPPORTED');
  }
  for (const key of ['headOpened', 'printing', 'paperJam', 'outOfPaper', 'outOfRibbon', 'outOfInk', 'pause', 'errCode']) {
    const f = fixture();
    await f.client.preflight();
    f.data.status[key] = key === 'errCode' ? 1 : true;
    await reject(f.client.preflight(), key === 'printing' ? 'LIANKE_PRINTER_BUSY' : 'LIANKE_PRINTER_NOT_READY');
    await reject(f.client.submit(frozen()), 'LIANKE_PREFLIGHT_REQUIRED');
    assert.equal(f.count('submit'), 0);
  }
});

test('one frozen multipart PDF, long-edge feed, no scaling, rotation, external URL or callback', async () => {
  const f = fixture(), input = frozen(2), expected = Buffer.from(input.pdf);
  await f.client.preflight();
  const pending = f.client.submit(input);
  input.pdf.fill(0);
  assert.deepEqual(await pending, { status: 'ACCEPTED', taskId });
  assert.equal(f.count('submit'), 1);
  const { parsed, options } = f.calls.at(-1);
  assert.equal(parsed.href, root + paths.job);
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers.ApiKey, credentials.apiKey);
  assert.equal(options.headers['Content-Type'], undefined);
  const form = options.body;
  assert.ok(form instanceof FormData);
  const expectedFields = {
    deviceId: credentials.deviceId, deviceKey: credentials.deviceKey, devicePort: '1', printerModel: model,
    dmPaperSize: '0', dmPaperWidth: '1900', dmPaperLength: '1300', dmOrientation: '1', dmCopies: '1', dmDuplex: '1',
    jpAutoScale: '0', jpScale: 'none', jpAutoRotate: '0', jpAutoAlign: 'z1', pdfRev: '0',
    reportDeviceStatus: '1', reportPrinterStatus: '1'
  };
  assert.deepEqual([...form.keys()].sort(), [...Object.keys(expectedFields), 'jobFile'].sort());
  for (const [k, v] of Object.entries(expectedFields)) assert.equal(form.get(k), v);
  const file = form.get('jobFile');
  assert.equal(file.name, 'overlay.pdf');
  assert.equal(file.type, 'application/pdf');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), expected);
  await reject(f.client.submit(frozen()), 'LIANKE_PREFLIGHT_REQUIRED');
  assert.equal(f.count('submit'), 1);
});

test('missing freeze, modified bytes, mismatched geometry, duplicate options and oversized payload fail before POST', async () => {
  const bare = Buffer.from('%PDF-1.6\n%%EOF\n');
  for (const input of [undefined, { ...frozen(), sha256: 'a'.repeat(64) }, { pdf: bare, sha256: sha(bare) },
    frozen(1, '/MediaBox [0 0 368.503937 538.582677] /Rotate 0'), frozen(1, '/MediaBox [0 0 538.582677 368.503937] /Rotate 90'),
    { ...frozen(), dmCopies: 2 }, { ...frozen(), pdf: 'https://other.invalid/file.pdf' },
    { ...frozen(), pdf: Buffer.alloc(16 * 1024 * 1024 + 1) }]) {
    const f = fixture();
    await f.client.preflight();
    await reject(f.client.submit(input), 'LIANKE_PDF_INVALID');
    assert.equal(f.count('submit'), 0);
  }
});

test('concurrent readiness and submit calls cannot share a permit or run parallel status checks', async () => {
  const f = fixture();
  const check = f.client.preflight();
  await reject(f.client.preflight(), 'LIANKE_BUSY');
  await check;
  const first = f.client.submit(frozen());
  await reject(f.client.submit(frozen()), 'LIANKE_PREFLIGHT_REQUIRED');
  assert.equal((await first).status, 'ACCEPTED');
  assert.equal(f.count('status'), 1);
  assert.equal(f.count('submit'), 1);
});

test('only explicit documented refusal without a ticket is REJECTED', async () => {
  for (const code of [5001, 5002, 5011, 11203]) {
    const f = fixture({ override: { submit: () => Response.json({ code, msg: privateText }) } });
    await f.client.preflight();
    assert.deepEqual(await f.client.submit(frozen()), { status: 'REJECTED', code });
    assert.equal(f.count('submit'), 1);
  }
});

test('lost, redirected, invalid, oversized or conflicting submit responses stay UNKNOWN with no automatic retry', async () => {
  for (const submit of [
    url => { throw new Error(url + privateText + credentials.apiKey); },
    () => Response.redirect('https://elsewhere.invalid', 307),
    () => new Response('broken', { headers: { 'Content-Type': 'application/json' } }),
    () => new Response('x'.repeat(1024 * 1024 + 1), { headers: { 'Content-Type': 'application/json' } }),
    () => Response.json({ code: 200, data: { task_id: taskId } }, { status: 502 }),
    () => Response.json({ code: 200, data: { task_id: credentials.deviceKey } }),
    () => Response.json({ code: 200, data: {} }),
    () => Response.json({ code: 5002, data: { task_id: taskId } }),
    () => Response.json({ code: 9999, msg: privateText }),
    () => Response.json({ code: 200, data: { task_id: taskId } }, { headers: { 'Content-Length': '2000000' } })
  ]) {
    const f = fixture({ override: { submit } });
    await f.client.preflight();
    assert.deepEqual(await f.client.submit(frozen()), { status: 'UNKNOWN' });
    await reject(f.client.submit(frozen()), 'LIANKE_PREFLIGHT_REQUIRED');
    assert.equal(f.count('submit'), 1);
  }
});

test('deadline includes a stalled body, aborts once, and does not trigger another POST', async () => {
  const f = fixture({ timeoutMs: 25, override: { submit: () =>
    new Response(new ReadableStream({ start() {} }), { headers: { 'Content-Type': 'application/json' } }) } });
  await f.client.preflight();
  assert.deepEqual(await f.client.submit(frozen()), { status: 'UNKNOWN' });
  assert.ok(f.calls.at(-1).options.signal.aborted);
  assert.equal(f.count('submit'), 1);
});

test('only the matching GET task result distinguishes queue success and printer result', async () => {
  for (const [state, code, expected] of [
    ['READY', undefined, 'PENDING'], ['PARSING', undefined, 'PENDING'], ['SENDING', undefined, 'PENDING'],
    ['SET_REVOKE', undefined, 'PENDING'], ['REVOKED', undefined, 'REVOKED'], ['FAILURE', undefined, 'FAILED'],
    ['SUCCESS', 503, 'FAILED'], ['SUCCESS', 200, 'SUCCEEDED'], ['SUCCESS', undefined, 'UNKNOWN'],
    ['SUCCESS', '200', 'UNKNOWN'], ['OTHER', 200, 'UNKNOWN']
  ]) {
    const f = fixture();
    f.data.query = { task_state: state, task_result: { code, msg: privateText } };
    const result = await f.client.query({ taskId });
    assert.equal(result.status, expected);
    scrubbed(result);
    assert.equal(f.calls.length, 1);
    const { parsed, options } = f.calls[0];
    assert.equal(parsed.origin + parsed.pathname, root + paths.job);
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.ApiKey, credentials.apiKey);
    assert.equal(options.redirect, 'error');
    assert.deepEqual(Object.fromEntries(parsed.searchParams), {
      deviceId: credentials.deviceId, deviceKey: credentials.deviceKey, devicePort: '1', task_id: taskId
    });
  }
});

test('mismatched task, device, port, invalid route or network response cannot become success', async () => {
  const f = fixture();
  await reject(f.client.query({ taskId: 'x&deviceId=other' }), 'LIANKE_TASK_INVALID');
  assert.equal(f.calls.length, 0);
  for (const mismatch of [{ task_id: 'other' }, { device_id: 'other' }, { device_port: 2 }]) {
    const g = fixture();
    Object.assign(g.data.query, mismatch);
    assert.deepEqual(await g.client.query({ taskId }), { status: 'UNKNOWN' });
  }
  for (const action of [
    url => { throw new Error(url + privateText); },
    () => Response.redirect('https://elsewhere.invalid', 302),
    () => Response.json({ code: 497, msg: privateText })
  ]) {
    const g = fixture({ override: { device: action, query: action } });
    await reject(g.client.preflight(), 'LIANKE_PREFLIGHT_FAILED');
    assert.deepEqual(await g.client.query({ taskId }), { status: 'UNKNOWN' });
    assert.deepEqual(g.calls.map(c => c.kind), ['device', 'query']);
  }
});
