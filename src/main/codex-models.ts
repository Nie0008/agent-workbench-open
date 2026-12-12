import * as crypto from 'node:crypto';
import { resolveNodeExecutable } from './adapters/types';
import { configurationText, tomlMetadata } from './configDiscovery';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ProviderInfo } from '../shared/types';

// Native Codex bindings keep credentials inside the Codex CLI session.
// Workbench only fingerprints non-secret model metadata from config.toml.
export const CODEX_CONFIG_PROVIDER_PREFIX = 'codex-config:';
export function isCodexConfigProviderId(providerId: string): boolean {
  return providerId.startsWith(CODEX_CONFIG_PROVIDER_PREFIX);
}

export function codexConfigModelFromId(providerId: string): string | null {
  const match = providerId.match(/^codex-config:([^:]+):[0-9a-f]{16}$/);
  if (!match) return null;
  try { return decodeURIComponent(match[1]); }
  catch { return null; }
}

function nativeHome() {
  const home = process.env.CODEX_HOME?.trim();
  return !home ? path.join(os.homedir(), '.codex') : home === '~' ? os.homedir()
    : home.startsWith('~/') ? path.join(os.homedir(), home.slice(2)) : path.resolve(home);
}

export function codexNativeEnv(codexHome = nativeHome()): Record<string, string> {
  const env = { ...process.env } as Record<string, string>;
  for (const key of Object.keys(env)) {
    if (key === 'OPENAI_BASE_URL' || key.startsWith('CODEX_APP_') || key === 'CODEX_PERMISSION_PROFILE' || key === 'OPENAI_API_KEY' || key === 'WORKBENCH_GLM_KEY' || key === 'XAI_API_KEY'
      || key.startsWith('ANTHROPIC_') || key.startsWith('ZHIPU_')
      || /(?:^|_)(API_KEY|ACCESS_TOKEN|SECRET|PASSWORD|AUTH_TOKEN|BEARER_TOKEN)$/i.test(key))
      delete env[key];
  }
  const node = resolveNodeExecutable();
  if (path.basename(node).match(/^node(?:\.exe)?$/i)) env.PATH = [path.dirname(node), env.PATH].filter(Boolean).join(path.delimiter);
  env.CODEX_HOME = codexHome;
  return env;
}

// Discovery never launches Codex CLI and never reads auth.json or API keys.
export function listCodexConfigProviders(options: { codexHome?: string } = {}): ProviderInfo[] {
  const file = path.join(options.codexHome ?? nativeHome(), 'config.toml');
  const config = configurationText(file, []);
  if (!config) return [];
  const sources = new Map<string, ProviderInfo>();
  try {
    const tables = tomlMetadata(config);
    const root = tables.get('')!;
    for (const [section, values] of tables) {
      if (section && !/^profiles\.[A-Za-z0-9_.-]+$/.test(section)) continue;
      const model = values.get('model');
      if (!model || !/^[A-Za-z0-9][A-Za-z0-9._:/+@\[\]-]{0,127}$/.test(model)) continue;
      const provider = values.get('model_provider') ?? root.get('model_provider') ?? 'openai';
      const definition = tables.get(`model_providers.${provider}`);
      const wire = definition?.get('wire_api');
      const endpoint = definition?.get('base_url') ?? root.get('openai_base_url');
      // Preserve existing native IDs when the endpoint has not been overridden.
      const metadata = wire ? `wire_api = ${JSON.stringify(wire)}` : '';
      const identity = [model, provider, metadata, ...(endpoint ? [endpoint] : [])];
      const digest = crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16);
      const providerId = `${CODEX_CONFIG_PROVIDER_PREFIX}${encodeURIComponent(model)}:${digest}`;
      sources.set(providerId, { providerId, name: `Codex 配置 ${model}`, model, baseUrl: '', isCurrent: false,
        // Only the native OpenAI route currently has an account and model-catalog probe.
        ...(provider === 'openai' && !endpoint && !definition ? { codexModelProvider: provider } : {}) });
    }
  } catch { return []; }
  return [...sources.values()];
}
