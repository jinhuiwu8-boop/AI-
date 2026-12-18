// W49 runtime only. Supplied exclusively by the unit's read-only credential mount.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLiankeUsb1TrialClient, createLiankeOffsetTrialClient, createReadinessOnly } from './lianke-v3.mjs';

export function pilotPrinter(credentialsDirectory) {
  try {
    const filename = join(credentialsDirectory,'cloud-print.json');
    const info = lstatSync(filename);
    if (!info.isFile() || info.nlink !== 1 || info.size < 32 || info.size > 8192 ||
        (info.mode & 0o037) !== 0) throw Error();
    const raw = readFileSync(filename,'utf8');
    const config = JSON.parse(raw);
    if (Object.keys(config).join(',') !== 'apiKey,deviceId,deviceKey' ||
        raw !== JSON.stringify(config)+'\n' || Object.values(config).some(s =>
          typeof s !== 'string' || s.includes('***') || s.includes('...'))) throw Error();
    return { profile:'W49_TRIAL', client:createLiankeUsb1TrialClient(config), offset:createLiankeOffsetTrialClient(config), checkOnly:createReadinessOnly(config) };
  } catch { throw Error('Cloud print credential unavailable'); }
}
