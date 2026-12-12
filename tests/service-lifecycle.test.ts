import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { acquireServiceOwnership, releaseServiceOwnership } from '../src/main/serviceOwnership';

test('service ownership is exclusive and can be reacquired after release', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-service-lock-'));
  try {
    const first = acquireServiceOwnership(dir);
    assert.ok(first);
    assert.equal(acquireServiceOwnership(dir), null);
    releaseServiceOwnership(first);
    const next = acquireServiceOwnership(dir);
    assert.ok(next);
    releaseServiceOwnership(next);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('service ownership is released by the operating system after a daemon crash', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-service-crash-lock-'));
  const dbPath = path.join(dir, 'service-lock.sqlite');
  const owner = acquireServiceOwnership(dir);
  assert.ok(owner);
  releaseServiceOwnership(owner);

  const script = [
    "import { DatabaseSync } from 'node:sqlite';",
    'const db = new DatabaseSync(process.argv[1]);',
    'db.exec("PRAGMA busy_timeout = 150");',
    'db.exec("BEGIN EXCLUSIVE");',
    'db.prepare("UPDATE owner SET pid=? WHERE id=1").run(process.pid);',
    "process.stdout.write('locked\\n');",
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dbPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await once(child.stdout, 'data');
    assert.equal(acquireServiceOwnership(dir), null);
    child.kill('SIGKILL');
    await once(child, 'exit');
    const recovered = acquireServiceOwnership(dir);
    assert.ok(recovered);
    releaseServiceOwnership(recovered);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
