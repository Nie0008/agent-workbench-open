// Select the crypto-only Electron helper or the optional desktop client before
// either runtime installs listeners, acquires a lock or opens a window.
import { app } from 'electron';

const startup = process.env.WORKBENCH_SAFE_STORAGE_HELPER === '1'
  ? import('./safeStorageHelper')
  : import('./desktopClient');

void startup.catch((error) => {
  try { process.stderr.write(`Agent Workbench 启动失败: ${String(error?.stack ?? error)}\n`); } catch { /* ignore */ }
  app.quit();
});
