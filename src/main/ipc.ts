// Electron renderer bridge. Domain operations run in the independent service;
// only window visibility and the user's window-save flow stay in this process.
import { ipcMain, BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PermissionResponseOrigin } from './taskService';

const REMOTE_CHANNELS = [
  'app.info', 'app.uiState', 'notices.list', 'notices.import', 'notices.ack',
  'tasks.progress', 'board.list', 'board.facts', 'board.link', 'board.profiles',
  'board.preview', 'board.configure', 'board.enable', 'board.disable',
  'project.memory.get', 'project.memory.set', 'project.memory.entries.list',
  'project.memory.entries.search', 'project.memory.entries.get', 'project.memory.entries.history',
  'project.memory.entries.create', 'project.memory.entries.update', 'project.memory.entries.status',
  'project.memory.entries.replace', 'project.memory.handoff.create', 'memory.nightly.status',
  'task.background', 'task.memory.used', 'projects.list', 'projects.create',
  'project.facts.get', 'project.facts.set', 'sessions.list', 'sessions.subtasks', 'session.get',
  'sessions.resolveProvider', 'sessions.bindProvider', 'agents.setDefault', 'models.save',
  'models.delete', 'models.import', 'credentials.save', 'credentials.importCcSwitch',
  'credentials.delete', 'sessions.create', 'task.send', 'task.cancel', 'events.list',
  'permissions.respond', 'permissions.pending', 'permissions.pendingCount', 'settings.get', 'settings.set', 'files.tree', 'files.read',
  'files.write', 'files.diff', 'merge.check', 'merge.apply', 'worktree.cleanup', 'diag.leakScan',
];

type InvokeDesktop = (
  channel: string,
  payload: unknown,
  origin?: PermissionResponseOrigin,
) => Promise<{ ok: boolean; data?: unknown; error?: string }>;

export function registerIpc(
  getWindow: () => BrowserWindow | null,
  dataDir: string,
  hideWindow: () => boolean | Promise<boolean>,
  invokeDesktop: InvokeDesktop,
) {
  const ipcLog = (msg: string) => {
    try { fs.appendFileSync(path.join(dataDir, 'main.log'), `${new Date().toISOString()} [ipc] ${msg}\n`); }
    catch { /* ignore */ }
  };

  const h = (channel: string, handler: (payload: any, event: IpcMainInvokeEvent) => Promise<unknown> | unknown) => {
    ipcMain.handle(channel, async (event, payload) => {
      const t0 = Date.now();
      const slow = setTimeout(() => ipcLog(`慢处理: ${channel} 已 ${Date.now() - t0}ms`), 2000);
      try {
        const win = getWindow();
        if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame)
          throw new Error('工作台请求不是来自主窗口');
        return { ok: true, data: await handler(payload ?? {}, event) };
      } catch (error: any) {
        return { ok: false, error: String(error?.message ?? error) };
      } finally {
        clearTimeout(slow);
        ipcLog(`${channel} 完成 ${Date.now() - t0}ms`);
      }
    });
  };

  h('app.hide', async () => {
    if (!await hideWindow()) throw new Error('未能收起窗口，请处理提示后重试');
    return {};
  });
  h('app.windowState', () => ({ visible: getWindow()?.isVisible() ?? false }));

  for (const channel of REMOTE_CHANNELS) {
    h(channel, async (payload, event) => {
      let origin: PermissionResponseOrigin | undefined;
      if (channel === 'permissions.respond') {
        const win = getWindow();
        if (!win) throw new Error('工作台主窗口不存在');
        origin = {
          transport: 'electron-ipc',
          entryPoint: 'permissions.respond',
          requestId: crypto.randomUUID(),
          window: {
            id: event.sender.id,
            processId: event.sender.getOSProcessId(),
            frameUrl: event.senderFrame!.url,
            focused: win.isFocused(),
            visible: win.isVisible(),
          },
          interaction: {
            type: payload.interaction?.type === 'click' ? 'click' : 'unknown',
            trusted: payload.interaction?.trusted === true,
          },
        };
        ipcLog(`[permission-response] ${JSON.stringify({
          requestId: origin.requestId,
          senderId: event.sender.id,
          rendererProcessId: event.sender.getOSProcessId(),
          taskId: typeof payload.taskId === 'string' ? payload.taskId.slice(0, 200) : null,
          permissionId: typeof payload.permissionId === 'string' ? payload.permissionId.slice(0, 200) : null,
          decision: payload.decision === 'allow' || payload.decision === 'deny' ? payload.decision : 'invalid',
        })}`);
      }
      const result = await invokeDesktop(channel, payload, origin);
      if (!result.ok) throw new Error(result.error ?? '调用失败');
      return result.data;
    });
  }
}
