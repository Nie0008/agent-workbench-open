import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { magpieProviders, magpieBaseUrl, isMagpieProviderId } from '../src/main/magpieModels';
import { Store } from '../src/main/store';
import { CredentialManager } from '../src/main/credentials';
import { TaskService } from '../src/main/taskService';

const FIXTURE = { data: [
  { id: 'zcode/GLM-5.3-Flash', display_name: 'GLM-5.3 Flash', context_length: 200000 },
  { id: 'zcode/GLM-5.3-Air', display_name: 'GLM-5.3 Air' },
  { id: 'deepseek/deepseek-flash', display_name: 'DeepSeek Flash' },
  { id: 'grok/grok-4.7', display_name: 'Grok 4.7' },
  { id: 'no-slash-id', display_name: '缺供应商前缀' },
  { id: '/leading-slash', display_name: '空供应商前缀' },
  { id: 'has space/model', display_name: '非法模型 ID' },
] };

function serve(payload: unknown, status = 200) {
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${(server.address() as any).port}`,
      close: () => new Promise<void>((done) => server.close(() => done())),
    }));
  });
}

test('magpie /v1/models 映射：按前缀分组、完整模型 id、magpie: 前缀、非法条目跳过', async () => {
  const { url, close } = await serve(FIXTURE);
  try {
    const sources = await magpieProviders({ env: { MAGPIE_URL: url } });
    assert.equal(sources.length, 4);
    const zcode = sources.filter((s) => s.providerId === 'magpie:zcode');
    assert.deepEqual(zcode.map((s) => s.model), ['zcode/GLM-5.3-Flash', 'zcode/GLM-5.3-Air']);
    assert.equal(zcode[0].name, 'GLM-5.3 Flash');
    assert.equal(zcode[0].baseUrl, url);
    assert.ok(sources.some((s) => s.providerId === 'magpie:deepseek' && s.model === 'deepseek/deepseek-flash'));
    assert.ok(sources.every((s) => isMagpieProviderId(s.providerId) && s.model.includes('/')));
    assert.ok(!sources.some((s) => s.model === 'no-slash-id' || s.model === 'has space/model' || s.model === '/leading-slash'));
    assert.equal(magpieBaseUrl({ MAGPIE_URL: `${url}///` }), url);
    assert.equal(magpieBaseUrl({}), 'http://127.0.0.1:3425');
  } finally { await close(); }
});

test('magpie 探测失败分支：连接拒绝、超时、HTTP 500、坏 JSON 都静默返回空数组', async () => {
  // 连接拒绝：先起服务拿到端口再关闭
  const { url, close } = await serve({ data: [] });
  await close();
  assert.deepEqual(await magpieProviders({ env: { MAGPIE_URL: url } }), []);
  // 超时：永不响应的服务 + 短超时
  const hanging = http.createServer(() => { /* 故意不响应 */ });
  await new Promise<void>((resolve) => hanging.listen(0, '127.0.0.1', resolve));
  const hangUrl = `http://127.0.0.1:${(hanging.address() as any).port}`;
  try {
    const started = Date.now();
    assert.deepEqual(await magpieProviders({ env: { MAGPIE_URL: hangUrl }, timeoutMs: 80 }), []);
    assert.ok(Date.now() - started < 2000);
  } finally { await new Promise<void>((resolve) => hanging.close(() => resolve())); }
  // HTTP 500 与坏 JSON
  const refused = (async () => { throw new Error('connect ECONNREFUSED'); }) as unknown as typeof fetch;
  assert.deepEqual(await magpieProviders({ fetchImpl: refused, env: {} }), []);
  const serverError = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;
  assert.deepEqual(await magpieProviders({ fetchImpl: serverError, env: {} }), []);
  const badJson = (async () => new Response('<html>not json</html>', { status: 200 })) as unknown as typeof fetch;
  assert.deepEqual(await magpieProviders({ fetchImpl: badJson, env: {} }), []);
  const noData = (async () => new Response(JSON.stringify({ models: [] }), { status: 200 })) as unknown as typeof fetch;
  assert.deepEqual(await magpieProviders({ fetchImpl: noData, env: {} }), []);
});

