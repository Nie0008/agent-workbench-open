import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { CodexAdapter, CodexSession } from '../src/main/adapters/codex';
import {
  listCodexConfigProviders, isCodexConfigProviderId, codexNativeEnv, CODEX_CONFIG_PROVIDER_PREFIX,
} from '../src/main/codex-models';
import type { AdapterEvent, PermissionOutcome } from '../src/shared/types';

type Rpc = { id?: number | string; method?: string; params?: any; result?: any; error?: any; jsonrpc?: string };
type Fixture = ReturnType<typeof fixture>;

function fixture(
  onRequest?: (request: Rpc, child: any) => any,
  options: {
    resumeId?: string;
    reasoningLevel?: string;
    permissionGate?: Promise<PermissionOutcome>;
    canUseTool?: (name: string, input: any, ctx?: any) => Promise<PermissionOutcome>;
    allowDelegation?: boolean;
    env?: Record<string, string>;
    executable?: string;
  } = {},
) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-codex-app-'));
  const requests: Rpc[] = [];
  const clientResponses: Rpc[] = [];
  const children: any[] = [];
  const signals: NodeJS.Signals[] = [];
  const events: AdapterEvent[] = [];
  const ends: Array<{ reason: string; error?: string }> = [];
  const spawnCalls: Array<{ bin: string; args: string[]; env: Record<string, string> }> = [];
  const spawnFake = ((_bin: string, args: string[], spawnOpts: any) => {
    spawnCalls.push({ bin: _bin, args, env: spawnOpts.env });
    assert.equal(_bin, options.executable ?? '/fixed/codex');
    assert.deepEqual(args, ['app-server']);
    const child: any = new EventEmitter();
    child.pid = 290000 + children.length;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    children.push(child);
    child.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request: Rpc = JSON.parse(line);
        requests.push(request);
        assert.equal(request.jsonrpc, undefined, 'Codex app-server frames must omit jsonrpc');
        if (!request.method && request.id !== undefined) clientResponses.push(request);
        if (request.method) {
          const custom = onRequest?.(request, child);
          const response = custom === undefined ? defaultResponse(request) : custom;
          if (request.id !== undefined && response !== null) {
            queueMicrotask(() => child.stdout.write(`${JSON.stringify({ id: request.id, result: response })}\n`));
          }
        }
      }
    });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  }) as any;
  const session = new CodexSession({
    taskId: 'task-parent',
    allowDelegation: options.allowDelegation ?? true,
    cwd: temp,
    model: 'gpt-5.1', codexModelProvider:'openai', reasoningLevel:options.reasoningLevel,
    providerId: 'codex-config:gpt-5.1:0123456789abcdef',
    env: options.env ?? { WORKBENCH_DATA_DIR: temp },
    canUseTool: options.canUseTool ?? (async () => options.permissionGate ?? ({ behavior: 'allow' } as PermissionOutcome)),
    resumeNativeSessionId: options.resumeId,
    onEvent: (event: AdapterEvent) => events.push(event),
    onEnd: (reason: 'done' | 'interrupted' | 'error', error?: string) => ends.push({ reason, error }),
  } as any, {
    executable: options.executable ?? '/fixed/codex',
    workbenchMcpEntry: '/fixed/dist/main/mcp/entry.js',
    nodePath: '/usr/bin/node',
    spawn: spawnFake,
    signalProcess: (_pid: number, signal: NodeJS.Signals) => {
      signals.push(signal);
      const child = children.at(-1);
      child?.emit('close', null, signal);
    },
  });
  return { temp, requests, clientResponses, children, signals, events, ends, spawnCalls, session,
    dispose: () => fs.rmSync(temp, { recursive: true, force: true }) };
}

