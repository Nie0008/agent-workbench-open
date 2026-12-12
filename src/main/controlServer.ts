// 回环控制服务：外部 stdio MCP 入口进程经此 HTTP(127.0.0.1) 访问同一 TaskService。
// 仅绑定本机回环地址，Bearer 随机令牌写入数据目录（0600）。
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { TaskService, PermissionResponseOrigin } from './taskService';
import { invokeDesktopChannel } from './desktopBridge';
import { ServiceLifecycle } from './serviceLifecycle';
import { proxyToDesktop } from './desktopControl';
import { workbenchDataDir } from './paths';

export interface ControlServerInfo { port: number; token: string; }
interface UiControlInfo extends ControlServerInfo { pid: number; }

interface UiEvent { cursor: number; event: import('../shared/types').WorkbenchEvent; }

export class ControlServer {
  private server: http.Server;
  private token = crypto.randomUUID().replace(/-/g, '');
  private uiToken = crypto.randomUUID().replace(/-/g, '');
  private port = 0;
  private uiEvents: UiEvent[] = [];
  private uiEventCursor = 0;
  private uiEventWaiters = new Set<() => void>();
  private previousBroadcast: TaskService['broadcast'];
  private lifecycle: ServiceLifecycle;
  private stopService: (() => void) | null = null;
  private controlFile = '';
  private uiControlFile = '';
  private wrappedBroadcast: TaskService['broadcast'];
  captureFn: (() => Promise<string>) | null = null;   // 返回 PNG base64
  evalFn: ((expr: string) => Promise<string>) | null = null;  // 仅调试
  desktopFn: ((action?: 'show' | 'hide') => Promise<unknown>) | null = null;
  openTaskFn: ((taskId: string) => void) | null = null;   // 通知点击同款入口：打开工作台并定位任务

  constructor(private taskService: TaskService, private dataDir = workbenchDataDir()) {
    this.lifecycle = new ServiceLifecycle(taskService);
    this.uiEvents = taskService.store.latestEvents(2000).map((event) => ({ cursor: event.id!, event }));
    this.uiEventCursor = taskService.store.latestEventId();
    this.server = http.createServer((req, res) => this.route(req, res));
    this.previousBroadcast = taskService.broadcast;
    this.wrappedBroadcast = (event) => {
      try { this.previousBroadcast(event); } finally { this.onTaskEvent(event); }
    };
    taskService.broadcast = this.wrappedBroadcast;
  }

  private onTaskEvent(event: import('../shared/types').WorkbenchEvent) {
    const cursor = Number.isSafeInteger(event.id) ? event.id! : this.taskService.store.latestEventId();
    if (cursor <= this.uiEventCursor) return;
    this.uiEventCursor = cursor;
    this.uiEvents.push({ cursor, event });
    if (this.uiEvents.length > 2000) this.uiEvents.shift();
    for (const wake of this.uiEventWaiters) wake();
  }

  setStopHandler(handler: () => void) { this.stopService = handler; }
  setStartupRestoring(value: boolean) { this.lifecycle.setStartupRestoring(value); }

