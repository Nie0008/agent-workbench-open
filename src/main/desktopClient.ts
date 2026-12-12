// Electron desktop client. The task service owns storage, providers and agents.
import { app, BrowserWindow, Notification } from 'electron';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DesktopControlServer } from './desktopControl';
import { DesktopShell } from './desktopShell';
import { registerIpc } from './ipc';
import { workbenchDataDir } from './paths';
import { ensureService, getUiControlInfo, uiRpc } from './serviceClient';
import type { WorkbenchEvent } from '../shared/types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = workbenchDataDir();
fs.mkdirSync(dataDir, { recursive: true });
app.setPath('userData', dataDir);

let desktop: DesktopShell | null = null;
let desktopControl: DesktopControlServer | null = null;
let boardTimer: ReturnType<typeof setInterval> | null = null;
let quitting = false;
const eventCursorFile = path.join(dataDir, 'desktop-event-cursor.json');
let eventCursor = readEventCursor();
const shownNotifications = new Set<string>();
const mainLog = path.join(dataDir, 'main.log');

function log(message: string) {
  try { fs.appendFileSync(mainLog, `${new Date().toISOString()} ${message}\n`); } catch { /* ignore */ }
  console.log(message);
}

function readEventCursor() {
  try {
    const value = JSON.parse(fs.readFileSync(eventCursorFile, 'utf8'));
    return Number.isSafeInteger(value?.cursor) && value.cursor >= 0 ? value.cursor : 0;
  } catch { return 0; }
}

