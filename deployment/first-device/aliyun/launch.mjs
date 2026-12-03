import { lstatSync, readFileSync } from 'node:fs';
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
  const { app, address } = await startFirstDevicePreview({
    configFile,
    dataDirectory: '/var/lib/yjz-first-device-w33',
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