  async start(controlFile: string, uiControlFile = path.join(path.dirname(controlFile), 'ui-control.json')): Promise<ControlServerInfo> {
    this.controlFile = controlFile;
    this.uiControlFile = uiControlFile;
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address() as { port: number };
        this.port = addr.port;
        resolve();
      });
    });
    fs.mkdirSync(path.dirname(controlFile), { recursive: true });
    fs.writeFileSync(controlFile, JSON.stringify({ port: this.port, token: this.token, pid: process.pid, serviceMode: true, protocolVersion: 1 }), { mode: 0o600 });
    fs.chmodSync(controlFile, 0o600);
    fs.writeFileSync(uiControlFile, JSON.stringify({ port: this.port, token: this.uiToken, pid: process.pid } satisfies UiControlInfo), { mode: 0o600 });
    fs.chmodSync(uiControlFile, 0o600);
    return { port: this.port, token: this.token };
  }

  stop() {
    this.removeDescriptor(this.controlFile, this.token);
    this.removeDescriptor(this.uiControlFile, this.uiToken);
    if (this.taskService.broadcast === this.wrappedBroadcast) this.taskService.broadcast = this.previousBroadcast;
    for (const wake of this.uiEventWaiters) wake();
    try {
      (this.server as any).closeAllConnections?.();   // 立即断开 keep-alive 连接，不拖住退出
      this.server.close();
    } catch { /* ignore */ }
  }

  private removeDescriptor(filename: string, token: string) {
    if (!filename) return;
    try {
      const current = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (current.pid === process.pid && current.token === token) fs.unlinkSync(filename);
    } catch { /* file is already gone or replaced by another service */ }
  }

  private route(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    const uiRequest = req.url === '/v1/ui';
    if ((!uiRequest && req.url !== '/v1/rpc' && req.url !== '/')
      || req.headers.authorization !== `Bearer ${uiRequest ? this.uiToken : this.token}`) {
      res.writeHead(401).end('unauthorized'); return;
    }
    let body = '';
    const maxBodyBytes = uiRequest ? 36 * 1024 * 1024 : 5 * 1024 * 1024;
    req.on('data', (d) => { body += d; if (Buffer.byteLength(body) > maxBodyBytes) req.destroy(); });
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    req.on('end', async () => {
      let out: any;
      try {
        const { method, params, caller } = JSON.parse(body);
        if (uiRequest) {
          out = await this.handleUi(method, params ?? {}, abort.signal);
          if (res.destroyed) return;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(out));
          return;
        }
        const origin: PermissionResponseOrigin = { transport: 'control-http', requestId: crypto.randomUUID(),
          entryPoint: typeof method === 'string' && /^[a-zA-Z0-9_.]{1,80}$/.test(method) ? method : 'unknown',
          remoteAddress: req.socket.remoteAddress, caller: {} };
        // 只保存调用者的白名单元数据；令牌、环境、工具输入不进入来源记录。
        for (const key of ['name', 'version', 'sessionId', 'parentTaskId', 'tool', 'rpcId']) {
          const value = caller?.[key];
          if (typeof value === 'string' && value.length <= 200 && !/[\r\n\0]/.test(value)) origin.caller![key] = value;
        }
        for (const key of ['pid', 'parentPid']) {
          if (Number.isSafeInteger(caller?.[key]) && caller[key] > 0) origin.caller![key] = caller[key];
        }
        if (method === 'service.stop') {
          out = this.lifecycle.beginStop();
          if (out.ok) setTimeout(() => this.stopService?.(), 100).unref();
        } else if (this.lifecycle.isDispatchMethod(method, params ?? {})) {
          out = await this.lifecycle.dispatch(method, params ?? {}, () =>
            this.handle(method, params ?? {}, abort.signal, origin));
        } else {
          out = await this.handle(method, params ?? {}, abort.signal, origin);
        }
      } catch (e: any) {
        out = { ok: false, error: String(e?.message ?? e) };
      }
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  }

  private async handleUi(method: string, p: any, signal: AbortSignal): Promise<any> {
    if (method === 'desktop.events') {
      if (!Number.isSafeInteger(p.cursor) || p.cursor < 0)
        return { ok: true, events: [], cursor: this.taskService.store.latestEventId(), overflow: false };
      const requested = p.cursor;
      const timeoutMs = Math.max(0, Math.min(25_000, Number.isFinite(p.timeoutMs) ? Math.floor(p.timeoutMs) : 0));
      let events = this.uiEvents.filter((item) => item.cursor > requested);
      if (!events.length && timeoutMs && !signal.aborted) {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            this.uiEventWaiters.delete(wake);
            resolve();
          };
          const wake = () => finish();
          const timer = setTimeout(finish, timeoutMs);
          this.uiEventWaiters.add(wake);
          signal.addEventListener('abort', finish, { once: true });
          events = this.uiEvents.filter((item) => item.cursor > requested);
          if (events.length) finish();
        });
        events = this.uiEvents.filter((item) => item.cursor > requested);
      }
      const selected = events.slice(0, 500);
      const oldestCursor = this.uiEvents[0]?.cursor;
      return { ok: true, events: selected.map((item) => item.event), cursor: selected.at(-1)?.cursor ?? requested,
        overflow: oldestCursor !== undefined && requested < oldestCursor - 1 };
    }
    if (method !== 'desktop.invoke') return { ok: false, error: `未知桌面通道: ${method}` };
    const channel = typeof p.channel === 'string' ? p.channel : '';
    const payload = p.payload && typeof p.payload === 'object' ? p.payload : {};
    const permissionOrigin = channel === 'permissions.respond' ? this.permissionOrigin(p.origin) : undefined;
    if (channel === 'permissions.respond' && !permissionOrigin) return { ok: false, error: '授权响应缺少可信工作台窗口来源' };
    try {
      const invoke = () => invokeDesktopChannel(this.taskService, channel, payload, { permissionOrigin }) as Promise<any>;
      const data = ['sessions.create', 'task.send'].includes(channel)
        ? await this.lifecycle.dispatch(channel, payload, invoke)
        : await invoke();
      return { ok: true, data };
    } catch (error: any) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  private permissionOrigin(value: any): PermissionResponseOrigin | undefined {
    if (!value || value.transport !== 'electron-ipc' || typeof value.requestId !== 'string'
      || !value.window || !Number.isSafeInteger(value.window.id) || !Number.isSafeInteger(value.window.processId)
      || typeof value.window.frameUrl !== 'string' || typeof value.window.focused !== 'boolean'
      || typeof value.window.visible !== 'boolean' || !value.interaction || typeof value.interaction.trusted !== 'boolean') return undefined;
    return {
      transport: 'electron-ipc', requestId: value.requestId.slice(0, 200), entryPoint: 'permissions.respond',
      window: { id: value.window.id, processId: value.window.processId, frameUrl: value.window.frameUrl.slice(0, 2048),
        focused: value.window.focused, visible: value.window.visible },
      interaction: { type: value.interaction.type === 'click' ? 'click' : 'unknown', trusted: value.interaction.trusted },
    };
  }

  private async handle(method: string, p: any, signal?: AbortSignal, origin?: PermissionResponseOrigin): Promise<any> {
    const ts = this.taskService;
    switch (method) {
      case 'app.window': {
        if (p.action !== undefined && p.action !== 'show' && p.action !== 'hide') return { ok: false, error: '未知窗口操作' };
        return proxyToDesktop('app.window', p, path.join(this.dataDir, 'desktop-control.json'));
      }
      case 'app.openTask': {
        if (typeof p.taskId !== 'string' || !p.taskId) return { ok: false, error: '缺少 taskId' };
        return proxyToDesktop('app.openTask', p, path.join(this.dataDir, 'desktop-control.json'));
      }
      case 'app.capture': {
        return proxyToDesktop('app.capture', p, path.join(this.dataDir, 'desktop-control.json'));
      }
      case 'app.eval': {
        // 仅调试（WORKBENCH_DEBUG=1）开放：在 renderer 中执行诊断表达式
        if (!process.env.WORKBENCH_DEBUG) return { ok: false, error: '未开启调试' };
        return proxyToDesktop('app.eval', p, path.join(this.dataDir, 'desktop-control.json'));
      }
      case 'app.info':
        return { ok: true, serviceMode: true, version: ts.store.getKV('appVersion'), provider: ts.credentials.listProviderInfos() };
      case 'memory.nightly.status':
        return { ok:true, status:null };
      case 'agents.options': {
        return { ok: true, ...await ts.dispatchOptions(p.refreshModels === true) };
      }
      case 'config.scan': return { ok: true, ...ts.scanConfiguration() };
      case 'config.import': return { ok: true, ...ts.importConfiguration(p.confirmed, p.fingerprint, p.sourceIds) };
      case 'models.importMagpie': return { ok: true, ...await ts.importModelProfiles({ magpieOnly: true }) };
      case 'projects.list':
        return { ok: true, projects: ts.listProjects() };
      case 'projects.create': {
        const proj = ts.createProject(p.rootPath, p.name);
        return { ok: true, project: proj };
      }
      case 'tasks.list':
        return { ok: true, tasks: p.projectId ? ts.listSessions(p.projectId) : ts.listProjects().flatMap((pr) => ts.listSessions(pr.id)) };
      case 'task.get': {
        const s = ts.getSession(p.taskId);
        return s ? { ok: true, task: s } : { ok: false, error: '任务不存在' };
      }
      case 'tasks.wait': return ts.waitTaskEvents(p.targets, p.timeoutMs, signal);
      case 'tasks.progress': return ts.progress(p.projectId);
      case 'project.memory.get': return {ok:true,memory:ts.projectMemory(p.projectId)};
      case 'project.memory.set': return {ok:true,memory:ts.updateMemory(p.projectId,p.facts,p.expectedVersion,p.source)};
      case 'project.memory.entries.list': return {ok:true,entries:ts.listMemoryEntries(p.projectId,p.filters ?? {status:p.status,kind:p.kind})};
      case 'project.memory.entries.search': return {ok:true,matches:ts.searchMemory(p.projectId,String(p.query ?? ''),p.options ?? {statuses:p.statuses,kind:p.kind,limit:p.limit})};
      case 'project.memory.entries.get': return {ok:true,entry:ts.getMemoryEntry(p.projectId,p.id)};
      case 'project.memory.entries.history': return {ok:true,history:ts.getMemoryHistory(p.projectId,p.id)};
      case 'project.memory.entries.create': return {ok:true,...ts.createMemoryEntry(p)};
      case 'project.memory.entries.update': return {ok:true,entry:ts.updateMemoryEntry(p.projectId,p.id,p.patch ?? {},p.expectedVersion)};
      case 'project.memory.entries.status': return {ok:true,entry:ts.setMemoryStatus(p.projectId,p.id,p.status,p.expectedVersion)};
      case 'project.memory.entries.replace': return {ok:true,...ts.replaceMemoryEntry(p.projectId,p.id,p.expectedVersion,p.entry ?? {})};
      case 'project.memory.handoff.create': return {ok:true,...ts.createHandoffDraft(p.taskId)};
      case 'task.background': return {ok:true,background:JSON.parse(ts.store.getKV(`background:${p.taskId}`)??'null')};
      case 'task.memory.used': return {ok:true,injection:ts.taskMemoryUsed(p.taskId)};
      case 'task.events':
        return ts.getTaskEvents(p.taskId, p.sinceSeq ?? 0);
      case 'task.send': {
        const r = await ts.send(p.taskId, String(p.message ?? ''), p.clientMsgId);
        return r;
      }
      case 'task.create': {
        // 范围来源：优先完整 scope 对象（严格校验）；兼容旧的顶层字段简写。
        // 未传任何范围时按最严格范围创建（外部派发默认不做任何自动放行）。
        const scopeInput = p.scope !== undefined ? p.scope : {
          ...(p.fileWrite !== undefined ? { fileWrite: p.fileWrite === true } : {}),
          ...(p.bash !== undefined ? { bash: p.bash } : {}),
          ...(p.network !== undefined ? { network: p.network === true } : {}),
          ...(p.readRoots !== undefined ? { readRoots: p.readRoots } : {}),
          ...(p.isolatedChecks !== undefined ? { isolatedChecks: p.isolatedChecks } : {}),
        };
        const s = await ts.createDispatchedSession({
          projectId: p.projectId, title: p.title ?? '外部任务', prompt: p.prompt, scope: scopeInput,
          scopeSource: 'control',
          background:p.background, clientRequestId:p.clientRequestId,
          agentId: p.agentId ?? 'claude-code', model: p.model, providerId: p.providerId, reasoningLevel:p.reasoningLevel, mockScript: p.mockScript,
        });
        return { ok: true, task: s };
      }
      case 'task.cancel': {
        const r = ts.cancel(p.taskId, { cascade: true });
        return r;
      }
      case 'task.result':
        return ts.readTaskResult(p.taskId);
      case 'task.merge':
        return ts.mergeSubtask(p.taskId);
      case 'subtasks.list':
        return { ok: true, tasks: ts.listSubtasks(p.taskId) };
      // ACP/stdio Agent 的受限子任务桥：每次操作都核对父子关系。
      case 'agent.delegate':
        if (typeof p.parentTaskId !== 'string' || !p.parentTaskId) return { ok: false, error: '缺少主任务 ID' };
        if (!String(p.title ?? '').trim() || !String(p.instructions ?? '').trim()) return { ok: false, error: '子任务标题和要求不能为空' };
        if (String(p.title).length > 200 || String(p.instructions).length > 20000) return { ok: false, error: '子任务内容过长' };
        return ts.delegate(p.parentTaskId, {
          title: String(p.title ?? ''), instructions: String(p.instructions ?? ''),
          context_files: Array.isArray(p.context_files) ? p.context_files : [],
          acceptance: typeof p.acceptance === 'string' ? p.acceptance : undefined,
        });
      case 'agent.subtasks.list': {
        const parent = ts.getSession(p.parentTaskId);
        return parent?.kind === 'main' ? { ok: true, tasks: ts.listSubtasks(parent.id) } : { ok: false, error: '主任务不存在' };
      }
      case 'agent.subtask.result':
      case 'agent.subtask.events':
      case 'agent.subtask.append':
      case 'agent.subtask.cancel': {
        const child = ts.getSession(p.taskId);
        if (!child || child.parentSessionId !== p.parentTaskId) return { ok: false, error: '只能操作本主任务的子任务' };
        if (method === 'agent.subtask.result') return ts.readTaskResult(child.id);
        if (method === 'agent.subtask.events') return ts.getTaskEvents(child.id, p.sinceSeq ?? 0);
        if (method === 'agent.subtask.append') return ts.send(child.id, String(p.message ?? ''), p.clientMsgId);
        return ts.cancelSubtask(child.id);
      }
      case 'permissions.list': return ts.listPendingPermissions(p.taskId);
      case 'permissions.respondTask':
        if (p.decision !== 'allow' && p.decision !== 'deny') return {ok:false,error:'decision 仅支持 allow/deny'};
        return ts.respondPermission(p.permissionId, p.decision, typeof p.taskId === 'string' ? p.taskId : undefined, 'control', origin);
      case 'permissions.respond':
        if (p.decision !== 'allow' && p.decision !== 'deny') return {ok:false,error:'decision 仅支持 allow/deny'};
        return ts.respondPermission(p.permissionId, p.decision, typeof p.taskId === 'string' ? p.taskId : undefined, 'control', origin);
      case 'settings.get':
        return { ok: true, settings: ts.getSettings() };
      case 'settings.set':
        return { ok: true, settings: ts.setSettings(p) };
      default:
        return { ok: false, error: `未知方法: ${method}` };
    }
  }
}
