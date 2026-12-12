import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { workbenchDataDir } from './paths';

export interface ServiceControlInfo { port: number; token: string; pid: number; serviceMode?: boolean; protocolVersion?: number; }

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = workbenchDataDir();
const controlFile = path.join(dataDir, 'control.json');
const uiControlFile = path.join(dataDir, 'ui-control.json');

function readControl(file: string): ServiceControlInfo {
  const info = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535
    || typeof info.token !== 'string' || !info.token || !Number.isSafeInteger(info.pid) || info.pid < 1)
    throw new Error('Workbench 服务控制信息无效');
  return info;
}

export function getUiControlInfo(): ServiceControlInfo { return readControl(uiControlFile); }

function request(info: ServiceControlInfo, endpoint: '/v1/rpc' | '/v1/ui', method: string,
  params: unknown, timeout = 25_000): Promise<any> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ method, params });
    const req = http.request({
      host: '127.0.0.1', port: info.port, path: endpoint, method: 'POST', agent: false,
      headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      timeout,
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
        if (Buffer.byteLength(data) > 20 * 1024 * 1024) req.destroy(new Error('Workbench 服务响应过大'));
      });
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) throw new Error(`Workbench 服务 HTTP ${res.statusCode}`);
          resolve(JSON.parse(data));
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Workbench 服务请求超时')));
    req.end(body);
  });
}

export async function serviceRpc(method: string, params: unknown = {}, timeout = 25_000): Promise<any> {
  try { return await request(readControl(controlFile), '/v1/rpc', method, params, timeout); }
  catch (error: any) { return { ok: false, error: String(error?.message ?? error) }; }
}

export async function uiRpc(method: string, params: unknown = {}, timeout = 25_000): Promise<any> {
  try { return await request(getUiControlInfo(), '/v1/ui', method, params, timeout); }
  catch (error: any) { return { ok: false, error: String(error?.message ?? error) }; }
}

function pidIsAlive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

function electronExecutable(): string {
  const configured = process.env.WORKBENCH_APP_EXECUTABLE;
  const root = path.resolve(here, '../..');
  const candidates = process.platform === 'darwin'
    ? [path.resolve(here, '../../../../MacOS/Electron'), path.join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')]
    : process.platform === 'win32'
      ? [path.resolve(here, '../../../../electron.exe'), path.join(root, 'node_modules/electron/dist/electron.exe')]
      : [path.resolve(here, '../../../../electron'), path.join(root, 'node_modules/electron/dist/electron')];
  const executable = configured || (process.versions.electron ? process.execPath : candidates.find((candidate) => fs.existsSync(candidate)));
  if (!executable || !path.isAbsolute(executable) || !fs.existsSync(executable))
    throw new Error('找不到 Agent Workbench Electron 运行时，请重新安装或设置 WORKBENCH_APP_EXECUTABLE');
  return executable;
}

async function waitForService(deadline: number) {
  while (Date.now() < deadline) {
    const result = await serviceRpc('app.info', {}, 700);
    if (result.ok && result.serviceMode === true) return result;
    if (result.ok) throw new Error('检测到旧版 Workbench 桌面服务仍在运行，请先正常退出客户端，再重新派发任务');
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Workbench 后台服务启动超时，请检查 ${path.join(dataDir, 'main.log')}`);
}

export async function ensureService(): Promise<any> {
  const existing = await serviceRpc('app.info', {}, 700);
  if (existing.ok && existing.serviceMode === true) return existing;
  if (existing.ok) throw new Error('检测到旧版 Workbench 桌面服务仍在运行，请先正常退出客户端，再重新派发任务');
  try {
    const previous = readControl(controlFile);
    if (previous.serviceMode !== true && pidIsAlive(previous.pid))
      throw new Error(`Workbench 服务进程 ${previous.pid} 仍运行，但控制通道不可达。为保护任务数据，未启动第二个服务`);
  } catch (error: any) {
    if (error?.message?.includes('仍运行，但控制通道不可达')) throw error;
  }
  const deadline = Date.now() + 30_000;
  const executable = electronExecutable();
  const root = path.resolve(here, '../..');
  const daemonEntry = path.join(here, 'daemon.js');
  if (!fs.existsSync(daemonEntry)) throw new Error('Workbench 后台服务文件不完整，请重新安装');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    WORKBENCH_ELECTRON_EXECUTABLE: executable,
    ...(fs.existsSync(path.join(root, 'node_modules/electron')) ? { WORKBENCH_ELECTRON_APP_PATH: root } : {}),
  };
  const child = spawn(executable, [daemonEntry], { env, cwd: os.homedir(), detached: true, stdio: 'ignore', windowsHide: true });
  let launchError: Error | undefined;
  child.once('error', (error) => { launchError = error; });
  child.unref();
  const result = await waitForService(deadline);
  if (launchError) throw launchError;
  return result;
}

export async function waitForServiceExit(timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await serviceRpc('app.info', {}, 300);
    let alive = false;
    try { alive = pidIsAlive(readControl(controlFile).pid); } catch { /* service removed its descriptor */ }
    if (!result.ok || !alive) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}
