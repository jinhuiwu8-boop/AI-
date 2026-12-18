import { pilotPrinter } from '../../../src/printing/pilot-client.mjs';
import { lstatSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isAbsolute, join } from 'node:path';
import { startFirstDevicePreview } from '../../../tools/run_first_device_preview.mjs';

const origin = 'https://w33-test.jingfeiyunjiuzhang.cn';
const { CREDENTIALS_DIRECTORY: credentialsDirectory } = process.env;

try {
  if (!credentialsDirectory || !isAbsolute(credentialsDirectory)) {
    throw new Error('Missing systemd credentials directory');
  }
  const configFile = join(credentialsDirectory, 'app-access.json');
  const info = lstatSync(configFile);
  if (!info.isFile() || info.size > 2048 || JSON.parse(readFileSync(configFile, 'utf8')).serviceOrigin !== origin) {
    throw new Error('Unexpected pilot configuration');
  }
  const recognitionConfig = join(credentialsDirectory, 'app-recognition.json');
  const ri = lstatSync(recognitionConfig);
  if (!ri.isFile() || ri.isSymbolicLink() || ri.size > 8192) throw new Error('Unexpected recognition credential');
  const rc = JSON.parse(readFileSync(recognitionConfig,'utf8'));
  const legacyRecognition = rc && typeof rc === 'object' && !Array.isArray(rc) &&
    rc.executable === '/usr/local/libexec/yjz-recognition-ssh' &&
    Array.isArray(rc.args) && rc.args.length === 0 && rc.timeoutMs === 500000;
  const cloudRecognition = rc && typeof rc === 'object' && !Array.isArray(rc) && rc.provider === 'CLOUD_RULES' &&
    Object.keys(rc).every(key => ['provider','bailian','productAliases','maxTextChars','maxAudioBytes','maxAudioSeconds'].includes(key));
  if (!legacyRecognition && !cloudRecognition) throw new Error('Unexpected recognition provider');
  // A public upgrade must not initialise a fresh, unbound pilot by mistake.
  const dataDirectory = '/var/lib/yjz-first-device-w33';
  for (const filename of ['billing.sqlite','first-device.sqlite']) {
    if (!lstatSync(join(dataDirectory,filename)).isFile()) throw new Error('Missing paired pilot database');
  }
  const prior = new DatabaseSync(join(dataDirectory,'first-device.sqlite'), { readOnly: true });
  try {
    if (Number(prior.prepare('SELECT count(*) AS n FROM app_device WHERE id=1 AND revoked_at IS NULL').get().n) !== 1)
      throw new Error('Missing existing authorized phone');
  } finally { prior.close(); }
  const { app, address } = await startFirstDevicePreview({
    configFile,
    cloudPrint: pilotPrinter(credentialsDirectory),
    recognitionConfigFile: recognitionConfig,
    dataDirectory,
    port: 3226,
  });
  console.log(`W33 test service listening on ${address}`);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      try {
        await app.close();
        process.exit(0);
      } catch {
        console.error('W33 test service shutdown failed');
        process.exit(1);
      }
    });
  }
} catch {
  console.error('W33 test service startup failed');
  process.exitCode = 1;
}
