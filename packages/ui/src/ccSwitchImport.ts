import { parse as parseToml } from 'smol-toml';
import type { UiProviderApi } from '@pidesktop/shared';

export type CcSwitchWarning = 'configFields' | 'extraEndpoints' | 'endpointAdjusted' | 'privateEndpoint' | 'modelDefaults' | 'usageExtras' | 'metadata';
export interface CcSwitchImport {
  id: string; name: string; baseUrl: string; api: UiProviderApi; apiKey: string;
  models: string[]; headers: Record<string, string>; warnings: CcSwitchWarning[];
  usage?: { script: string; intervalMinutes: number };
}
export class CcSwitchImportError extends Error {
  readonly code: 'link' | 'resource' | 'app' | 'config' | 'required' | 'endpoint' | 'protocol' | 'headers' | 'usage';
  constructor(code: CcSwitchImportError['code']) { super(code); this.code = code; }
}
const fail = (code: CcSwitchImportError['code']): never => { throw new CcSwitchImportError(code); };
const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
function text(value: unknown, limit: number): string {
  if (typeof value !== 'string' || value.length > limit || /[\u0000-\u001f\u007f]/u.test(value)) return '';
  return value.trim();
}
function decode(value: string, code: CcSwitchImportError['code']): string {
  if (value.length > 180_000) return fail(code);
  try {
    const normalized = value.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.replace(/=+$/, '').length % 4 === 1) return fail(code);
    const bytes = Uint8Array.from(atob(normalized), c => c.charCodeAt(0));
    if (bytes.length > 100_000) return fail(code);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { return fail(code); }
}
function endpoint(value: string): string {
  if (!text(value, 2048)) return fail('endpoint');
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) return fail('endpoint');
    return url.href.replace(/\/+$/, '');
  } catch { return fail('endpoint'); }
}
const formats: Record<string, UiProviderApi> = { anthropic: 'anthropic-messages', openai_chat: 'openai-completions', openai_responses: 'openai-responses', gemini_native: 'google-generative-ai' };
const defaults: Record<string, UiProviderApi> = { claude: 'anthropic-messages', codex: 'openai-responses', gemini: 'google-generative-ai', agy: 'google-generative-ai', pi: 'openai-completions', opencode: 'openai-completions', openclaw: 'openai-completions', hermes: 'openai-completions' };

/** Pure, offline conversion to a NEW provider draft. Never executes config/scripts,
 * reads environment variables, fetches configUrl/icons, or changes OS associations.
 * All errors are fixed codes: a bad link/key/config must never leak into errors. */
