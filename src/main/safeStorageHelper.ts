import { app, safeStorage } from 'electron';
import { workbenchDataDir } from './paths';

type Request = { operation: 'available' } | { operation: 'encrypt'; value: string } | { operation: 'decrypt'; value: string };

function readInput(): Promise<string> {
  return new Promise((resolve, reject) => {
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      input += chunk;
      if (Buffer.byteLength(input) > 64 * 1024) reject(new Error('request too large'));
    });
    process.stdin.on('end', () => resolve(input));
    process.stdin.on('error', reject);
  });
}

async function main() {
  try {
    app.setName('Agent Workbench');
    app.setPath('userData', workbenchDataDir());
    await app.whenReady();
    app.dock?.hide();
    const input = JSON.parse(await readInput()) as Request;
    if (input.operation === 'available') {
      process.stdout.write(JSON.stringify({ ok: true, available: safeStorage.isEncryptionAvailable() }));
      return;
    }
    if (typeof input.value !== 'string') throw new Error('invalid value');
    if (!safeStorage.isEncryptionAvailable()) throw new Error('safe storage unavailable');
    if (input.operation === 'encrypt') {
      process.stdout.write(JSON.stringify({ ok: true, value: safeStorage.encryptString(input.value).toString('base64') }));
      return;
    }
    if (input.operation === 'decrypt') {
      process.stdout.write(JSON.stringify({ ok: true, value: safeStorage.decryptString(Buffer.from(input.value, 'base64')) }));
      return;
    }
    throw new Error('unknown operation');
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, error: 'safe storage operation failed' }));
    process.exitCode = 1;
  } finally {
    app.quit();
  }
}

void main();
