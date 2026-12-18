// W49F is a single-use calibration release. This test never contacts a printer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createApplication } from '../../src/server.mjs';
import { sandbox, ok, rejects, persisted, checkFlow } from '../../deployment/first-device/electronic/check-flow.mjs';
import { action, actionsPath, printRequest, saleRequest } from '../../deployment/first-device/cloud-print/check-flow.mjs';

test('W49F release matches every pinned runtime resource', () => {
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const root = new URL('../../', import.meta.url);
  const sums = readFileSync(new URL('SHA256SUMS', root));
  assert.equal(sha(sums), '173030cd0215811510e7b7abcaa64fc1d645a46e1e48a38146b4961eab7146ef');
  const files = new Set();
  for (const line of sums.toString().trim().split('\n')) {
    const [hash, file] = line.split('  ');
    assert.equal(sha(readFileSync(new URL(file, root))), hash, file);
    files.add(file);
  }
  assert.equal(files.size, 62);
});

test('W49F electronic sales, customer price, history and restart work without a printer', async () => {
  const result = await checkFlow(createApplication);
  assert.equal(result.replayAfterRestart, true);
  assert.equal(result.frozenPng, true);
});

test('W49F blocks ordinary print and reprint while allowing electronic sales exactly once', async t => {
  let calls = 0;
  const forbidden = async () => { ++calls; throw Error('Unexpected printer request'); };
  const client = { preflight: forbidden, submit: forbidden, query: forbidden };
  const f = await sandbox(options => createApplication({ ...options,
    cloudPrint: { profile: 'W49_TRIAL', client, offset: client, checkOnly: forbidden } }));
  t.after(() => f.close());
  const boot = await f.bind();
  assert.equal(boot.appCloudPrint.port, 'USB1');
  assert.equal(boot.appCloudPrint.copies, 1);
  const save = await saleRequest(f);
  const bill = ok(await f.request(actionsPath, save));
  assert.equal(bill.totals.receivableCents, 840);
  const snapshot = persisted(f.directory);
  for (const kind of ['PRINT','REPRINT']) {
    const input = action(bill, kind, kind === 'REPRINT' ? { id: randomUUID() } : undefined);
    rejects(await printRequest(f, input), 409, 'OFFSET_LOCKED');
  }
  const paper = await saleRequest(f, 'PAPER', false);
  rejects(await f.request(actionsPath, paper), 409, 'OFFSET_LOCKED');
  const missing = { action: 'CALIBRATE_ONCE', trialId: 'W49C-USB1-IP110-OFFSET-02',
    orderId: bill.id, attemptId: randomUUID(), expectedRevision: 1,
    operationId: randomUUID(), cloudConsent: 'TEST_OFFSET_ONCE' };
  rejects(await printRequest(f, missing), 409);
  await f.start();
  assert.equal(ok(await f.request(actionsPath, save)).id, bill.id);
  const final = persisted(f.directory);
  for (const key of ['orders','salesEvents','printAttempts','prices','priceEvents'])
    assert.deepEqual(final[key], snapshot[key], key);
  assert.equal(final.orders.length, 1);
  assert.equal(final.salesEvents.length, 1);
  assert.equal(final.printAttempts.length, 0);
  assert.equal(calls, 0);
});
