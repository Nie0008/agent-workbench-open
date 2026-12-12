import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { AgentAdapter, AgentSessionHandle, AgentSessionOpts } from './types';
import { resolveNodeExecutable, resolveRuntimeExecutable, signalOwnedProcess } from './types';
import { codexTaskTools, runCodexTool } from './codex-tools';
import { findExecutable } from '../configDiscovery';

const MAX_LINE_CHARS = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const STOP_GRACE_MS = 2500;
const CHATGPT_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const CODEX_APP = '/Applications/Codex.app/Contents/Resources/codex';

export interface CodexAdapterDeps {
  executable?: string;
  workbenchMcpEntry?: string;
  nodePath?: string;
  spawn?: typeof spawn;
  signalProcess?: (pid: number, signal: NodeJS.Signals) => void;
}

type RpcId = number | string;
interface PendingRequest {
  method: string;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}
interface PendingApproval {
  id: RpcId;
  method: string;
  toolUseId: string;
  settled: boolean;
}

export function resolveCodexExecutable(options: { env?: NodeJS.ProcessEnv; home?: string; platform?: NodeJS.Platform } = {}): string | null {
  if ((options.env ?? process.env).WORKBENCH_CODEX_PATH?.trim())
    return resolveRuntimeExecutable('codex', 'WORKBENCH_CODEX_PATH', options);
  const extra = [CHATGPT_CODEX, CODEX_APP].filter((candidate) => {
    try { return fs.statSync(candidate).isFile(); } catch { return false; }
  });
  return resolveRuntimeExecutable('codex', 'WORKBENCH_CODEX_PATH', options)
    ?? findExecutable('codex', { env: options.env, platform: options.platform, extraPaths: extra });
}

function bounded(value: unknown, max: number): string {
  const s = String(value ?? '');
  return s.length > max ? `${s.slice(0, max)} [truncated]` : s;
}

function redact(value: unknown, env: Record<string, string>): string {
  let message = bounded(value, 1200);
  for (const [key, secret] of Object.entries(env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|AUTH/i.test(key) && secret && secret.length >= 4)
      message = message.split(secret).join('[redacted]');
  }
  return message.replace(/\b(?:sk-|sk-ant-|xai-|glm-)[A-Za-z0-9_-]{8,}\b/g, '[redacted]');
}

function itemIdOf(params: any): string {
  return String(params?.itemId ?? params?.callId ?? params?.approvalId ?? params?.item?.id ?? '');
}

function commandOf(params: any, item: any): string {
  const command = params?.command ?? item?.command ?? item?.aggregatedCommand;
  if (Array.isArray(command)) return command.map((part) => String(part)).join(' ');
  return typeof command === 'string' ? command : '';
}

function fileChangesOf(params: any, item: any): any[] {
  const changes = params?.fileChanges ?? item?.changes ?? item?.fileChanges;
  if (Array.isArray(changes)) return changes;
  if (changes && typeof changes === 'object') {
    return Object.entries(changes).map(([filePath, detail]) => ({
      path: filePath,
      ...(detail && typeof detail === 'object' ? detail : { kind: detail }),
    }));
  }
  return [];
}

function changeKind(change: any): string {
  const kind = change?.kind ?? change?.type ?? change?.change;
  if (typeof kind === 'string') return kind;
  return String(kind?.type ?? 'update');
}

function extractText(delta: unknown): string {
  if (typeof delta === 'string') return delta;
  if (!delta || typeof delta !== 'object') return '';
  const value = delta as Record<string, unknown>;
  if (typeof value.text === 'string') return value.text;
  if (typeof value.delta === 'string') return value.delta;
  const inner = value.delta;
  if (inner && typeof inner === 'object' && typeof (inner as any).text === 'string') return (inner as any).text;
  return '';
}