export function parseCcSwitchLink(input: string, existingIds: readonly string[] = []): CcSwitchImport {
  if (input.length > 256_000) return fail('link');
  let url: URL;
  try { url = new URL(input.trim()); } catch { return fail('link'); }
  if (url.protocol !== 'ccswitch:' || url.hostname !== 'v1' || url.pathname !== '/import' || url.username || url.password || url.port || url.hash) return fail('link');
  const p = url.searchParams;
  const names = [...p.keys()];
  if (new Set(names).size !== names.length || p.has('configUrl')) return fail('link');
  if (p.get('resource') !== 'provider') return fail('resource');
  const app = p.get('app') ?? '';
  if (!Object.hasOwn(defaults, app)) return fail('app');
  const warnings = new Set<CcSwitchWarning>();
  let config: Record<string, unknown> = {};
  let toml: Record<string, unknown> = {};
  if (p.has('config')) {
    const source = decode(p.get('config')!, 'config');
    try {
      const format = p.get('configFormat') ?? 'json';
      if (format === 'toml' && app === 'codex') toml = object(parseToml(source));
      else if (format === 'json') {
        const parsed: unknown = JSON.parse(source);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('config');
        config = object(parsed);
        if (app === 'codex' && config.config !== undefined) {
          if (typeof config.config !== 'string') return fail('config');
          toml = object(parseToml(config.config));
        }
      } else return fail('config');
    } catch { return fail('config'); }
    warnings.add('configFields');
  }
  const env = object(config.env);
  const auth = object(config.auth);
  const routeName = text(toml.model_provider, 200);
  const routes = object(toml.model_providers);
  if (app === 'codex' && toml.model_provider !== undefined && (!routeName || !Object.hasOwn(routes, routeName))) return fail('config');
  const route = object(Object.hasOwn(routes, routeName) ? routes[routeName] : undefined);
  // A link cannot opt into credential commands, process env injection or OAuth.
  if (['auth', 'aws', 'gateway_oauth', 'env_http_headers'].some(k => Object.hasOwn(route, k))) return fail('config');
  const name = text(p.get('name'), 200);
  const configEndpoint = app === 'codex' ? route.base_url : app === 'claude' ? env.ANTHROPIC_BASE_URL : env.GOOGLE_GEMINI_BASE_URL ?? config.GOOGLE_GEMINI_BASE_URL;
  const configKey = app === 'codex' ? auth.OPENAI_API_KEY ?? route.experimental_bearer_token : app === 'claude' ? env.ANTHROPIC_AUTH_TOKEN ?? env.ANTHROPIC_API_KEY : env.GEMINI_API_KEY ?? config.GEMINI_API_KEY;
  const apiKey = text(p.has('apiKey') ? p.get('apiKey') : configKey, 16_384);
  const rawEndpoint = text(p.has('endpoint') ? p.get('endpoint') : configEndpoint, 8192);
  if (!name || !apiKey || !rawEndpoint) return fail('required');
  const endpoints = rawEndpoint.split(',').map(v => endpoint(v.trim()));
  if (endpoints.length > 1) warnings.add('extraEndpoints');
  let baseUrl = endpoints[0]!;
  let api = defaults[app]!;
  if (app === 'codex' && route.wire_api !== undefined) {
    if (route.wire_api === 'responses') api = 'openai-responses';
    else if (route.wire_api === 'chat') api = 'openai-completions';
    else return fail('protocol');
  }
  if (p.has('apiFormat')) {
    const format = p.get('apiFormat')!;
    if (!Object.hasOwn(formats, format)) return fail('protocol');
    api = formats[format]!;
  }
  const before = baseUrl;
  baseUrl = baseUrl.replace(/\/(?:chat\/completions|responses|messages)$/u, '');
  // Anthropic's adapter appends /v1/messages itself; an imported /v1 root
  // would otherwise produce /v1/v1/messages (also for prefixed gateways).
  if (api === 'anthropic-messages') baseUrl = baseUrl.replace(/\/v1$/u, '');
  if (api === 'google-generative-ai' && !/\/v\d+(?:beta\d*|alpha\d*)?$/u.test(new URL(baseUrl).pathname)) baseUrl += '/v1beta';
  if ((api === 'openai-responses' || api === 'openai-completions') && new URL(baseUrl).pathname === '/') baseUrl += '/v1';
  if (baseUrl !== before) warnings.add('endpointAdjusted');
  const hostname = new URL(baseUrl).hostname;
  if (new URL(baseUrl).protocol === 'http:' || /^(?:localhost$|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[|.*\.local$)/i.test(hostname)) warnings.add('privateEndpoint');
  const headers: Record<string, string> = Object.create(null);
  const rawHeaders = route.http_headers;
  if (rawHeaders !== undefined) {
    if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return fail('headers');
    let size = 0;
    const seen = new Set<string>();
    for (const [key, value] of Object.entries(object(rawHeaders))) {
      const lower = key.toLowerCase();
      if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(key) || key.length > 256 || seen.has(lower) || /^(?:host|connection|content-length|transfer-encoding|proxy-authorization|proxy-connection|upgrade|trailer|te)$/i.test(key)
        || typeof value !== 'string' || value.length > 16384 || /[\u0000-\u001f\u007f]/u.test(value)) return fail('headers');
      size += key.length + value.length;
      if (size > 32768 || seen.size >= 64) return fail('headers');
      seen.add(lower); headers[key] = value;
    }
  }
  const modelValues: unknown[] = [p.has('model') ? p.get('model') : app === 'codex' ? toml.model : app === 'claude' ? env.ANTHROPIC_MODEL : object(object(config.config).model).name ?? env.GEMINI_MODEL ?? config.GEMINI_MODEL];
  if (app === 'claude') for (const [param, key] of [['haikuModel', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'], ['sonnetModel', 'ANTHROPIC_DEFAULT_SONNET_MODEL'], ['opusModel', 'ANTHROPIC_DEFAULT_OPUS_MODEL']] as const) modelValues.push(p.has(param) ? p.get(param) : env[key]);
  const models = [...new Set(modelValues.filter(v => v !== undefined && v !== null && v !== '').map(v => text(v, 200) || fail('config')))];
  warnings.add('modelDefaults');
  let usage: CcSwitchImport['usage'];
  if (p.has('usageScript')) {
    const script = decode(p.get('usageScript')!, 'usage');
    if (!script.trim() || script.length > 65_536) return fail('usage');
    const rawInterval = p.get('usageAutoInterval');
    const intervalMinutes = rawInterval === null ? 0 : Number(rawInterval);
    if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < 0 || intervalMinutes > 100_800) return fail('usage');
    usage = { script, intervalMinutes };
  }
  if (['usageApiKey', 'usageBaseUrl', 'usageAccessToken', 'usageUserId'].some(k => p.has(k))) warnings.add('usageExtras');
  const known = new Set(['resource','app','name','endpoint','apiKey','model','apiFormat','haikuModel','sonnetModel','opusModel','config','configFormat','usageScript','usageEnabled','usageAutoInterval']);
  if (names.some(k => !known.has(k))) warnings.add('metadata');
  const seed = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[-.]+$/g, '').slice(0, 60) || 'imported-provider';
  let id = seed; let suffix = 2;
  while (existingIds.includes(id) || ['constructor', 'prototype', '__proto__'].includes(id)) id = `${seed}-${suffix++}`;
  return { id, name, baseUrl, api, apiKey, models, headers, warnings: [...warnings], ...(usage ? { usage } : {}) };
}
