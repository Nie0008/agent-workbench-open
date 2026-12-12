import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store';
import { CredentialManager } from './credentials';
import { createServiceVault } from './serviceVault';
import { TaskService } from './taskService';
import { ControlServer } from './controlServer';
import { createWorkbenchMcpServer } from './mcp/agentTools';
import { workbenchDataDir } from './paths';
import { acquireServiceOwnership, releaseServiceOwnership } from './serviceOwnership';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = workbenchDataDir();
const mainLog = path.join(dataDir, 'main.log');

function log(message: string) {
  try { fs.appendFileSync(mainLog, `${new Date().toISOString()} ${message}\n`); } catch { /* the data directory may not be writable */ }
}

function packageVersion(): string {
  try { return String(JSON.parse(fs.readFileSync(path.resolve(here, '../../package.json'), 'utf8')).version ?? 'unknown'); }
  catch { return 'unknown'; }
}

async function runDaemon() {
  fs.mkdirSync(dataDir, { recursive: true });
  const ownership = acquireServiceOwnership(dataDir);
  if (!ownership) return;

  const store = new Store(path.join(dataDir, 'workbench.db'));
  let service: TaskService | null = null;
  let control: ControlServer | null = null;
  let closing: Promise<void> | null = null;

  const shutdown = () => {
    if (closing) return closing;
    closing = (async () => {
      log('[service] 正在停止');
      if (control) {
        control.stop();
      }
      await service?.shutdown();
      store.close();
      releaseServiceOwnership(ownership);
      log('[service] 已停止');
      setImmediate(() => process.exit(process.exitCode ?? 0));
    })();
    return closing;
  };

  process.once('SIGINT', () => { void shutdown(); });
  process.once('SIGTERM', () => { void shutdown(); });

  try {
    store.enableTaskNotices();
    const credentials = new CredentialManager(undefined, { store, vault: createServiceVault() });
    service = new TaskService(store, credentials);
    service.mcpServerFactory = (parentSessionId: string) => createWorkbenchMcpServer(service!, parentSessionId);
    service.permissionNotifier = (info) => log(`[notify] 待授权 task=${info.taskId} tool=${info.toolName}`);

    const version = packageVersion();
    store.setKV('appVersion', version);
    if (!store.getKV('defaultProviderId') && process.env.WORKBENCH_SKIP_CC !== '1') {
      const providers = credentials.listProviderInfos();
      const current = providers.find((provider) => provider.isCurrent)
        ?? providers.find((provider) => provider.model.startsWith('glm-'))
        ?? providers[0];
      if (current) store.setKV('defaultProviderId', current.providerId);
    }

    control = new ControlServer(service, dataDir);
    control.setStopHandler(() => { void shutdown(); });
    control.setStartupRestoring(true);
    const resumed = service.restoreOnStartup();
    control.setStartupRestoring(false);
    const info = await control.start(path.join(dataDir, 'control.json'), path.join(dataDir, 'ui-control.json'));
    log(`[service] ready pid=${process.pid} port=${info.port} resumed=${resumed.length}`);
  } catch (error: any) {
    log(`[service] 启动失败: ${String(error?.stack ?? error).slice(0, 800)}`);
    await shutdown();
    process.exitCode = 1;
  }
}

void runDaemon();