function usageFrom(raw: any): Record<string, number> | null {
  const source = raw?.last && typeof raw.last === 'object' ? raw.last
    : raw?.total && typeof raw.total === 'object' ? raw.total
    : raw && typeof raw === 'object' ? raw : {};
  const usage: Record<string, number> = {};
  if (typeof source.inputTokens === 'number') usage.input_tokens = source.inputTokens;
  if (typeof source.outputTokens === 'number') usage.output_tokens = source.outputTokens;
  if (typeof source.cachedInputTokens === 'number') usage.cache_read_tokens = source.cachedInputTokens;
  if (typeof source.cacheWriteInputTokens === 'number') usage.cache_creation_tokens = source.cacheWriteInputTokens;
  return Object.keys(usage).length ? usage : null;
}

function resolveWorkbenchMcpEntry(): string {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, 'mcp/entry.js'),
    path.resolve(moduleDir, '../mcp/entry.js'),
    resourcesPath ? path.join(resourcesPath, 'app', 'dist/main/mcp/entry.js') : undefined,
    resourcesPath ? path.join(resourcesPath, 'app.asar', 'dist/main/mcp/entry.js') : undefined,
  ].filter((v): v is string => !!v);
  for (const candidate of candidates) {
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* try next */ }
  }
  throw new Error('找不到 Workbench MCP stdio 入口 dist/main/mcp/entry.js');
}

export class CodexSession implements AgentSessionHandle {
  private proc: ChildProcess | null = null;
  private rl: ReturnType<typeof createInterface> | null = null;
  private nativeId: string | null;
  private turnId: string | null = null;
  private disposed = false;
  private ended = true;
  private stopping = false;
  private processPromise: Promise<void> | null = null;
  private sessionPromise: Promise<void> | null = null;
  private runPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<RpcId, PendingRequest>();
  private approvals = new Map<RpcId, PendingApproval>();
  private items = new Map<string, any>();
  private toolCalls = new Set<string>();
  private assistantText = '';
  private assistantEmitted = false;
  private turnFinished = true;
  private turnError: Error | null = null;
  private turnWaiter: (() => void) | null = null;
  private lastUsage: Record<string, number> | null = null;
  private fatalProtocolError: string | null = null;
  private mcpConfig: Record<string, unknown> | null = null;
  private readonly deps: Required<CodexAdapterDeps>;

  constructor(private readonly opts: AgentSessionOpts, deps: CodexAdapterDeps = {}) {
    this.nativeId = opts.resumeNativeSessionId ?? null;
    this.deps = {
      executable: deps.executable ?? resolveCodexExecutable() ?? '',
      workbenchMcpEntry: deps.workbenchMcpEntry ?? '',
      nodePath: deps.nodePath ?? '',
      spawn: deps.spawn ?? spawn,
      signalProcess: deps.signalProcess ?? signalOwnedProcess,
    };
  }

  nativeSessionId() { return this.nativeId; }

  async send(text: string): Promise<void> {
    if (this.disposed) throw new Error('Codex runtime 已关闭；需由任务服务创建新的恢复会话');
    if (!this.ended) throw new Error('Codex 会话仍在运行');
    if (this.runPromise) await this.runPromise;
    if (this.disposed) throw new Error('Codex runtime 已关闭；需由任务服务创建新的恢复会话');
    this.ended = false;
    this.stopping = false;
    this.assistantText = '';
    this.assistantEmitted = false;
    this.turnError = null;
    this.turnFinished = false;
    this.lastUsage = null;
    this.fatalProtocolError = null;
    this.toolCalls.clear();
    this.items.clear();
    this.runPromise = this.runTurn(text);
    await Promise.resolve();
  }