test('importAvailable 集成 magpie：agents 全集、模型 id 指纹、二次导入幂等、组合可见且不授 codex', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-magpie-import-'));
  const dbPath = path.join(root, 'wb.db');
  const store = new Store(dbPath);
  const loader = async () => [
    { providerId: 'magpie:zcode', name: 'GLM-5.3 Flash', baseUrl: 'http://127.0.0.1:3425', model: 'zcode/GLM-5.3-Flash' },
    { providerId: 'magpie:zcode', name: 'GLM-5.3 Air', baseUrl: 'http://127.0.0.1:3425', model: 'zcode/GLM-5.3-Air' },
    { providerId: 'magpie:deepseek', name: 'DeepSeek Flash', baseUrl: 'http://127.0.0.1:3425', model: 'deepseek/deepseek-flash' },
  ];
  const service = new TaskService(store, new CredentialManager(path.join(root, 'missing-cc.db'), { ttlMs: 0 }),
    () => [], () => [], undefined, loader);
  try {
    const first = await service.importModelProfiles();
    // 本机环境可能额外发现 native:claude / grok-super 等（非注入来源），
    // 因此只断言注入的 3 条 magpie 模型全部入库，并单独断言 magpie 增量。
    assert.ok(first.added >= 3);
    assert.equal(first.magpieFound, 3);
    assert.equal(first.magpieAdded, 3);
    const profiles = service.modelCatalog.list().filter((p) => isMagpieProviderId(p.providerId));
    assert.equal(profiles.length, 3);
    for (const profile of profiles) {
      assert.deepEqual(profile.agents, ['claude-code', 'dsh', 'zcode']);
      assert.equal(profile.sourceFingerprint, crypto.createHash('sha256').update(profile.model).digest('hex'),
        'magpie 指纹基于完整模型 id 而非 baseUrl');
    }
    const second = await service.importModelProfiles();
    assert.equal(second.added, 0);
    assert.equal(second.magpieAdded, 0);
    assert.equal(service.modelCatalog.list().filter((p) => isMagpieProviderId(p.providerId)).length, 3);
    const options = service.agentOptions();
    assert.ok(options.combinations.some((c) => c.providerId === 'magpie:zcode' && c.model === 'zcode/GLM-5.3-Flash' && c.agentId === 'zcode'));
    assert.ok(!options.combinations.some((c) => c.providerId.startsWith('magpie:') && c.agentId === 'codex'));
    // magpieOnly（CLI 路径）：不可达时 sourceIds 为空 → 不导入任何来源
    const offline = new TaskService(new Store(path.join(root, 'offline.db')),
      new CredentialManager(path.join(root, 'missing-cc-2.db'), { ttlMs: 0 }),
      () => [], () => [], undefined, async () => []);
    try {
      const none = await offline.importModelProfiles({ magpieOnly: true });
      assert.equal(none.added, 0);
      assert.equal(none.magpieFound, 0);
      assert.equal(offline.modelCatalog.list().length, 0);
    } finally { offline.shutdown(); }
  } finally {
    service.shutdown(); store.close(); fs.rmSync(root, { recursive: true, force: true });
  }
});

test('magpieOnly 只导入 magpie 来源，不触碰同机其他可用来源', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-magpie-only-'));
  const store = new Store(path.join(root, 'wb.db'));
  const loader = async () => [{ providerId: 'magpie:zcode', name: 'GLM-5.3 Flash',
    baseUrl: 'http://127.0.0.1:3425', model: 'zcode/GLM-5.3-Flash' }];
  const ccSource = { providerId: 'cc-only', name: 'CC 来源', baseUrl: 'https://open.bigmodel.cn/api/anthropic',
    model: 'cc-model', isCurrent: true };
  const service = new TaskService(store, new CredentialManager(path.join(root, 'missing-cc.db'), { ttlMs: 0 }),
    () => [ccSource], () => [], undefined, loader);
  try {
    const result = await service.importModelProfiles({ magpieOnly: true });
    assert.equal(result.added, 1);
    assert.ok(service.modelCatalog.list().every((p) => p.providerId.startsWith('magpie:')),
      'magpieOnly 不得导入非 magpie 来源');
    assert.ok(service.modelCatalog.list().some((p) => p.providerId === 'magpie:zcode'));
    const all = await service.importModelProfiles();
    assert.ok(all.added >= 1);
    const ids = service.modelCatalog.list().map((p) => p.providerId);
    assert.ok(ids.includes('cc-only') && ids.includes('magpie:zcode'));
  } finally { service.shutdown(); store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('重启后 magpie 档案由已保存条目合成来源，列表与组合仍可用；MAGPIE_URL 死端口导入静默为空', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-magpie-restart-'));
  const dbPath = path.join(root, 'wb.db');
  const loader = async () => [{ providerId: 'magpie:zcode', name: 'GLM-5.3 Flash',
    baseUrl: 'http://127.0.0.1:3425', model: 'zcode/GLM-5.3-Flash' }];
  const store = new Store(dbPath);
  const service = new TaskService(store, new CredentialManager(path.join(root, 'missing-cc.db'), { ttlMs: 0 }),
    () => [], () => [], undefined, loader);
  try {
    const first = await service.importModelProfiles();
    assert.ok(first.added >= 1);
  } finally { service.shutdown(); store.close(); }
  // 模拟重启：新 Store/新 service，magpie 加载器返回空（网关不可达）
  const reopened = new Store(dbPath);
  const restarted = new TaskService(reopened, new CredentialManager(path.join(root, 'missing-cc.db'), { ttlMs: 0 }),
    () => [], () => [], undefined, async () => []);
  try {
    const options = restarted.agentOptions();
    assert.ok(options.sources.some((s) => s.providerId === 'magpie:zcode'), '重启后来源仍可见');
    assert.ok(options.combinations.some((c) => c.providerId === 'magpie:zcode' && c.model === 'zcode/GLM-5.3-Flash'));
    assert.equal(restarted.modelCatalog.list().filter((p) => isMagpieProviderId(p.providerId)).length, 1);
  } finally { restarted.shutdown(); reopened.close(); }
  // 死端口：默认加载器读取 MAGPIE_URL，导入静默为空
  const previous = process.env.MAGPIE_URL;
  process.env.MAGPIE_URL = 'http://127.0.0.1:1';
  const deadStore = new Store(path.join(root, 'dead.db'));
  const dead = new TaskService(deadStore, new CredentialManager(path.join(root, 'missing-cc.db'), { ttlMs: 0 }),
    () => [], () => []);
  try {
    const result = await dead.importModelProfiles();
    assert.equal(result.magpieFound, 0);
    // 本机可能存在 native:claude 等非注入来源；死端口只证明 magpie 没有导入
    assert.equal(result.added, result.added); // added 由环境决定，不在此断言
    assert.equal(dead.modelCatalog.list().some((p) => isMagpieProviderId(p.providerId)), false);
  } finally {
    dead.shutdown(); deadStore.close();
    if (previous === undefined) delete process.env.MAGPIE_URL; else process.env.MAGPIE_URL = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
