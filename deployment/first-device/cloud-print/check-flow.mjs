// Rehearsal uses an ephemeral phone key, a private SQLite pair, real HTTP
// via loopback, and an in-process vendor fixture. Never reads live credentials.
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, ok, rejects, persisted } from '../electronic/check-flow.mjs';

const digest = b => createHash('sha256').update(b).digest('hex');
export const actionsPath = '/api/app/sales';
export function printRequest(f, body, headers) {
  return f.request(actionsPath, { printCommand:body }, headers);
}
export function action(order, name = 'PRINT', attempt) {
  return { action: name, operationId: randomUUID(), orderId: order.id, expectedRevision: order.revision,
    ...(attempt && { attemptId: attempt.id }),
    ...(['PRINT','REPRINT'].includes(name) && { cloudConsent: 'TEST_USB1' }) };
}
export async function saleRequest(f, mode = 'ELECTRONIC', recognized = true) {
  const sku = 'SKU-S';
  const candidate = recognized && ok(await f.request('/api/app-recognition/text',
    { operationId: randomUUID(), text: '好运店大罐两瓶' }));
  const q = ok(await f.request('/api/prices?' + new URLSearchParams({
    customerId: 'C-A', skuId: sku, unit: '瓶' })));
  assert.equal(q.priceCents, 420);
  return { checked: true, customerId: 'C-A', operationId: randomUUID(), mode,
    ...(mode === 'PAPER' && { cloudConsent: 'TEST_USB1' }),
    ...(candidate && { appRecognition: { id: candidate.id, version: candidate.version } }),
    items: [{ skuId: sku, unit: '瓶', quantity: 2, priceCents: q.priceCents, priceVersion: q.version }] };
}

export function vendorFixture(usbConflict = false) {
  const key = randomUUID(), device = randomUUID(), secret = randomUUID();
  const jobs = [], reads = [];
  let consumedChecks = 0;
  const json = data => Response.json({ code: 200, data });
  const config = { apiKey: key, deviceId: device, deviceKey: secret, fetchImpl: async (ref, init) => {
    const url = new URL(ref);
    assert.equal(url.origin, 'https://cloud.liankenet.com');
    assert.equal(init.headers.ApiKey, key);
    assert.equal(init.redirect, 'error');
    if (usbConflict && url.pathname === '/api/print/query_device_task') {
      assert.equal(init.method,'POST');
      assert.equal(url.search,'');
      assert.equal(init.headers['Content-Type'],'application/json');
      assert.equal(init.body,JSON.stringify({deviceId:device,deviceKey:secret}));
      reads.push(url.pathname);
      return json({task_list:[{task_id:randomUUID(),status:'SUCCESS',job_status:0,result:{code:500}},
        {task_id:randomUUID(),status:'SUCCESS',job_status:1,result:{code:200}}]});
    }
    if (init.method === 'POST') {
      assert.equal(url.pathname, '/api/print/job');
      if (usbConflict) {
        assert.deepEqual(reads.slice(-2),['/api/print/query_device_task','/api/device/printer_status']);
        // A blocked live check consumes a read, but does not create a job.
        // Require one fresh pair for this submission, never a previous pair.
        assert(reads.length >= consumedChecks + 2);
        consumedChecks = reads.length;
      }
      const form = init.body;
      assert.equal(form.get('deviceId'), device);
      assert.equal(form.get('deviceKey'), secret);
      const pdf = Buffer.from(await form.get('jobFile').arrayBuffer());
      assert.equal(pdf.subarray(0,5).toString(), '%PDF-');
      assert.equal(url.search, '');
      for (const [k,v] of Object.entries({devicePort:1,dmPaperSize:0,dmPaperLength:1300,
        dmPaperWidth:1900,dmCopies:1,dmDuplex:1,dmOrientation:1,jpAutoRotate:0,jpAutoScale:0,jpScale:'none'}))
        assert.equal(form.get(k),String(v));
      const id = randomUUID();
      jobs.push({id, hash: digest(pdf)});
      return json({ task_id: id });
    }
    assert.equal(init.method,'GET');
    reads.push(url.pathname);
    if (url.pathname !== '/api/print/printer_params') {
      assert.equal(url.searchParams.get('deviceId'), device);
      assert.equal(url.searchParams.get('deviceKey'), secret);
    }
    switch (url.pathname) {
      case '/api/device/device_info':
        return json({ version: { hardware: 'LP-N110W_D2', software: '2.1.177' },
          info: { online: 1, usb_port_num: 1, api_support: 1, is_expire: 0 } });
      case '/api/external_api/printer_list':
        return json({ total: 1, row: [{ isPrinter: 1, port: 1, printer_name: 'Canon iP110 series',
          driver_name: 'Canon iP110 series', driver_type: 1, support_status: true,
          ...(usbConflict ? {printer_state:'printing',product:'iP110 series',species:5} : {printer_state:'idle'}) }] });
      case '/api/print/printer_params':
        return json({ Capabilities: { Copies: 99, Duplex: { '关闭': 1 }, Orientation: { '竖向': 1 } } });
      case '/api/device/printer_status':
        return json({ headOpened: false, outOfPaper: false, paperJam: false, pause: false, printing: false,
          outOfInk:false, errCode:null, statusCode:'0', msg:'打印机就绪' });
      case '/api/print/job':
        assert(jobs.some(row => row.id === url.searchParams.get('task_id')));
        return json({ task_id: url.searchParams.get('task_id'), task_state: 'SUCCESS', task_result: { code: 200 } });
      default: throw Error('Unexpected vendor operation');
    }
  } };
  return { jobs, reads, config };
}

