import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createServiceVault } from '../src/main/serviceVault.js';

test('service vault sends requests to the isolated helper', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-service-vault-'));
  const helperPath = path.join(dir, 'helper.js');
  fs.writeFileSync(helperPath, 'let input = "";\nprocess.stdin.setEncoding("utf8");\nprocess.stdin.on("data", chunk => input += chunk);\nprocess.stdin.on("end", () => {\n  if (process.env.WORKBENCH_SAFE_STORAGE_HELPER !== "1") process.exit(1);\n  const request = JSON.parse(input);\n  if (request.operation === "available") process.stdout.write(JSON.stringify({ ok: true, available: true }));\n  else if (request.operation === "encrypt") {\n    const legacyFormat = `sealed:${Buffer.from(request.value).toString("base64")}`;\n    process.stdout.write(JSON.stringify({ ok: true, value: Buffer.from(legacyFormat).toString("base64") }));\n  } else if (request.operation === "decrypt") {\n    const legacyFormat = Buffer.from(request.value, "base64").toString();\n    if (!legacyFormat.startsWith("sealed:")) process.exit(1);\n    process.stdout.write(JSON.stringify({ ok: true, value: Buffer.from(legacyFormat.slice(7), "base64").toString() }));\n  } else process.exitCode = 1;\n});\n');

  const previousExecutable = process.env.WORKBENCH_ELECTRON_EXECUTABLE;
  const previousAppPath = process.env.WORKBENCH_ELECTRON_APP_PATH;
  process.env.WORKBENCH_ELECTRON_EXECUTABLE = process.execPath;
  process.env.WORKBENCH_ELECTRON_APP_PATH = helperPath;
  try {
    const vault = createServiceVault();
    const legacyCiphertext = Buffer.from(`sealed:${Buffer.from('test-only-value').toString('base64')}`);
    assert.equal(vault.isEncryptionAvailable(), true);
    assert.equal(vault.decryptString(legacyCiphertext), 'test-only-value');
    const newCiphertext = vault.encryptString('new-test-only-value');
    assert.equal(vault.decryptString(newCiphertext), 'new-test-only-value');
  } finally {
    if (previousExecutable === undefined) delete process.env.WORKBENCH_ELECTRON_EXECUTABLE;
    else process.env.WORKBENCH_ELECTRON_EXECUTABLE = previousExecutable;
    if (previousAppPath === undefined) delete process.env.WORKBENCH_ELECTRON_APP_PATH;
    else process.env.WORKBENCH_ELECTRON_APP_PATH = previousAppPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('service vault reports unavailable without the Electron helper', () => {
  const previousExecutable = process.env.WORKBENCH_ELECTRON_EXECUTABLE;
  delete process.env.WORKBENCH_ELECTRON_EXECUTABLE;
  try {
    assert.equal(createServiceVault().isEncryptionAvailable(), false);
  } finally {
    if (previousExecutable !== undefined) process.env.WORKBENCH_ELECTRON_EXECUTABLE = previousExecutable;
  }
});
