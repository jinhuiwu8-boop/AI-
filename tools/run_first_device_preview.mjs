import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApplication } from '../src/server.mjs';

const defaultDirectory = fileURLToPath(new URL('../data/first-device-test-w33', import.meta.url));

export async function startFirstDevicePreview({ configFile, dataDirectory = defaultDirectory, port = 3226 }) {
  const info = lstatSync(configFile);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 2048) throw new Error('首台授权配置文件无效');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      Object.keys(config).sort().join(',') !== 'handoffKey,ownerSubject,serviceOrigin') throw new Error('首台授权配置字段无效');
  const app = createApplication({ dataDirectory, appAccess: { ...config, profile: 'FIRST_DEVICE_TEST' } });
  try { return { app, address: await app.start({ port }) }; }
  catch (error) { await app.close(); throw error; }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [flag, path, extra] = process.argv.slice(2);
  if (flag !== '--config' || !path || extra !== undefined) {
    console.error('用法：node tools/run_first_device_preview.mjs --config <私有联调配置>');
    process.exitCode = 1;
  } else {
    try {
      const { app, address } = await startFirstDevicePreview({ configFile: resolve(path) });
      console.log(`首台手机授权联调 · 独立合成库：${address}`);
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await app.close(); process.exit(0); });
    } catch {
      console.error('未启动首台授权联调，请检查私有配置、端口和成对保存的联调库。');
      process.exitCode = 1;
    }
  }
}