  private threadConfig(): Record<string, unknown> {
    const config: Record<string, unknown> = {};
    if (!this.opts.allowDelegation) return config;
    if (!this.opts.taskId) throw new Error('Workbench 委派会话缺少 taskId');
    if (!this.mcpConfig) {
      const entry = this.deps.workbenchMcpEntry || resolveWorkbenchMcpEntry();
      const node = this.deps.nodePath || resolveNodeExecutable();
      const env: Record<string, string> = {
        WORKBENCH_DATA_DIR: this.opts.env.WORKBENCH_DATA_DIR
          ?? process.env.WORKBENCH_DATA_DIR ?? (process.platform === 'win32'
            ? path.join(process.env.APPDATA ?? os.homedir(), 'Agent Workbench')
            : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', 'Agent Workbench')
            : path.join(os.homedir(), '.local', 'share', 'agent-workbench')),
      };
      if (node === process.execPath && process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
      this.mcpConfig = {
        mcp_servers: {
          workbench: { command: node, args: [entry, '--parent-task-id', this.opts.taskId], env },
        },
      };
    }
    Object.assign(config, this.mcpConfig);
    return config;
  }

  private async ensureSession(): Promise<void> {
    if (this.sessionPromise) return this.sessionPromise;
    this.sessionPromise = (async () => {
      await this.ensureProcess();
      await this.request('initialize', {
        clientInfo: { name: 'agent-workbench', title: 'Agent Workbench', version: '0.4.0' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      this.notify('initialized', {});
      const provider = this.opts.codexModelProvider;
      if (provider !== 'openai') throw new Error('此 Codex 来源尚无可核验的原生供应商绑定');
      const {config: local} = await this.request('config/read', {cwd:this.opts.cwd});
      if (!local || local.openai_base_url || local.model_providers?.openai)
        throw new Error('Codex 的实际端点与原生模型绑定不符');
      const disabled = Object.fromEntries(Object.keys(local.mcp_servers ?? {}).map(name => [name, {enabled:false}]));
      const workbench = this.threadConfig().mcp_servers as Record<string, unknown> | undefined;
      if (workbench && Object.hasOwn(disabled, 'workbench'))
        throw new Error('当前 Codex 配置已占用 workbench MCP 名称，无法隔离任务工具');
      const features = Object.fromEntries(['shell_tool','unified_exec','plugins','apps','hooks','multi_agent_v2',
        'browser_use','computer_use','code_mode','image_generation','memories','skill_search','request_permissions_tool'].map(k => [k,false]));
      const common = {
        model: this.opts.model, modelProvider: provider, cwd: this.opts.cwd,
        approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'read-only',
        config: {features, mcp_servers:{...disabled, ...workbench}, web_search:this.opts.scope?.network ? 'live' : 'disabled',
          ...(this.opts.reasoningLevel ? {model_reasoning_effort:this.opts.reasoningLevel} : {})},
      };
      const resumed = !!this.nativeId;
      const reply = resumed
        ? await this.request('thread/resume', { threadId:this.nativeId, excludeTurns:true, ...common })
        : await this.request('thread/start', { ...common, allowProviderModelFallback:false, environments:[], dynamicTools:codexTaskTools });
      const thread = reply?.thread;
      if (this.opts.reasoningLevel && reply?.reasoningEffort !== this.opts.reasoningLevel)
        throw new Error('Codex 原生回执的思考强度与任务绑定不符，已停止');
      if (!thread?.id || (resumed && thread.id !== this.nativeId)
        || reply.model !== this.opts.model || reply.modelProvider !== provider
        || reply.sandbox?.type !== 'readOnly' || reply.sandbox.networkAccess !== false
        || reply.approvalsReviewer !== 'user' || reply.approvalPolicy !== 'on-request'
        || (!resumed && (!Array.isArray(thread.environments) || thread.environments.length)))
        throw new Error('Codex 实际线程、模型、供应商或沙箱与任务绑定不符，已停止');
      // Local config tables merge. Confirm that no inherited server can act as the controller.
      let cursor: string | null = null;
      do {
        const page = await this.request('mcpServerStatus/list', {threadId:thread.id, detail:'toolsAndAuthOnly', limit:100, cursor});
        if (!Array.isArray(page.data) || page.data.some((server:any) =>
          !(workbench && server.name === 'workbench' && !server.pluginId) && server.runtimeStatus !== 'disabled'))
          throw new Error('Codex 线程仍有任务范围外的 MCP 服务，已停止');
        cursor = page.nextCursor;
      } while (cursor);
      this.nativeId = thread.id;
      this.opts.onEvent({ kind:'system', nativeSessionId:thread.id, model:reply.model,
        codexBinding:{providerId:this.opts.providerId!, modelProvider:provider, resumed, effectiveReasoningLevel:reply.reasoningEffort ?? null} });
    })().catch((error) => {
      this.sessionPromise = null;
      throw error;
    });
    return this.sessionPromise;
  }

  private async ensureProcess(): Promise<void> {
    if (this.processPromise) return this.processPromise;
    this.processPromise = new Promise<void>((resolve, reject) => {
      let child: ChildProcess;
      try {
        if (!this.deps.executable) throw new Error('未找到 Codex CLI');
        child = this.deps.spawn(this.deps.executable, ['app-server'], {
          cwd: this.opts.cwd,
          env: this.opts.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
      } catch (e: any) { reject(e); return; }
      this.proc = child;
      let ready = false;
      const onReady = () => { if (!ready) { ready = true; resolve(); } };
      const onError = (error: Error) => {
        if (!ready) reject(error);
        else this.fail(error);
      };
      child.once('spawn', onReady);
      child.once('error', onError);
      child.stderr?.on('data', () => { /* stderr may contain credential-bearing diagnostics; never retain it */ });
      child.stdout?.on('error', onError);
      if (child.stdout) {
        this.rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
        this.rl.on('line', (line) => {
          if (line.length > MAX_LINE_CHARS) {
            this.fatalProtocolError = 'Codex 输出超过单行大小上限';
            this.signal('SIGTERM');
            return;
          }
          this.receive(line);
        });
      }
      child.once('close', (code, signal) => {
        if (!ready) reject(new Error('Codex app-server 子进程未启动'));
        const err = new Error(`Codex app-server 子进程退出 (${code ?? signal ?? 'unknown'})`);
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(err);
        }
        this.pending.clear();
        if (!this.ended && !this.stopping && !this.disposed) this.fail(this.fatalProtocolError ?? err);
        this.finishTurn(err);
        this.proc = null;
        this.rl?.close();
        this.rl = null;
        this.processPromise = null;
        this.sessionPromise = null;
      });
    });
    return this.processPromise;
  }

  private request(method: string, params: any, timeoutMs: number | null = REQUEST_TIMEOUT_MS): Promise<any> {
    const proc = this.proc;
    if (!proc?.stdin || proc.stdin.destroyed) return Promise.reject(new Error('Codex stdin 不可用'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex ${method} 请求超时`));
      }, timeoutMs);
      timer?.unref();
      this.pending.set(id, { method, resolve, reject, timer });
      proc.stdin!.write(`${JSON.stringify({ id, method, params })}\n`, (error) => {
        if (!error) return;
        const request = this.pending.get(id);
        if (!request) return;
        this.pending.delete(id);
        clearTimeout(request.timer);
        reject(error);
      });
    });
  }

  private notify(method: string, params: any) {
    const proc = this.proc;
    if (!proc?.stdin || proc.stdin.destroyed) return;
    proc.stdin.write(`${JSON.stringify({ method, params })}\n`);
  }

  private respond(id: RpcId, body: { result?: any; error?: any }) {
    const proc = this.proc;
    if (!proc?.stdin || proc.stdin.destroyed) return;
    proc.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
  }

  private receive(line: string) {
    if (!line.trim()) return;
    let message: any;
    try { message = JSON.parse(line); }
    catch {
      this.fatalProtocolError = 'Codex 返回无效 JSON-RPC 消息';
      this.signal('SIGTERM');
      return;
    }
    if (message?.method && message?.id !== undefined) {
      void this.handleServerRequest(message);
      return;
    }
    if (message?.method) {
      this.handleNotification(message.method, message.params ?? {});
      return;
    }
    if (message?.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(redact(message.error.message ?? message.error, this.opts.env)));
      else pending.resolve(message.result ?? {});
    }
  }

  private beginApproval(id: RpcId, method: string, toolUseId: string): PendingApproval {
    const pending: PendingApproval = { id, method, toolUseId, settled: false };
    this.approvals.set(id, pending);
    return pending;
  }

  private async handleServerRequest(message: any): Promise<void> {
    const id = message.id as RpcId;
    const method = String(message.method ?? '');
    const params = message.params ?? {};
    if (method === 'attestation/generate') {
      this.respond(id, { error: { code: -32601, message: 'Workbench 不生成 Codex attestation' } });
      return;
    }
    try {
      if (method === 'item/tool/call') {
        const active = () => params.threadId === this.nativeId && !this.ended && !this.disposed && !this.stopping;
        let success = false, output: string;
        try {
          output = await runCodexTool(this.opts, params, active, async command => {
            const sandboxPolicy = this.opts.scope?.fileWrite
              ? {type:'workspaceWrite', writableRoots:[this.opts.cwd], networkAccess:false, excludeTmpdirEnvVar:true, excludeSlashTmp:true}
              : {type:'readOnly', networkAccess:false};
            const result = await this.request('command/exec', {command: process.platform === 'win32'
              ? ['cmd.exe','/d','/c',command] : ['/bin/sh','-c',command], cwd:this.opts.cwd,
              sandboxPolicy, timeoutMs:60_000, outputBytesCap:64*1024}, 65_000);
            if (result.exitCode !== 0) throw new Error(`命令退出 ${result.exitCode}：${bounded(result.stderr,1000)}`);
            return String(result.stdout ?? '') + String(result.stderr ?? '');
          });
          success = true;
        } catch (e:any) { output = redact(e.message, this.opts.env); }
        this.opts.onEvent({kind:'tool_result', name:params.tool, toolUseId:params.callId, isError:!success,
          content:success ? '完成' : output});
        this.respond(id, {result:{success,contentItems:[{type:'inputText',text:output}]}});
        return;
      }
      if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
        const itemId = itemIdOf(params);
        const item = this.items.get(itemId);
        const toolUseId = (typeof params?.approvalId === 'string' && params.approvalId ? params.approvalId : '')
          || itemId || `codex-${String(id)}`;
        const cwd = params.cwd ?? item?.cwd ?? this.opts.cwd;
        const input = {command: commandOf(params, item), cwd,
          ...(Array.isArray(params.command) ? {argv:params.command} : {}),
          ...(params.additionalPermissions ? {additionalPermissions:params.additionalPermissions} : {}),
          ...(params.networkApprovalContext ? {networkApprovalContext:params.networkApprovalContext} : {})};
        const pending = this.beginApproval(id, method, toolUseId);
        this.announceTool(toolUseId, 'Bash', input);
        const allowed = await this.decide(toolUseId, 'Bash', input);
        this.settleApproval(pending, allowed);
        return;
      }
      if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
        const itemId = itemIdOf(params);
        const item = this.items.get(itemId);
        const changes = fileChangesOf(params, item);
        const changePaths = changes
          .flatMap((change: any) => [change?.path, change?.kind?.move_path].filter((p): p is string => typeof p === 'string' && !!p.trim()))
          .filter(Boolean);
        const grantRoot = typeof params.grantRoot === 'string' && params.grantRoot.trim() ? params.grantRoot.trim() : undefined;
        const targetPaths = changePaths.length ? changePaths : (grantRoot ? [grantRoot] : []);
        const toolUseId = itemId || `codex-${String(id)}`;
        const hasAdd = changes.some((change: any) => ['add', 'create'].includes(changeKind(change)));
        const name = hasAdd ? 'Write' : 'Edit';
        const input = targetPaths.length
          ? { path: targetPaths[0], ...(targetPaths.length > 1 ? { paths: targetPaths } : {}), changes }
          : { changes };
        const pending = this.beginApproval(id, method, toolUseId);
        this.announceTool(toolUseId, name, input);
        const allowed = await this.decide(toolUseId, grantRoot ? 'CodexPermission' : name,
          grantRoot ? {...input, grantRoot} : input);
        this.settleApproval(pending, allowed);
        return;
      }
      if (method === 'item/permissions/requestApproval') {
        const toolUseId = itemIdOf(params) || `codex-${String(id)}`;
        const requested = params.permissions ?? {};
        const input = {permissions:requested, scope:'turn', cwd:params.cwd};
        const pending = this.beginApproval(id, method, toolUseId);
        this.announceTool(toolUseId, 'CodexPermission', input);
        const allowed = await this.decide(toolUseId, 'CodexPermission', input) && !this.stopping && !this.disposed;
        this.settleApproval(pending, allowed, {
          permissions: allowed ? requested : { network: { enabled: false }, fileSystem: { read: [], write: [] } },
          scope: 'turn',
        });
        return;
      }
      this.respond(id, { error: { code: -32601, message: `Unsupported Codex host request: ${method}` } });
    } catch (e: any) {
      this.respond(id, { error: { code: -32000, message: redact(e?.message ?? 'request denied', this.opts.env) } });
    }
  }

  private settleApproval(pending: PendingApproval, allowed: boolean, result?: any) {
    if (pending.settled) return;
    pending.settled = true;
    this.approvals.delete(pending.id);
    if (result) {
      this.respond(pending.id, { result });
      return;
    }
    if (pending.method === 'applyPatchApproval' || pending.method === 'execCommandApproval') {
      this.respond(pending.id, {
        result: {decision:allowed ? 'approved' : (this.stopping ? 'abort' : { denied: { rejection: 'Denied by Workbench' } })},
      });
      return;
    }
    this.respond(pending.id, { result: {decision:allowed ? 'accept' : (this.stopping ? 'cancel' : 'decline')} });
    if (!allowed) this.opts.onEvent({ kind: 'tool_result', toolUseId: pending.toolUseId, isError: true, content: 'Denied by Workbench' });
  }

  private async decide(toolUseId: string, name: string, input: any): Promise<boolean> {
    if (this.stopping || this.disposed || !this.opts.canUseTool) return false;
    try {
      const outcome = await this.opts.canUseTool(name, input, { toolUseId });
      return outcome.behavior === 'allow';
    } catch { return false; }
  }

  private handleNotification(method: string, params: any) {
    switch (method) {
      case 'item/agentMessage/delta':
      case 'item/agentMessageDelta': {
        const text = extractText(params.delta ?? params);
        if (text) {
          this.assistantText = bounded(this.assistantText + text, 100_000);
          this.opts.onEvent({ kind: 'text_delta', text });
        }
        break;
      }
      case 'item/started': {
        const item = params.item ?? params;
        const id = String(item?.id ?? params.itemId ?? '');
        if (id) this.items.set(id, item);
        this.dispatchItem(item, 'started');
        break;
      }
      case 'item/completed': {
        const item = params.item ?? params;
        const id = String(item?.id ?? params.itemId ?? '');
        if (id) this.items.set(id, item);
        this.dispatchItem(item, 'completed');
        break;
      }
      case 'turn/completed': {
        const turn = params.turn ?? {};
        this.turnId = turn.id ?? this.turnId;
        const status = String(turn.status ?? 'completed');
        if (status === 'failed') this.turnError = new Error(bounded(turn.error?.message ?? 'Codex turn failed', 1000));
        else if (status === 'interrupted') this.turnError = this.stopping ? null : new Error('Codex turn interrupted');
        this.emitAssistant();
        this.finishTurn();
        break;
      }
      case 'turn/failed': {
        this.turnError = new Error(bounded(params.error?.message ?? params.message ?? 'Codex turn failed', 1000));
        this.finishTurn();
        break;
      }
      case 'error': {
        const message = bounded(params.error?.message ?? params.message ?? 'Codex error', 1000);
        if (params.willRetry === true) {
          this.opts.onEvent({ kind: 'activity' });
          break;
        }
        this.turnError = new Error(message);
        this.finishTurn();
        break;
      }
      case 'thread/tokenUsage/updated': {
        const usage = usageFrom(params.tokenUsage ?? params);
        if (usage) {
          this.lastUsage = usage;
          this.opts.onEvent({ kind: 'usage', usage, costUSD: null });
        }
        break;
      }
      default:
        break;
    }
  }

  private dispatchItem(item: any, phase: 'started' | 'completed') {
    if (!item || typeof item !== 'object') return;
    const id = String(item.id ?? '');
    const type = String(item.type ?? '');
    if (type === 'agentMessage' || type === 'agent_message') {
      const text = typeof item.text === 'string' ? item.text : '';
      if (phase === 'started' && text && !this.assistantText) {
        this.assistantText = bounded(text, 100_000);
        this.opts.onEvent({ kind: 'text_delta', text });
      }
      if (phase === 'completed' && text) this.assistantText = bounded(text, 100_000);
      return;
    }
    if (type === 'reasoning' || type === 'thought') {
      this.opts.onEvent({ kind: 'activity' });
      return;
    }
    if (type === 'commandExecution' || type === 'command_execution') {
      const input = { command: commandOf({}, item), cwd: item.cwd ?? this.opts.cwd };
      if (phase === 'started') this.announceTool(id, 'Bash', input);
      else this.opts.onEvent({
        kind: 'tool_result', toolUseId: id, name: 'Bash',
        isError: String(item.status ?? '') === 'failed',
        content: String(item.aggregatedOutput ?? item.output ?? ''),
      });
      return;
    }
    if (type === 'fileChange' || type === 'file_change') {
      const changes = fileChangesOf({}, item);
      const kind = changeKind(changes[0] ?? {});
      const name = kind === 'add' ? 'Write' : 'Edit';
      if (phase === 'started') this.announceTool(id, name, { path: changes[0]?.path, changes });
      else this.opts.onEvent({ kind: 'tool_result', toolUseId: id, name, isError: false, content: `${changes.length} file change(s)` });
      return;
    }
    if (type === 'mcpToolCall' || type === 'mcp_tool_call') {
      const name = String(item.tool ?? item.name ?? 'tool');
      if (phase === 'started') this.announceTool(id, name, item.input ?? item.arguments ?? {});
      else this.opts.onEvent({
        kind: 'tool_result', toolUseId: id, name,
        isError: String(item.status ?? '') === 'failed',
        content: String(item.result ?? item.output ?? ''),
      });
    }
  }

  private announceTool(id: string, name: string, input: any) {
    if (!id || this.toolCalls.has(id)) return;
    this.toolCalls.add(id);
    this.opts.onEvent({ kind: 'tool_use', toolUseId: id, name, input });
  }

  private emitAssistant() {
    if (this.assistantEmitted || !this.assistantText) return;
    this.opts.onEvent({ kind: 'assistant_message', text: this.assistantText });
    this.assistantEmitted = true;
  }

  private awaitTurn(): Promise<void> {
    if (this.turnFinished) return Promise.resolve();
    return new Promise((resolve) => {
      this.turnWaiter = () => resolve();
      if (this.turnFinished) { this.turnWaiter = null; resolve(); }
    });
  }

  private finishTurn(error?: Error) {
    if (error && !this.turnError && !this.stopping) this.turnError = error;
    this.turnFinished = true;
    const waiter = this.turnWaiter;
    this.turnWaiter = null;
    waiter?.();
  }

  private async runTurn(text: string): Promise<void> {
    try {
      await this.ensureSession();
      if (this.disposed || this.stopping) return this.finish('interrupted');
      this.turnFinished = false;
      const started = await this.request('turn/start', {
        threadId: this.nativeId, environments:[],
        ...(this.opts.reasoningLevel ? {effort:this.opts.reasoningLevel} : {}),
        input: [{ type: 'text', text, text_elements: [] }],
      }, null);
      this.turnId = started?.turn?.id ?? started?.turnId ?? this.turnId;
      const status = String(started?.turn?.status ?? '');
      if (status === 'completed' || status === 'failed' || status === 'interrupted') {
        if (status === 'failed') this.turnError = new Error('Codex turn failed');
        this.finishTurn();
      }
      await this.awaitTurn();
      if (this.stopping || this.disposed) return this.finish('interrupted');
      if (this.fatalProtocolError) throw new Error(this.fatalProtocolError);
      if (this.turnError) throw this.turnError;
      this.emitAssistant();
      this.opts.onEvent({ kind: 'result', isError: false, numTurns: 1, text: this.assistantText });
      this.finish('done');
    } catch (e: any) {
      if (this.stopping || this.disposed) this.finish('interrupted');
      else this.fail(e);
    } finally {
      this.runPromise = null;
    }
  }

  private fail(error: unknown) {
    if (this.ended) return;
    const message = redact((error as any)?.message ?? error, this.opts.env);
    this.opts.onEvent({ kind: 'error', message: `Codex 会话异常: ${message}` });
    this.finish('error', message);
  }

  private finish(reason: 'done' | 'interrupted' | 'error', error?: string) {
    if (this.ended) return;
    this.ended = true;
    this.opts.onEnd(reason, error);
  }

  private signal(signal: NodeJS.Signals) {
    const child = this.proc;
    if (!child?.pid) return;
    try { this.deps.signalProcess(child.pid, signal); } catch { /* already exited */ }
  }

  private cancelApprovals() {
    for (const approval of this.approvals.values()) {
      if (approval.settled) continue;
      approval.settled = true;
      if (approval.method === 'item/permissions/requestApproval') {
        this.respond(approval.id, {
          result: { permissions: { network: { enabled: false }, fileSystem: { read: [], write: [] } }, scope: 'turn' },
        });
      } else if (approval.method === 'applyPatchApproval' || approval.method === 'execCommandApproval')
        this.respond(approval.id, { result: {decision:'abort'} });
      else this.respond(approval.id, { result: {decision:'cancel'} });
    }
    this.approvals.clear();
  }

  async interrupt(): Promise<void> {
    if (this.ended) return;
    this.stopping = true;
    this.cancelApprovals();
    if (this.nativeId && this.turnId) {
      try { await this.request('turn/interrupt', { threadId: this.nativeId, turnId: this.turnId }); }
      catch { /* runtime may already be gone */ }
    }
    this.finishTurn();
    await this.waitForStop();
    if (!this.ended) this.finish('interrupted');
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (this.disposed) return Promise.reject(new Error('Codex runtime 已关闭'));
    this.disposed = true;
    this.stopping = true;
    this.closePromise = (async () => {
      this.cancelApprovals();
      if (this.nativeId && this.turnId && this.proc?.stdin && !this.proc.stdin.destroyed) {
        try { await this.request('turn/interrupt', { threadId: this.nativeId, turnId: this.turnId }, 1000); }
        catch { /* runtime may already be gone */ }
      }
      this.finishTurn();
      this.signal('SIGTERM');
      await this.waitForStop();
      if (this.proc) this.signal('SIGKILL');
      if (!this.ended) this.finish('interrupted');
    })();
    return this.closePromise;
  }

  private async waitForStop() {
    const prompt = this.runPromise;
    if (!prompt) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      const exited = await Promise.race([prompt.then(() => true), new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), STOP_GRACE_MS);
        timer.unref();
      })]);
      if (exited) return;
      this.signal('SIGKILL');
      await Promise.race([prompt, new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Codex close timed out after SIGKILL')), STOP_GRACE_MS);
        timer.unref();
      })]);
    } catch { /* close still proceeds */ }
    finally { if (timer) clearTimeout(timer); }
  }
}

export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex';
  readonly displayName = 'Codex';
  constructor(private readonly deps: CodexAdapterDeps = {}) {}
  start(opts: AgentSessionOpts): AgentSessionHandle {
    return new CodexSession(opts, this.deps);
  }
}