function defaultResponse(request: Rpc): any {
  if (request.method === 'initialize') return {};
  if (request.method === 'mcpServerStatus/list') return {data:[{name:'external',runtimeStatus:'disabled'}]};
  if (request.method === 'config/read') return {config:{mcp_servers:{external:{}}}};
  if (request.method === 'thread/start' || request.method === 'thread/resume') return {
    thread:{id:'native-codex-1', environments:[]}, model:request.params.model, modelProvider:request.params.modelProvider,
    sandbox:{type:'readOnly', networkAccess:false}, approvalPolicy:'on-request', approvalsReviewer:'user',
    reasoningEffort:request.params.config?.model_reasoning_effort ?? null };
  if (request.method === 'turn/start') return { turn: { id: 'turn-1', status: 'inProgress' } };
  if (request.method === 'turn/interrupt') return {};
  return {};
}

function notify(child: any, method: string, params: any) {
  child.stdout.write(`${JSON.stringify({ method, params })}\n`);
}

function serverRequest(child: any, id: Rpc['id'], method: string, params: any) {
  child.stdout.write(`${JSON.stringify({ id, method, params })}\n`);
}

async function waitEnd(ends: Fixture['ends'], count: number) {
  const until = Date.now() + 2000;
  while (ends.length < count && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(ends.length, count, 'adapter should settle the run');
}

async function waitFor(predicate: () => boolean, label = 'condition') {
  const until = Date.now() + 2000;
  while (!predicate() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(predicate(), `timed out waiting for ${label}`);
}

test('Codex adapter identity is stable', () => {
  const adapter = new CodexAdapter();
  assert.equal(adapter.id, 'codex');
  assert.equal(adapter.displayName, 'Codex');
});

test('missing Codex CLI fails closed without spawning', async () => {
  const f = fixture(undefined, { executable: '' });
  try {
    await f.session.send('prompt');
    await waitEnd(f.ends, 1);
    assert.equal(f.ends[0].reason, 'error');
    assert.match(f.ends[0].error ?? '', /未找到 Codex CLI/);
    assert.equal(f.spawnCalls.length, 0);
  } finally { await f.session.close().catch(() => {}); f.dispose(); }
});

test('app-server streams text, usage without zero-fill, Workbench MCP, and native resume', async () => {
  const f = fixture((request, child) => {
    if (request.method === 'turn/start') {
      notify(child, 'item/agentMessage/delta', { delta: { text: 'hello ' } });
      notify(child, 'item/agentMessage/delta', { delta: { text: 'world' } });
      notify(child, 'thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 12, outputTokens: 4 } } });
      notify(child, 'turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
      return { turn: { id: 'turn-1', status: 'inProgress' } };
    }
    return defaultResponse(request);
  });
  try {
    await f.session.send('prompt'); await waitEnd(f.ends, 1);
    assert.equal(f.session.nativeSessionId(), 'native-codex-1');
    const initialize = f.requests.find((request) => request.method === 'initialize')!;
    assert.equal(initialize.jsonrpc, undefined);
    assert.deepEqual(initialize.params.capabilities, { experimentalApi: true, requestAttestation: false });
    assert.ok(f.requests.some((request) => request.method === 'initialized' && request.id === undefined));
    const started = f.requests.find((request) => request.method === 'thread/start')!;
    assert.equal(started.params.approvalPolicy, 'on-request');
    assert.equal(started.params.sandbox, 'read-only');
    assert.deepEqual(started.params.environments, []);
    assert.equal(started.params.config.mcp_servers.external.enabled, false);
    assert.equal(started.params.model, 'gpt-5.1');
    assert.deepEqual(started.params.config.mcp_servers.workbench, {
      command: '/usr/bin/node',
      args: ['/fixed/dist/main/mcp/entry.js', '--parent-task-id', 'task-parent'],
      env: { WORKBENCH_DATA_DIR: f.temp },
    });
    const turn = f.requests.find((request) => request.method === 'turn/start')!;
    assert.deepEqual(turn.params.input, [{ type: 'text', text: 'prompt', text_elements: [] }]);
    assert.ok(f.events.some((event) => event.kind === 'system' && event.nativeSessionId === 'native-codex-1'));
    assert.ok(f.events.some((event) => event.kind === 'text_delta' && event.text === 'hello '));
    assert.ok(f.events.some((event) => event.kind === 'assistant_message' && event.text === 'hello world'));
    const usage = f.events.find((event) => event.kind === 'usage') as Extract<AdapterEvent, { kind: 'usage' }>;
    assert.deepEqual(usage.usage, { input_tokens: 12, output_tokens: 4 });
    assert.equal(f.events.some((event) => event.kind === 'usage' && Object.values(event.usage).includes(0)), false);
    assert.deepEqual(f.ends[0], { reason: 'done', error: undefined });
    await f.session.close();
    const resumed = fixture((request, child) => {
      if (request.method === 'turn/start') {
        notify(child, 'item/agentMessage/delta', { delta: { text: 'again' } });
        notify(child, 'thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 3 } } });
        notify(child, 'turn/completed', { turn: { id: 'turn-2', status: 'completed' } });
        return { turn: { id: 'turn-2', status: 'inProgress' } };
      }
      return defaultResponse(request);
    }, { resumeId: 'native-codex-1' });
    try {
      await resumed.session.send('followup'); await waitEnd(resumed.ends, 1);
      const load = resumed.requests.find((request) => request.method === 'thread/resume')!;
      assert.equal(load.params.threadId, 'native-codex-1');
      assert.equal(resumed.requests.filter((request) => request.method === 'thread/start').length, 0);
      const partial = resumed.events.find((event) => event.kind === 'usage') as Extract<AdapterEvent, { kind: 'usage' }>;
      assert.deepEqual(partial.usage, { input_tokens: 3 });
      assert.equal('output_tokens' in partial.usage, false);
    } finally { await resumed.session.close(); resumed.dispose(); }
  } finally { await f.session.close(); f.dispose(); }
});

test('command approval is mapped to Bash with toolUseId; deny replies decline', async () => {
  const seen: Array<{ name: string; input: any; toolUseId?: string }> = [];
  const f = fixture((request, child) => {
    if (request.method === 'turn/start') {
      serverRequest(child, 'approval-1', 'item/commandExecution/requestApproval', {
        itemId: 'cmd-1', command: ['ls', '-la'], cwd: '/tmp/project',
      });
      return null;
    }
    return defaultResponse(request);
  }, {
    canUseTool: async (name, input, ctx) => {
      seen.push({ name, input, toolUseId: ctx?.toolUseId });
      return { behavior: 'deny' };
    },
  });
  try {
    await f.session.send('prompt');
    await waitFor(() => f.clientResponses.some((response) => response.id === 'approval-1'), 'deny response');
    assert.deepEqual(seen[0], { name: 'Bash', input: { command: 'ls -la', cwd: '/tmp/project', argv:['ls','-la'] }, toolUseId: 'cmd-1' });
    assert.equal(f.clientResponses.find((response) => response.id === 'approval-1')?.result.decision, 'decline');
    assert.ok(f.events.some((event) => event.kind === 'tool_use' && event.toolUseId === 'cmd-1' && event.name === 'Bash'));
    assert.ok(f.events.some((event) => event.kind === 'tool_result' && event.toolUseId === 'cmd-1' && event.isError === true));
    f.children[0].emit('close', 0, null);
    await waitEnd(f.ends, 1);
  } finally { await f.session.close().catch(() => {}); f.dispose(); }
});

test('file-change add maps to Write and interrupt cancels an in-flight approval', async () => {
  let release!: (value: PermissionOutcome) => void;
  const permissionGate = new Promise<PermissionOutcome>((resolve) => { release = resolve; });
  const f = fixture((request, child) => {
    if (request.method === 'turn/start') {
      notify(child, 'item/started', { item: { id: 'file-1', type: 'fileChange', changes: [{ path: 'a.txt', kind: { type: 'add' } }] } });
      serverRequest(child, 'file-approval', 'item/fileChange/requestApproval', { itemId: 'file-1' });
      return { turn: { id: 'turn-1', status: 'inProgress' } };
    }
    return defaultResponse(request);
  }, { permissionGate });
  try {
    await f.session.send('prompt');
    await waitFor(() => f.events.some((event) => event.kind === 'tool_use' && event.name === 'Write'), 'Write tool_use');
    await f.session.interrupt(); await waitEnd(f.ends, 1);
    assert.equal(f.clientResponses.find((response) => response.id === 'file-approval')?.result.decision, 'cancel');
    assert.ok(f.requests.some((request) => request.method === 'turn/interrupt'));
    assert.equal(f.ends[0].reason, 'interrupted');
  } finally {
    release({ behavior: 'deny' });
    await f.session.close().catch(() => {});
    f.dispose();
  }
});

test('legacy exec approval deny uses ReviewDecision denied object', async () => {
  const f = fixture((request, child) => {
    if (request.method === 'turn/start') {
      serverRequest(child, 42, 'execCommandApproval', { callId: 'legacy-1', command: 'pwd' });
      return null;
    }
    return defaultResponse(request);
  }, { canUseTool: async () => ({ behavior: 'deny' }) });
  try {
    await f.session.send('prompt');
    await waitFor(() => f.clientResponses.some((response) => response.id === 42), 'legacy deny');
    assert.deepEqual(f.clientResponses.find((response) => response.id === 42)?.result.decision,
      { denied: { rejection: 'Denied by Workbench' } });
    f.children[0].emit('close', 0, null);
    await waitEnd(f.ends, 1);
  } finally { await f.session.close().catch(() => {}); f.dispose(); }
});

test('permissions extra grants forward real target paths to canUseTool and never auto-grant', async () => {
  const seen: Array<{ name: string; input: any }> = [];
  const f = fixture((request, child) => {
    if (request.method === 'turn/start') {
      serverRequest(child, 'perm-1', 'item/permissions/requestApproval', {
        itemId: 'perm-item', cwd: '/tmp/project',
        permissions: { fileSystem: { read: ['/outside/secret'], write: ['/outside/out'] }, network: { enabled: true } },
      });
      return null;
    }
    return defaultResponse(request);
  }, {
    canUseTool: async (name, input) => {
      seen.push({ name, input });
      return { behavior: name === 'CodexPermission' ? 'deny' : 'allow' };
    },
  });
  try {
    await f.session.send('prompt');
    await waitFor(() => f.clientResponses.some((response) => response.id === 'perm-1'), 'permissions reply');
    assert.deepEqual(seen, [
      {name:'CodexPermission',input:{permissions:{fileSystem:{read:['/outside/secret'],write:['/outside/out']},network:{enabled:true}},
        scope:'turn',cwd:'/tmp/project'}},
    ]);
    assert.deepEqual(f.clientResponses.find((response) => response.id === 'perm-1')?.result, {
      permissions: { network: { enabled: false }, fileSystem: { read: [], write: [] } },
      scope: 'turn',
    });
    f.children[0].emit('close', 0, null);
    await waitEnd(f.ends, 1);
  } finally { await f.session.close().catch(() => {}); f.dispose(); }
});

test('multi-file and legacy patch approvals expose all target paths without defaulting to cwd', async () => {
  const seen: Array<{ name: string; input: any; toolUseId?: string }> = [];
  const f = fixture((request, child) => {
    if (request.method === 'turn/start') {
      notify(child, 'item/started', {
        item: {
          id: 'multi-patch',
          type: 'fileChange',
          changes: [
            { path: 'inside.ts', kind: { type: 'update' } },
            { path: '/etc/outside.conf', kind: { type: 'update' } },
          ],
        },
      });
      serverRequest(child, 'multi-1', 'item/fileChange/requestApproval', { itemId: 'multi-patch' });
      serverRequest(child, 'legacy-map', 'applyPatchApproval', {
        callId: 'legacy-map-call',
        fileChanges: { '/outside/map.txt': { type: 'add' } },
      });
      return null;
    }
    return defaultResponse(request);
  }, {
    canUseTool: async (name, input, ctx) => {
      seen.push({ name, input, toolUseId: ctx?.toolUseId });
      return { behavior: 'deny' };
    },
  });
  try {
    await f.session.send('prompt');
    await waitFor(() => f.clientResponses.length >= 2, 'patch approval replies');
    assert.deepEqual(seen[0].input.paths, ['inside.ts', '/etc/outside.conf']);
    assert.equal(seen[1].name, 'Write');
    assert.equal(seen[1].input.path, '/outside/map.txt');
    assert.equal(seen[1].toolUseId, 'legacy-map-call');
    f.children[0].emit('close', 0, null);
    await waitEnd(f.ends, 1);
  } finally { await f.session.close().catch(() => {}); f.dispose(); }
});

test('attestation requests are rejected and child crash does not leak secrets', async () => {
  const secret = 'sk-secret-must-not-appear-123456';
  const f = fixture((request, child) => {
    if (request.method === 'turn/start') {
      serverRequest(child, 'attest-1', 'attestation/generate', { challenge: secret });
      return null;
    }
    return defaultResponse(request);
  }, { env: { OPENAI_API_KEY: secret, WORKBENCH_DATA_DIR: 'unused' } });
  try {
    await f.session.send('prompt');
    await waitFor(() => f.clientResponses.some((response) => response.id === 'attest-1'), 'attestation reject');
    const reply = f.clientResponses.find((response) => response.id === 'attest-1');
    assert.equal(reply?.error?.code, -32601);
    f.children[0].emit('close', 1, null);
    await waitEnd(f.ends, 1);
    assert.equal(f.ends[0].reason, 'error');
    assert.equal(JSON.stringify(f.events).includes(secret), false);
    assert.equal(JSON.stringify(f.ends).includes(secret), false);
    assert.equal(JSON.stringify(f.requests).includes(secret), false);
  } finally { await f.session.close().catch(() => {}); f.dispose(); }
});

test('delegation-off threads omit Workbench MCP config', async () => {
  const f = fixture((request, child) => {
    if (request.method === 'turn/start') {
      notify(child, 'turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
      return { turn: { id: 'turn-1', status: 'inProgress' } };
    }
    return defaultResponse(request);
  }, { allowDelegation: false });
  try {
    await f.session.send('solo'); await waitEnd(f.ends, 1);
    const started = f.requests.find((request) => request.method === 'thread/start')!;
    assert.equal(started.params.config.mcp_servers.workbench, undefined);
  } finally { await f.session.close(); f.dispose(); }
});

test('listCodexConfigProviders fingerprints metadata only and never reads auth.json', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-codex-config-'));
  const secret = 'CODEX_BEARER_NEVER_IN_PROVIDER_ID';
  try {
    fs.writeFileSync(path.join(home, 'config.toml'),
      `model = "gpt-5"\nmodel_provider = "openai"\n[model_providers.openai]\nwire_api = "responses"\nexperimental_bearer_token = "${secret}"\n[profiles.review]\nmodel = "gpt-review"\n`);
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({
      model: 'AUTH_FILE_MUST_NOT_BE_SCANNED', OPENAI_API_KEY: secret,
    }));
    const first = listCodexConfigProviders({ codexHome: home });
    assert.equal(first.length, 2);
    assert.ok(first.every((item) => isCodexConfigProviderId(item.providerId)));
    assert.deepEqual(first.map((item) => item.model).sort(), ['gpt-5', 'gpt-review']);
    const providerTable = 'wire_api = "responses"';
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(['gpt-5', 'openai', providerTable])).digest('hex').slice(0, 16);
    assert.equal(first[0].providerId, `${CODEX_CONFIG_PROVIDER_PREFIX}${encodeURIComponent('gpt-5')}:${fingerprint}`);
    assert.equal(JSON.stringify(first).includes(secret), false);
    assert.equal(JSON.stringify(first).includes('AUTH_FILE_MUST_NOT_BE_SCANNED'), false);
    fs.writeFileSync(path.join(home, 'config.toml'),
      `model = "gpt-5"\nmodel_provider = "openai"\n[model_providers.openai]\nwire_api = "responses"\nexperimental_bearer_token = "rotated-${secret}"\n[profiles.review]\nmodel = "gpt-review"\n`);
    assert.equal(listCodexConfigProviders({ codexHome: home })[0].providerId, first[0].providerId);
    fs.writeFileSync(path.join(home, 'config.toml'),
      `model = "gpt-5"\nmodel_provider = "openai"\n[model_providers.openai]\nwire_api = "chat"\nexperimental_bearer_token = "${secret}"\n`);
    assert.notEqual(listCodexConfigProviders({ codexHome: home })[0].providerId, first[0].providerId);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('codexNativeEnv strips credential names and keeps SSH_AUTH_SOCK', () => {
  const previous = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    WORKBENCH_GLM_KEY: process.env.WORKBENCH_GLM_KEY,
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    CODEX_HOME: process.env.CODEX_HOME,
  };
  process.env.OPENAI_API_KEY = 'sk-should-be-stripped';
  process.env.WORKBENCH_GLM_KEY = 'glm-should-be-stripped';
  process.env.SSH_AUTH_SOCK = '/tmp/ssh-agent.sock';
  try {
    const env = codexNativeEnv('/tmp/isolated-codex-home');
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.WORKBENCH_GLM_KEY, undefined);
    assert.equal(env.SSH_AUTH_SOCK, '/tmp/ssh-agent.sock');
    assert.equal(env.CODEX_HOME, '/tmp/isolated-codex-home');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('a wrong native model, provider or reasoning effort stops new and resumed threads before turn/start', async () => {
  for (const resumeId of [undefined,'native-codex-1']) {
    for (const wrong of [{model:'another-model'}, {modelProvider:'another-provider'}, {reasoningEffort:'low'}]) {
      const f = fixture(request => {
        if (request.method === 'thread/start' || request.method === 'thread/resume') return {...defaultResponse(request), ...wrong};
        return defaultResponse(request);
      }, {resumeId,reasoningLevel:'high'});
      try {
        await f.session.send('test'); await waitEnd(f.ends, 1);
        assert.equal(f.ends[0].reason, 'error');
        assert.ok(!f.requests.some(r => r.method === 'turn/start'));
      } finally { await f.session.close(); f.dispose(); }
    }
  }
});

test('task tools cannot write on a denied call and do not follow a dangling file link', async () => {
  const {runCodexTool} = await import('../src/main/adapters/codex-tools');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-codex-tools-'));
  const file = path.join(dir, 'test.txt');
  let allow = false;
  const opts = {cwd:dir, onEvent:()=>{}, canUseTool:async()=>({behavior:allow?'allow':'deny'})} as any;
  const write = (name:string) => runCodexTool(opts,{tool:'Write',callId:'1',arguments:{file_path:name,content:'test'}},
    ()=>true,async()=>{ throw new Error('unexpected command'); });
  try {
    await assert.rejects(write(file), /未授权/);
    assert.equal(fs.existsSync(file), false);
    allow = true;
    await write(file);
    assert.equal(fs.readFileSync(file,'utf8'), 'test');
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(dir,'missing'),path.join(dir,'link'));
      await assert.rejects(write('link'), /普通文件/);
      assert.equal(fs.existsSync(path.join(dir,'missing')), false);
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
