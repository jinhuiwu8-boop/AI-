// Temporary W49D calibration candidate. No sale/reprint calls, no queue, no
// credentials read here. An offline grant fixes the input and output digests.
import { createHash } from 'node:crypto';
import { openSync, closeSync, readFileSync, writeFileSync, fsyncSync, lstatSync,
  readdirSync, constants, fstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../shared/errors.mjs';

const id = 'W49C-USB1-IP110-OFFSET-02';
const lifetime = 24*60*60*1000;
const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const pin = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const hash = v => createHash('sha256').update(v).digest('hex');
const isRecord = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v, keys) => isRecord(v) && Object.keys(v).length === keys.length &&
  keys.every(k => Object.hasOwn(v,k));
const categories = new Set(['TIMEOUT','TRANSPORT','HTTP','FORMAT','STREAM','JSON','SCHEMA','TICKET','OTHER']);
const finished = new Set(['BLOCKED','ACCEPTED','UNKNOWN','REJECTED']);
const fail = () => { throw new DomainError('OFFSET_LOCKED', '校准条件未满足。请只查看原单，不要补打。',409); };
function requireThat(ok) { if (!ok) fail(); }
const privateMode = st => process.platform === 'win32' || (st.mode & 0o077) === 0;
const paths = ['grant.json','sample.pdf','claim.json','intent.json','result.json'];

function boundDevice(directory) {
  const db = new DatabaseSync(join(directory,'first-device.sqlite'),{readOnly:true});
  try {
    const rows=db.prepare('SELECT public_key AS key FROM app_device WHERE id=1 AND revoked_at IS NULL').all();
    requireThat(rows.length===1 && typeof rows[0].key==='string' && rows[0].key.length>0);
    return hash(rows[0].key);
  } finally { db.close(); }
}

