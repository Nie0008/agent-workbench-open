import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ProviderInfo } from '../shared/types';

// Native Codex bindings keep credentials inside the Codex CLI session.
// Workbench only fingerprints non-secret model metadata from config.toml.
export const CODEX_CONFIG_PROVIDER_PREFIX = 'codex-config:';
const MAX_CONFIG_BYTES = 1024 * 1024;
const METADATA_KEY = /^(model|model_provider|wire_api|api)\s*=/;

export function isCodexConfigProviderId(providerId: string): boolean {
  return providerId.startsWith(CODEX_CONFIG_PROVIDER_PREFIX);
}

export function codexConfigModelFromId(providerId: string): string | null {
  const match = providerId.match(/^codex-config:([^:]+):[0-9a-f]{16}$/);
  if (!match) return null;
  try { return decodeURIComponent(match[1]); }
  catch { return null; }
}

function modelTables(config: string): Map<string, string> {
  const tables = new Map<string, string>();
  let heading = '';
  let body: string[] = [];
  const flush = () => { if (heading || body.length) tables.set(heading, body.join('\n').trimEnd()); };
  for (const line of config.split(/\r?\n/)) {
    const match = line.match(/^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/);
    if (match) { flush(); heading = match[1].replace(/"([^"\\]*)"/g, '$1'); body = []; }
    else body.push(line);
  }
  flush();
  return tables;
}

function quoted(value: string, key: string): string | null {
  const match = value.match(new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm'));
  const raw = match?.[1]?.trim() ?? '';
  return raw && raw.length <= 200 && !/[\x00-\x1f\x7f]/.test(raw) ? raw : null;
}

function metadataLines(body: string): string {
  return body.split(/\r?\n/).map((line) => line.trim()).filter((line) => METADATA_KEY.test(line)).join('\n');
}

function modelFingerprint(model: string, provider: string, tables: Map<string, string>): string {
  const providerTable = metadataLines(tables.get(`model_providers.${provider}`) ?? '');
  return crypto.createHash('sha256').update(JSON.stringify([model, provider, providerTable])).digest('hex').slice(0, 16);
}

export function codexNativeEnv(codexHome = path.join(os.homedir(), '.codex')): Record<string, string> {
  const env = { ...process.env } as Record<string, string>;
  for (const key of Object.keys(env)) {
    if (key === 'OPENAI_API_KEY' || key === 'WORKBENCH_GLM_KEY' || key === 'XAI_API_KEY'
      || key.startsWith('ANTHROPIC_') || key.startsWith('ZHIPU_')
      || /(?:^|_)(API_KEY|ACCESS_TOKEN|SECRET|PASSWORD|AUTH_TOKEN|BEARER_TOKEN)$/i.test(key))
      delete env[key];
  }
  env.CODEX_HOME = codexHome;
  return env;
}

// Discovery never launches Codex CLI and never reads auth.json or API keys.
export function listCodexConfigProviders(options: { codexHome?: string } = {}): ProviderInfo[] {
  const codexHome = options.codexHome ?? path.join(os.homedir(), '.codex');
  const file = path.join(codexHome, 'config.toml');
  let config = '';
  try {
    if (path.basename(file).toLowerCase() === 'auth.json') return [];
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return [];
    config = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(config) > MAX_CONFIG_BYTES) return [];
  } catch { return []; }
  const tables = modelTables(config);
  const root = tables.get('') ?? '';
  const defaultProvider = quoted(root, 'model_provider') ?? 'openai';
  const seen = new Map<string, { model: string; provider: string }>();
  const add = (model: string | null, provider: string) => {
    if (!model || seen.has(model)) return;
    seen.set(model, { model, provider });
  };
  add(quoted(root, 'model'), defaultProvider);
  for (const [heading, body] of tables) {
    if (!/^profiles\.[A-Za-z0-9_.-]+$/.test(heading)) continue;
    add(quoted(body, 'model'), quoted(body, 'model_provider') ?? defaultProvider);
  }
  return [...seen.values()].map(({ model, provider }): ProviderInfo => ({
    providerId: `${CODEX_CONFIG_PROVIDER_PREFIX}${encodeURIComponent(model)}:${modelFingerprint(model, provider, tables)}`,
    name: `Codex 配置 ${model}`,
    baseUrl: '',
    model,
    isCurrent: false,
  }));
}
