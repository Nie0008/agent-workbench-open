// GUI regressions own one fresh service data directory under the system temp directory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function stopIsolatedService(dataDir, cliEntry) {
  const location = fs.realpathSync(dataDir);
  assert.equal(path.dirname(location), fs.realpathSync(os.tmpdir()));
  assert.match(path.basename(location), /^awb-(desktop|memory)-/);
  const control = path.join(location, 'control.json');
  if (!fs.existsSync(control)) return;
  const {pid} = JSON.parse(fs.readFileSync(control,'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  const alive = () => { try { process.kill(pid,0); return true; } catch { return false; } };
  if (!alive()) return;
  const result = spawnSync(process.execPath,[cliEntry,'stop'],{
    env:{...process.env,WORKBENCH_DATA_DIR:location,ELECTRON_RUN_AS_NODE:'1'}, encoding:'utf8', timeout:12000,
  });
  assert.equal(result.status,0,result.stderr || result.stdout);
  const deadline = Date.now()+10000;
  while (alive() && Date.now()<deadline) await delay(100);
  assert.equal(alive(),false,'isolated service must exit before deleting its data');
}