function files(directory) {
  function check() {
    const st = lstatSync(directory);
    requireThat(st.isDirectory() && privateMode(st));
    const entries = readdirSync(directory);
    requireThat(entries.every(n => paths.includes(n)) && paths.slice(0,2).every(n => entries.includes(n)));
    return entries;
  }
  function read(name,binary=false) {
    const file = join(directory,name);
    const meta = lstatSync(file);
    requireThat(meta.isFile() && meta.nlink === 1 && privateMode(meta) && meta.size > 0 &&
      meta.size < (name === 'sample.pdf' ? 1024*1024 : 4096));
    const fd = openSync(file,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const st = fstatSync(fd);
      requireThat(meta.ino === st.ino && meta.dev === st.dev && st.size === meta.size);
      const raw = readFileSync(fd);
      requireThat(raw.length === st.size);
      return binary || name === 'sample.pdf' ? raw : JSON.parse(raw.toString('utf8'));
    } finally { closeSync(fd); }
  }
  function create(name,value) {
    // Exclusive, append-only phases. Any interrupted or torn record consumes
    // the slot. Recovery on restart only reads it, never submits again.
    const fd=openSync(join(directory,name),'wx',0o600);
    try {
      writeFileSync(fd,JSON.stringify(value)+'\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (process.platform !== 'win32') {
      const parent=openSync(directory,constants.O_RDONLY | constants.O_DIRECTORY);
      try { fsyncSync(parent); } finally { closeSync(parent); }
    }
    requireThat(JSON.stringify(read(name)) === JSON.stringify(value));
  }
  return { check,read,create };
}

// All four business records and the previous, unsent experiment are read-only.
// The new grant is bound to the raw bytes of the old receipt, not just its state.
function verifyPrevious(directory,record,state) {
  const prev=files(join(directory,'offset-w49d'));
  const expected=['grant.json','sample.pdf','claim.json','result.json'];
  const present=prev.check();
  requireThat(expected.length===present.length && expected.every(k=>present.includes(k)));
  const blobs=expected.map(k=>prev.read(k,true));
  requireThat(pin(record.prior) && hash(JSON.stringify(blobs.map(hash)))===record.prior);
  const decode=i=>JSON.parse(blobs[i].toString('utf8'));
  const old=decode(0), claim=decode(2), result=decode(3);
  requireThat(exact(old,['trial','business','source','derived','binding','issuedAt','orderId','attemptId']) &&
    old.trial==='W49C-USB1-IP110-OFFSET-01' && old.source===record.source && old.derived===record.derived &&
    old.binding===record.binding && old.orderId===record.orderId && old.attemptId===record.attemptId &&
    hash(blobs[1])===record.derived && pin(old.business) && old.business!==record.business &&
    Number.isSafeInteger(old.issuedAt) && old.issuedAt>0 &&
    exact(claim,['at','operationId','source','derived']) && uuid(claim.operationId) &&
    claim.source===old.source && claim.derived===old.derived && Number.isSafeInteger(claim.at) &&
    exact(result,['at','operationId','state']) && result.operationId===claim.operationId &&
    result.state==='BLOCKED' && Number.isSafeInteger(result.at) && old.issuedAt<=claim.at &&
    claim.at-old.issuedAt<lifetime && claim.at<=result.at && result.at<=record.issuedAt);
  const [a,b,c,d]=state.printAttempts;
  const hundred=state.orders.find(o=>o.id===c?.orderId);
  requireThat(state.printAttempts.length===4 && hundred?.mode==='ELECTRONIC' && hundred.type==='SALE' &&
    hundred.testOnly===true && hundred.revision===1 && hundred.revisions?.length===1 &&
    hundred.id!==a.orderId && hundred.totals.receivableCents===10000 && hundred.totals.goodsCents===10000 &&
    state.salesEvents.filter(e=>e.orderId===hundred.id).length===1 &&
    state.salesEvents.some(e=>e.orderId===hundred.id && e.type==='SALE' && e.amountCents===10000 &&
      e.receivableCents===10000 && e.revision===1 && e.testOnly===true) &&
    new Set([a.id,b.id,c.id,d.id]).size===4 && [c,d].every(t=>uuid(t.id) && t.orderId===hundred.id &&
      t.revision===1 && t.copies===1 && t.testOnly===true && t.cloud?.profile==='W49_TRIAL' &&
      uuid(t.documentId) && t.documentId===t.document?.id && t.documentSha256===t.document?.sha256 &&
      t.document?.templateId==='w49-ip110-right-edge-trial' && t.document?.calibrationStatus==='UNVALIDATED') &&
    !c.reprintOf && d.reprintOf===c.id && c.documentId===d.documentId && c.documentSha256===d.documentSha256 &&
    ![record.source,record.derived].includes(c.documentSha256) &&
    c.status==='FAILED_BEFORE_SPOOL' && c.cloud.state==='PREFLIGHT_FAILED' && !c.cloud.taskId && !c.cloud.sentAt &&
    d.status==='SPOOLER_ACCEPTED' && d.cloud.state==='ACCEPTED' && typeof d.cloud.taskId==='string' &&
    uuid(d.cloud.taskId.toLowerCase()) && d.cloud.taskId.toLowerCase()!==b.cloud.taskId.toLowerCase());
  return claim.operationId;
}

function target(state, historical) {
  const a=state.printAttempts?.[0], b=state.printAttempts?.[1];
  const order=state.orders.find(x=>x.id === a?.orderId);
  requireThat(state.uiScope==='FIRST_DEVICE_TEST' && state.edgeDevices.length===0 && order?.testOnly===true &&
    order.mode==='ELECTRONIC' && order.type==='SALE' && order.revision===1 && order.revisions?.length===1 &&
    order.customerId==='C-A' && order.appRecognition && !order.sourceJobId &&
    state.appRecognitions.filter(x=>x.reviewOrderId===order.id).length===1 &&
    order.totals.goodsCents===840 && order.totals.receivableCents===840 &&
    order.items.length===1 && order.items[0].skuId==='SKU-S' && order.items[0].priceCents===420 &&
    order.items[0].unit==='瓶' && order.items[0].quantity===2 && order.items[0].lineAmountCents===840 &&
    typeof order.createdAt==='string' && /^2026-12-15$/.test(new Date(Date.parse(order.createdAt)+28800000).toISOString().slice(0,10)) &&
    state.salesEvents.filter(e=>e.orderId===order.id).length===1 &&
    state.salesEvents.some(e=>e.type==='SALE' && e.testOnly===true && e.orderId===order.id &&
      e.revision===1 && e.amountCents===840 && e.receivableCents===840) &&
    state.printAttempts.filter(t=>t.orderId===order.id).length===2);
  // Only allow unrelated new activity when displaying a consumed receipt.
  // Issuing a claim or an intent still requires the original entire ledger.
  if (!historical) requireThat(state.orders.length===3 && state.salesEvents.length===3 &&
    state.printAttempts.length===4 && state.salesEvents.every(e=>e.type==='SALE' && e.testOnly===true) &&
    ['amountCents','receivableCents'].every(k=>state.salesEvents.reduce((total,e)=>total+e[k],0)===20840));
  requireThat(uuid(order.id) && uuid(a.id) && uuid(b.id) && a.id!==b.id &&
    [a,b].every(t=>t.orderId===order.id && t.revision===1 && t.copies===1 && t.testOnly===true &&
      t.cloud?.profile==='W49_TRIAL' && uuid(t.documentId) && t.documentId===t.document?.id &&
      t.documentSha256===t.document?.sha256 && t.document?.calibrationStatus==='UNVALIDATED' &&
      t.document?.templateId==='w49-ip110-right-edge-trial') &&
    !a.reprintOf && b.reprintOf===a.id && a.documentSha256===b.documentSha256 && a.documentId===b.documentId &&
    a.status==='PAPER_NOT_PRINTED' && a.cloud.state==='UNKNOWN' && !a.cloud.taskId &&
    b.status==='SPOOLER_ACCEPTED' && b.cloud.state==='ACCEPTED' &&
    typeof b.cloud.taskId==='string' && uuid(b.cloud.taskId.toLowerCase()));
  return { id, orderId:order.id, revision:1, attemptId:b.id };
}

export function createOffsetOnce({ store, documents, dataDirectory, client }) {
  const fileset=files(join(dataDirectory,'offset-w49f'));
  let running=null, phase=null;
  const read=()=>{
    const state=store.read();
    const entries=fileset.check();
    const historical=entries.includes('result.json') && entries.includes('claim.json');
    const base=target(state,historical);
    const rec=fileset.read('grant.json');
    requireThat(exact(rec,['trial','business','source','derived','binding','issuedAt','orderId','attemptId','prior']) &&
      rec.trial===id && rec.orderId===base.orderId && rec.attemptId===base.attemptId &&
      Number.isSafeInteger(rec.issuedAt) && rec.issuedAt>0 &&
      pin(rec.binding) && rec.binding===boundDevice(dataDirectory) &&
      pin(rec.business) && pin(rec.source) && pin(rec.derived) && rec.source!==rec.derived);
    if (!historical) requireThat(hash(JSON.stringify(state))===rec.business);
    const priorOperation=verifyPrevious(dataDirectory,rec,state);
    const other=state.printAttempts[3];
    requireThat(hash(documents.read(other.documentId,'pdf'))===other.documentSha256);
    const doc=state.printAttempts[1];
    requireThat(doc.documentSha256===rec.source && hash(documents.read(doc.documentId,'pdf'))===rec.source);
    const pdf=fileset.read('sample.pdf');
    requireThat(hash(pdf)===rec.derived && pdf.subarray(0,8).toString()==='%PDF-1.6');
    let view='READY';
    if (entries.length>2) {
      const claim=fileset.read('claim.json');
      requireThat(exact(claim,['operationId','at','source','derived']) && uuid(claim.operationId) &&
        claim.source===rec.source && claim.derived===rec.derived && Number.isSafeInteger(claim.at) &&
        claim.at>=rec.issuedAt && claim.at-rec.issuedAt<lifetime && claim.operationId!==priorOperation);
      const sent=entries.includes('intent.json');
      if (sent) {
        const intent=fileset.read('intent.json');
        requireThat(exact(intent,['operationId','at','derived']) && intent.operationId===claim.operationId &&
          intent.derived===rec.derived && Number.isSafeInteger(intent.at) && intent.at>=claim.at);
      }
      view=phase ?? (sent ? 'UNKNOWN' : 'BLOCKED');
      if (entries.includes('result.json')) {
        const receipt=fileset.read('result.json');
        const extra=receipt.state==='ACCEPTED'?['ticket']:
          receipt.state==='UNKNOWN' && categories.has(receipt.category)?['category']:[];
        requireThat(exact(receipt,['operationId','at','state',...extra]) &&
          finished.has(receipt.state) && receipt.operationId===claim.operationId &&
          sent===(receipt.state!=='BLOCKED') && Number.isSafeInteger(receipt.at) && receipt.at>=claim.at &&
          (receipt.state==='ACCEPTED' ? typeof receipt.ticket==='string' && uuid(receipt.ticket.toLowerCase()) &&
            ![doc,other].some(a=>receipt.ticket.toLowerCase()===a.cloud.taskId.toLowerCase())
                                     : !Object.hasOwn(receipt,'ticket')));
        view=receipt.state;
      }
    }
    if (view==='READY' || view==='CHECKING') {
      const now=Date.now();
      requireThat(!historical && now>=rec.issuedAt && now-rec.issuedAt<lifetime);
    }
    return { state,rec,pdf,priorOperation,info:{...base,state:view} };
  };
  function view() {
    try {
      const info=read().info;
      return phase==='CHECKING' && info.state==='READY' ? {...info,state:'CHECKING'} : info;
    }
    catch {
      // Never fall back to reprint if the grant, trial artifact or receipt changed.
      const a=store.read().printAttempts?.[1];
      return {id,orderId:a?.orderId,revision:1,attemptId:a?.id,state:'LOCKED'};
    }
  }
  async function perform(input,verifySession,start) {
    const {operationId}=input;
    let receipt={state:'BLOCKED'};
    let claimed=false, reason='UNAVAILABLE';
    let stage='PREFLIGHT';
    try {
      const pre=await client.preflight();
      requireThat(pre?.ready===true && pre.statusChecked===true && pre.usbHistoryChecked===true &&
        pre.devicePort===1 && pre.printerModel==='Canon iP110 series');
      stage='SESSION';
      verifySession();
      stage='LEDGER';
      const current=read();
      requireThat(current.info.state==='READY' && current.rec.derived===start.rec.derived &&
        current.rec.binding===start.rec.binding && current.rec.issuedAt===start.rec.issuedAt &&
        current.rec.business===start.rec.business && current.rec.source===start.rec.source &&
        current.rec.prior===start.rec.prior);
      stage='CLAIM';
      fileset.create('claim.json',{operationId,at:Date.now(),source:start.rec.source,derived:start.rec.derived});
      requireThat(fileset.read('claim.json').operationId===operationId);
      claimed=true;
      stage='INTENT';
      fileset.create('intent.json',{operationId,at:Date.now(),derived:current.rec.derived});
      phase='SUBMITTING';
      receipt={state:'UNKNOWN',category:'OTHER'};
      const reply=await client.submit({pdf:Buffer.from(current.pdf),sha256:current.rec.derived});
      if (reply?.status==='ACCEPTED' && typeof reply.taskId==='string' && uuid(reply.taskId.toLowerCase()) &&
          !current.state.printAttempts.some(t=>t.cloud?.taskId?.toLowerCase()===reply.taskId.toLowerCase())) {
        receipt={state:'ACCEPTED',ticket:reply.taskId};
      } else if (reply?.status==='REJECTED' && [5001,5002,5011,11203].includes(reply.code)) {
        receipt={state:'REJECTED'};
      } else if (reply?.status==='UNKNOWN' && categories.has(reply.category)) {
        receipt={state:'UNKNOWN',category:reply.category};
      }
    } catch (error) {
      // A single fixed code is safe for the service journal. Never include
      // errors, URLs, device/order identifiers or vendor responses. The on-disk
      // result format stays readable by the original W49D verifier.
      if (receipt.state==='BLOCKED') {
        const allowed=['LIANKE_OFFLINE','LIANKE_PRINTER_BUSY','LIANKE_PRINTER_NOT_READY',
          'LIANKE_USB1_UNCONFIRMED','LIANKE_HISTORY_UNCLEAR','LIANKE_DEVICE_MISMATCH',
          'LIANKE_PRINTER_MISMATCH','LIANKE_USB1_UNAVAILABLE','LIANKE_API_UNAVAILABLE',
          'LIANKE_PARAMS_UNSUPPORTED','LIANKE_PREFLIGHT_FAILED','LIANKE_BUSY'];
        try {
          if (stage==='PREFLIGHT' && error?.code==='LIANKE_PREFLIGHT_FAILED' &&
             ['OFFLINE','BUSY','NOT_READY','UNCONFIRMED','HISTORY_UNCLEAR','DEVICE_MISMATCH',
              'WRONG_PRINTER','USB_MISSING','ACCESS','DRIVER_UNVERIFIED','JAM','COVER','PAPER','TIMEOUT','OFF_NETWORK','BAD_HTTP','THROTTLED','BAD_FORMAT','DECLINED','NO_STATUS',
              'INK','PAUSED','FLAGS_UNCLEAR','STATUS_UNCLEAR','MESSAGE_UNCLEAR','UNAVAILABLE']
              .includes(error.details?.reason)) {
            reason=error.details.reason;
            console.warn('W49_SAMPLE_STOP RECHECK_'+reason);
          }
          const code=stage==='PREFLIGHT' ? error?.code : null;
          if (code!=='LIANKE_PREFLIGHT_FAILED' || !error.details?.reason) console.warn('W49_SAMPLE_STOP '+(allowed.includes(code) ? code : stage));
        } catch { /* Diagnostics must never change the result or retry. */ }
      }
    }
    if (!claimed) {
      phase=null;
      if (stage==='PREFLIGHT') throw new DomainError('OFFSET_NOT_SENT','复查未通过，样张未发送。请先检查打印机。',409,{reason});
      fail();
    }
    try { fileset.create('result.json',{operationId,at:Date.now(),...receipt}); }
    catch { /* Missing result after intent is ambiguous. Never resubmit. */ }
    finally { phase=null; }
    return view();
  }
  async function command(input,verifySession,authorize) {
    requireThat(exact(input,['action','trialId','orderId','expectedRevision','attemptId','operationId','cloudConsent']) &&
      input.action==='CALIBRATE_ONCE' && input.trialId===id && input.cloudConsent==='TEST_OFFSET_ONCE' &&
      uuid(input.orderId) && uuid(input.attemptId) && uuid(input.operationId) && input.expectedRevision===1);
    verifySession();
    const initial=view();
    requireThat(initial.orderId===input.orderId && initial.attemptId===input.attemptId);
    if (initial.state!=='READY' || running) return running && initial.state==='READY'
      ? {...initial,state:'CHECKING'} : initial;
    let start;
    try {
      start=read();
      requireThat(start.info.state==='READY' && start.info.orderId===input.orderId &&
        start.info.attemptId===input.attemptId && !Object.hasOwn(start.state.operations,input.operationId));
      requireThat(input.operationId!==start.priorOperation && typeof authorize==='function');
    } catch { fail(); }
    authorize();
    phase='CHECKING';
    running=perform(input,verifySession,start);
    try { return await running; }
    finally { running=null; }
  }
  return Object.freeze({view,command,busy:()=>Boolean(running),close:async()=>{ if(running) await running; }});
}
