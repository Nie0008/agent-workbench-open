import type { ProviderInfo } from '../shared/types';

// magpie 本地网关（默认 http://127.0.0.1:3425）只暴露模型路由元数据。
// Workbench 不读取、不存储、不代理 magpie 的 API key；探测仅在用户触发导入时进行。
export const MAGPIE_PROVIDER_PREFIX = 'magpie:';
export const MAGPIE_DEFAULT_URL = 'http://127.0.0.1:3425';
// 与 modelCatalog.validate 的模型 ID 规则保持一致，保证导入条目可通过后续校验。
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/+@\[\]-]{0,127}$/;

export function isMagpieProviderId(providerId: string): boolean {
  return providerId.startsWith(MAGPIE_PROVIDER_PREFIX);
}

export function magpieBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = typeof env.MAGPIE_URL === 'string' ? env.MAGPIE_URL.trim() : '';
  return (raw || MAGPIE_DEFAULT_URL).replace(/\/+$/, '');
}

// GET /v1/models（OpenAI 风格 data[]）。任何失败（连接拒绝、超时、非 2xx、坏 JSON、
// 缺 data 数组）都静默返回空数组：magpie 不可达时不得阻塞或影响其他来源。
export async function magpieProviders(options: { fetchImpl?: typeof fetch; timeoutMs?: number;
  env?: NodeJS.ProcessEnv } = {}): Promise<ProviderInfo[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = magpieBaseUrl(options.env);
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(options.timeoutMs ?? 3000) });
  } catch { return []; }
  if (!response.ok) return [];
  let payload: any;
  try { payload = await response.json(); } catch { return []; }
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const sources = new Map<string, ProviderInfo>();
  for (const row of rows) {
    const id = typeof row?.id === 'string' ? row.id.trim() : '';
    const slash = id.indexOf('/');
    if (slash <= 0 || slash === id.length - 1 || !MODEL_ID_PATTERN.test(id)) continue;
    const vendor = id.slice(0, slash);
    const display = typeof row?.display_name === 'string' ? row.display_name.trim().slice(0, 100) : '';
    // 每个模型一条 ProviderInfo；model 保留完整 id（供应商/模型名）——这是调用时的真实模型名。
    sources.set(id, { providerId: `${MAGPIE_PROVIDER_PREFIX}${vendor}`,
      name: display || id, baseUrl, model: id });
  }
  return [...sources.values()];
}
