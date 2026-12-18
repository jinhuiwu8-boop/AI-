// TEST-ONLY protocol peer. This is deliberately NOT a model or target device.
import { appendFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const [controlPath, journalPath] = process.argv.slice(2);
const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const control = JSON.parse(readFileSync(controlPath, 'utf8'));
const event = phase => appendFileSync(journalPath, JSON.stringify({ phase, operationId: request.operationId,
  inputType: request.inputType, inputSha256: request.inputSha256, protocol: request.protocol,
  catalogHasPrice: JSON.stringify(request.catalog).includes('price'), pid: process.pid }) + '\n');
event('START');
if (control.delayMs) await new Promise(accept => setTimeout(accept, control.delayMs));
if (control.stderr) process.stderr.write(control.stderr);
if (control.mode === 'EXIT') process.exit(23);
if (control.mode === 'PUBLIC_ERROR') {
  process.stdout.write(JSON.stringify({ protocol: request.protocol,
    error: { code: control.code, ...(control.errorExtra ?? {}) }, ...(control.errorEnvelopeExtra ?? {}) }));
  process.exit(2);
}
if (control.mode === 'INVALID_JSON') { process.stdout.write('{incomplete'); process.exit(0); }
if (control.mode === 'OUTPUT_LIMIT') { process.stdout.write('x'.repeat(2 * 1024 * 1024 + 1)); process.exit(0); }
const payload = request.inputType === 'TEXT' ? Buffer.from(request.text, 'utf8') : Buffer.from(request.audioBase64, 'base64');
if (createHash('sha256').update(payload).digest('hex') !== request.inputSha256) throw new Error('Synthetic peer detected a digest mismatch');
const response = { protocol: request.protocol, operationId: request.operationId, inputType: request.inputType,
  inputSha256: request.inputSha256, transcript: request.inputType === 'TEXT' ? request.text : 'A07 合成转写：甲简称 A07 条装商品 2条',
  candidate: control.candidate ?? { customerText: '甲简称', items: [{ productText: 'A07 条装商品', unit: '条', quantity: 2 }], issues: [] },
  model: { device: 'JETSON', text: 'A07_SYNTHETIC_PROTOCOL_PEER_NOT_A_MODEL', ...(request.inputType === 'VOICE' ? { asr: 'A07_SYNTHETIC_ASR_NOT_A_MODEL' } : {}) },
  ...(control.extra ?? {}) };
if (control.mode === 'WRONG_DIGEST') response.inputSha256 = '0'.repeat(64);
if (control.mode === 'WRONG_OPERATION') response.operationId = 'a07-other-operation';
if (control.mode === 'WRONG_TYPE') response.inputType = request.inputType === 'TEXT' ? 'VOICE' : 'TEXT';
if (control.mode === 'TOP_PRICE') response.priceCents = 0;
if (control.mode === 'ITEM_PRICE') response.candidate.items[0].priceCents = 0;
if (control.mode === 'MODEL_COMMAND') response.candidate.confirmed = true;
if (control.mode === 'INVALID_QUANTITY') response.candidate.items[0].quantity = 0;
event('FINISH');
process.stdout.write(JSON.stringify(response));