export async function checkCloudFlow(createApplication, createLiankeV3Client, usbConflict = false) {
  const fixture = vendorFixture(usbConflict);
  const start = options => createApplication({ ...options,
    cloudPrint: { profile: 'W49_TRIAL', client: createLiankeV3Client(fixture.config) } });
  const f = await sandbox(start);
  const call = async (body, path) => ok(await (path ? f.request(path,body) : printRequest(f,body)));
  const state = () => persisted(f.directory);
  const history = async () => ok(await f.request('/api/bootstrap'));
  try {
    rejects(await printRequest(f,{},{'User-Agent':'YJZIntegrated/1'}),401);
    const boot = await f.bind();
    assert.equal(boot.appCloudPrint?.port, 'USB1');
    assert.equal(boot.appCloudPrint?.copies, 1);
    const sale = await saleRequest(f);
    const o = await call(sale, '/api/app/sales');
    assert.equal(o.totals.receivableCents,840);
    assert.equal(fixture.jobs.length,0);
    const original = state();
    const attempt = action(o);
    const once = await call(attempt);
    assert.equal(once.status,'SPOOLER_ACCEPTED');
    assert.equal(once.cloudStatus,'ACCEPTED');
    assert.equal(once.canConfirmMissing,false);
    const read = await history();
    assert.equal(read.printAttempts.length,1);
    const file = state().printAttempts[0].document;
    assert.equal(digest(readFileSync(join(f.directory,'documents',file.relativePath))), fixture.jobs[0].hash);
    assert.equal(file.sha256,fixture.jobs[0].hash);
    for (const hidden of [fixture.config.deviceId,fixture.config.deviceKey,fixture.config.apiKey,fixture.jobs[0].id,file.relativePath]) {
      assert(!JSON.stringify([once,read]).includes(hidden));
    }
    await f.start();
    assert.equal((await call(attempt)).id,once.id);
    assert.equal((await call(action(o))).id,once.id);
    const status = await call(action(o,'QUERY',once));
    assert.equal(status.cloudStatus,'SUCCEEDED');
    assert.equal(status.status,'SPOOLER_ACCEPTED');
    assert.equal(fixture.jobs.length,1);
    const paper = { ...action(o,'PAPER',once), printed: true };
    assert.equal((await call(paper)).status,'PAPER_CONFIRMED');
    assert.equal((await call(paper)).status,'PAPER_CONFIRMED');
    rejects(await printRequest(f,action(o,'REPRINT',once)),409);
    const after = state();
    for (const key of ['orders','salesEvents','appRecognitions','prices','priceEvents','edgeDevices'])
      assert.deepEqual(after[key],original[key],key);
    const direct = await saleRequest(f,'PAPER');
    const paperOrder = await call(direct, '/api/app/sales');
    assert.equal(paperOrder.directSubmission.code,'PRINT_SPOOLER_ACCEPTED');
    assert.equal(paperOrder.cloudAttempt.status,'SPOOLER_ACCEPTED');
    assert.equal((await call(direct,'/api/app/sales')).id,paperOrder.id);
    const a = paperOrder.cloudAttempt;
    await call(action(paperOrder,'QUERY',a));
    const missed = await call({ ...action(paperOrder,'PAPER',a), printed:false, queueChecked:true });
    assert.equal(missed.status,'PAPER_NOT_PRINTED');
    const retry = action(paperOrder,'REPRINT',a);
    const child = await call(retry);
    assert.equal(child.reprintOf,a.id);
    assert.equal(child.cloudStatus,'ACCEPTED');
    assert.equal((await call(retry)).id,child.id);
    assert.equal((await call(action(paperOrder,'REPRINT',a))).id,child.id);
    assert.equal(fixture.jobs[1].hash,fixture.jobs[2].hash);
    await f.start();
    assert.equal((await call(direct,'/api/app/sales')).id,paperOrder.id);
    assert.equal(fixture.jobs.length,3);
    const end = state();
    assert.equal(end.orders.length,2);
    assert.equal(end.salesEvents.length,2);
    assert.equal(end.printAttempts.length,3);
    assert.equal(end.salesEvents.reduce((n,v)=>n+v.amountCents,0),1680);
    for (const row of end.orders) assert.equal(end.salesEvents.filter(v=>v.orderId===row.id && v.type==='SALE').length,1);
    for (const p of ['/api/print-attempts','/api/returns','/api/edge/print/claim',actionsPath+'/fake/reprint']) rejects(await f.request(p,{}),404);
    rejects(await f.request('/api/documents/'+file.id+'.pdf'),404);
    return { provider:'in-process fixture', liveRequests:0, electronicBefore:[1,1,0],
      electronicAfter:[1,1,1], afterPaperAndReprint:[2,2,3], salesCents:1680, sameReprintDocument:true,
      reloaded:true, paperConfirmedByTestOnly:true,
      ...(usbConflict && {usbHistoryChecks:fixture.reads.filter(p=>p==='/api/print/query_device_task').length,
        usbLiveChecks:fixture.reads.filter(p=>p==='/api/device/printer_status').length}) };
  } finally { await f.close(); }
}
