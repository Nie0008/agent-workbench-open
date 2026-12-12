import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SafeStorage } from 'electron';
import { workbenchDataDir } from './paths';

type VaultRequest = { operation: 'available' } | { operation: 'encrypt'; value: string } | { operation: 'decrypt'; value: string };
type VaultResponse = { ok: true; available: boolean } | { ok: true; value: string } | { ok: false; error: string };

function safeStorageEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = process.platform === 'win32'
    ? ['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'TEMP', 'TMP', 'LANG']
    : ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'XDG_CONFIG_HOME'];
  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of allowed) if (env[key]) childEnv[key] = env[key];
  childEnv.WORKBENCH_DATA_DIR = workbenchDataDir(env);
  childEnv.WORKBENCH_SAFE_STORAGE_HELPER = '1';
  return childEnv;
}

function requestSafeStorage(operation: VaultRequest['operation'], value?: string): VaultResponse {
  const executable = process.env.WORKBENCH_ELECTRON_EXECUTABLE;
  const appPath = process.env.WORKBENCH_ELECTRON_APP_PATH;
  if (!executable || !path.isAbsolute(executable) || !fs.existsSync(executable)
    || (appPath !== undefined && (!path.isAbsolute(appPath) || !fs.existsSync(appPath)))) {
    return { ok: false, error: 'Workbench 安全存储辅助程序不可用' };
  }

  const input: VaultRequest = operation === 'available' ? { operation }
    : { operation, value: String(value ?? '') };
  const result = spawnSync(executable, appPath ? [appPath] : [], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 15_000, windowsHide: true,
    env: safeStorageEnv(process.env),
  });
  if (result.error || result.status !== 0 || !result.stdout) {
    return { ok: false, error: 'Workbench 安全存储辅助程序调用失败' };
  }
  try {
    const response = JSON.parse(result.stdout.trim()) as VaultResponse;
    if (!response || typeof response !== 'object' || typeof response.ok !== 'boolean') throw new Error('invalid response');
    return response;
  } catch {
    return { ok: false, error: 'Workbench 安全存储辅助程序返回无效结果' };
  }
}

/**
 * Adapts the standalone Node scheduler to the same Electron safeStorage used
 * by the desktop app. The helper starts only for a single crypto operation.
 */
export function createServiceVault(): Pick<SafeStorage, 'isEncryptionAvailable' | 'encryptString' | 'decryptString'> {
  return {
    isEncryptionAvailable(): boolean {
      const response = requestSafeStorage('available');
      return response.ok && 'available' in response && response.available;
    },
    encryptString(value: string): Buffer {
      const response = requestSafeStorage('encrypt', value);
      if (!response.ok) throw new Error('error' in response ? response.error : '安全存储辅助程序调用失败');
      if (!('value' in response)) throw new Error('安全存储未返回密文');
      return Buffer.from(response.value, 'base64');
    },
    decryptString(value: Buffer): string {
      const response = requestSafeStorage('decrypt', value.toString('base64'));
      if (!response.ok) throw new Error('error' in response ? response.error : '安全存储辅助程序调用失败');
      if (!('value' in response)) throw new Error('安全存储未返回明文');
      return response.value;
    },
  };
}