function saveEventCursor(cursor: number) {
  const temporary = `${eventCursorFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ cursor }), { mode: 0o600 });
  try { fs.chmodSync(temporary, 0o600); } catch { /* per-user data directory on Windows */ }
  fs.renameSync(temporary, eventCursorFile);
}

function createWindow() {
  log('[win] 创建中…');
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 720,
    minHeight: 560,
    show: false,
    backgroundColor: '#16171b',
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
  win.webContents.on('did-start-loading', () => log('[win] did-start-loading'));
  win.webContents.on('dom-ready', () => log('[win] dom-ready'));
  win.webContents.on('did-finish-load', () => log('[win] did-finish-load'));
  win.webContents.on('did-fail-load', (_event: any, code: any, description: any) => log(`[win] FAIL ${code} ${description}`));
  win.webContents.on('preload-error', (_event: any, file: any, error: any) => log(`[preload-error] ${file}: ${error}`));
  win.webContents.on('render-process-gone', (_event: any, details: any) => log(`[renderer-gone] ${JSON.stringify(details)}`));
  win.once('ready-to-show', () => log('[win] ready-to-show'));
  return win;
}

function sendEvent(event: WorkbenchEvent) {
  const win = desktop?.getWindow();
  if (win && !win.webContents.isDestroyed()) {
    try { win.webContents.send('wb:event', event); } catch { /* event remains persisted by the service */ }
  }
}

async function desktopInvoke(channel: string, payload: unknown = {}, origin?: unknown, timeout = 30_000) {
  const response: any = await uiRpc('desktop.invoke', { channel, payload, ...(origin ? { origin } : {}) }, timeout);
  if (response?.ok !== true) throw new Error(response?.error ?? '后台服务调用失败');
  return response;
}

function showPermissionNotification(permission: any) {
  const permissionId = permission?.permissionId;
  if (typeof permissionId !== 'string' || shownNotifications.has(permissionId)) return;
  shownNotifications.add(permissionId);
  if (shownNotifications.size > 300) shownNotifications.delete(shownNotifications.values().next().value!);
  if (!Notification.isSupported()) return;

  const agentNames: Record<string, string> = {
    'claude-code': 'Claude Code', grok: 'Grok Build', dsh: 'DSH', zcode: 'ZCode', codex: 'Codex',
  };
  const toolName = String(permission.toolName ?? '操作');
  const reason = String(permission.reason ?? '');
  try {
    const notification = new Notification({
      title: 'Agent Workbench · 需要你的授权',
      body: `「${permission.title ?? '任务'}」（${agentNames[permission.agentId] ?? permission.agentId ?? 'Agent'}）请求 ${toolName}${reason ? `\n${reason}` : ''}`,
      silent: false,
    });
    notification.on('click', () => {
      try { desktop?.openTask(String(permission.taskId ?? '')); } catch { /* ignore */ }
    });
    notification.show();
  } catch { /* notifications do not block task execution */ }
}

async function refreshPendingPermissions() {
  try {
    const response: any = await desktopInvoke('permissions.pending');
    const pending: any[] = Array.isArray(response.data) ? response.data : [];
    desktop?.setPendingCount(pending.length);
    for (const permission of pending) showPermissionNotification(permission);
  } catch (error) {
    log(`[notify] 待授权列表刷新失败: ${String(error)}`);
  }
}

async function runEventStream() {
  while (!quitting) {
    try {
      const response: any = await uiRpc('desktop.events', {
        cursor: eventCursor,
        timeoutMs: 20_000,
      }, 25_000);
      if (response?.ok !== true) throw new Error(response?.error ?? '事件连接失败');
      const events: WorkbenchEvent[] = Array.isArray(response.events) ? response.events : [];
      const nextCursor = Number(response.cursor);
      if (!Number.isSafeInteger(nextCursor) || nextCursor < eventCursor)
        throw new Error('事件游标无效');
      for (const event of events) {
        sendEvent(event);
      }
      if (response.overflow === true) void refreshPendingPermissions();
      else if (events.some((event) => event.type === 'permission_request' || event.type === 'permission_resolved'))
        void refreshPendingPermissions();
      if (nextCursor > eventCursor) {
        eventCursor = nextCursor;
        saveEventCursor(eventCursor);
      }
    } catch (error) {
      if (!quitting) {
        log(`[events] ${String(error)}`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }
}

const startHidden = process.env.WORKBENCH_START_HIDDEN === '1';
const gotLock = app.requestSingleInstanceLock({ startHidden });
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, _argv, _cwd, additionalData) => {
    if (additionalData && typeof additionalData === 'object' && 'startHidden' in additionalData
      && additionalData.startHidden === true) return;
    void desktop?.show().catch((error) => log(`[win] ${String(error)}`));
  });

  app.whenReady().then(async () => {
    try {
      log('[main] 启动桌面客户端');
      if (process.cwd() === '/' || process.cwd() === '') process.chdir(dataDir);
      if (process.env.WORKBENCH_INSPECT_PORT)
        app.commandLine.appendSwitch('inspect', process.env.WORKBENCH_INSPECT_PORT);
      if (process.env.WORKBENCH_NO_GPU === '1') {
        app.disableHardwareAcceleration();
        app.commandLine.appendSwitch('disable-gpu');
        app.commandLine.appendSwitch('disable-gpu-compositing');
      }

      await ensureService();
      await getUiControlInfo();

      desktop = new DesktopShell(createWindow, log, async (win) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const state = await Promise.race([
            win.webContents.executeJavaScript('window.__workbenchWindowSnapshot()', true),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('仍有保存或发送操作未完成')), 5000); }),
          ]);
          if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('窗口状态尚未就绪');
          const encoded = JSON.stringify(state);
          if (Buffer.byteLength(encoded) > 16 * 1024 * 1024) throw new Error('未保存内容过大，请先保存文件');
          await desktopInvoke('app.uiState.save', { state: encoded });
        } finally {
          if (timer) clearTimeout(timer);
        }
      });

      desktopControl = new DesktopControlServer(path.join(dataDir, 'desktop-control.json'), {
        window: async (action) => {
          if (action === 'show') await desktop?.show();
          if (action === 'hide' && !await desktop?.hide()) throw new Error('未能收起窗口，请处理提示后重试');
          return desktop?.snapshot();
        },
        openTask: (taskId) => desktop?.openTask(taskId),
        capture: async () => {
          const win = desktop?.getWindow();
          if (!win) throw new Error('窗口未就绪');
          return (await win.webContents.capturePage()).toPNG().toString('base64');
        },
        evaluate: async (expression) => {
          const win = desktop?.getWindow();
          if (!win) throw new Error('窗口未就绪');
          const result = await win.webContents.executeJavaScript(expression, true);
          return typeof result === 'string' ? result : JSON.stringify(result);
        },
      });
      await desktopControl.start();
      registerIpc(() => desktop?.getWindow() ?? null, dataDir,
        () => desktop?.hide() ?? false,
        async (channel, payload, origin) => {
          try {
            const response: any = await desktopInvoke(channel, payload, origin);
            return { ok: true, data: response.data };
          } catch (error: any) {
            return { ok: false, error: String(error?.message ?? error) };
          }
        });

      await desktop.start(process.env.WORKBENCH_START_HIDDEN === '1');
      void refreshPendingPermissions();
      void runEventStream();
      boardTimer = setInterval(() => {
        void desktopInvoke('board.updateEnabled', {}, undefined, 10 * 60_000)
          .catch((error) => log(`[board] 自动摘要更新失败: ${String(error)}`));
      }, 120_000);
      boardTimer.unref();
      app.on('activate', () => { void desktop?.show().catch((error) => log(`[win] ${String(error)}`)); });
      log('[main] 桌面客户端启动完成');
    } catch (error: any) {
      log(`[main] 启动失败: ${String(error?.stack ?? error).slice(0, 800)}`);
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    if (!desktop?.snapshot().trayReady) app.quit();
  });
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    if (boardTimer) clearInterval(boardTimer);
    desktop?.prepareToQuit();
    void desktopControl?.stop().finally(() => app.quit());
    if (!desktopControl) app.quit();
  });
  app.on('will-quit', () => desktop?.dispose());
}
