import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listenForFetch } from './fixtures/loopback-http.mjs';
import { parseCcSwitchLink, CcSwitchImportError } from '../packages/ui/src/ccSwitchImport.ts';
import { validateProviderRequest, mergeProvider } from '../packages/agent/src/customProviders.ts';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '../packages/agent/node_modules/@earendil-works/pi-coding-agent/dist/index.js';

const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64');
const link = (values = {}) => 'ccswitch://v1/import?' + new URLSearchParams({ resource: 'provider', app: 'codex', name: 'Test Relay', endpoint: 'https://relay.example.invalid', apiKey: 'dummy-key-never-send', ...values });
const rejects = (input, code) => assert.throws(() => parseCcSwitchLink(input), e => e instanceof CcSwitchImportError && e.code === code && !String(e).includes('dummy-key'));

test('Sub2API/Xingchi generated Codex link maps root URL, TOML, model and headers without executing anything', () => {
  const config = { config: `model_provider = "sub2api"
model = "gpt-fixture"
web_search = "live"
[model_providers.sub2api]
base_url = "https://ignored.example.invalid"
wire_api = "responses"
requires_openai_auth = false
experimental_bearer_token = "ignored-key"
http_headers = { "x-openai-actor-authorization" = "local-image-extension" }
[features]
shell_tool = true
` };
  const script = '(() => { throw new Error("MUST NOT EXECUTE"); })()';
  const result = parseCcSwitchLink(link({ config: b64(config), usageScript: b64(script), usageEnabled: 'true', usageAutoInterval: '30' }), ['test-relay']);
  assert.equal(result.id, 'test-relay-2');
  assert.equal(result.api, 'openai-responses');
  assert.equal(result.baseUrl, 'https://relay.example.invalid/v1');
  assert.equal(result.apiKey, 'dummy-key-never-send');
  assert.deepEqual(result.models, ['gpt-fixture']);
  assert.deepEqual({ ...result.headers }, { 'x-openai-actor-authorization': 'local-image-extension' });
  assert.deepEqual(result.usage, { script, intervalMinutes: 30 });
  assert.ok(result.warnings.includes('configFields'));
  assert.ok(result.warnings.includes('endpointAdjusted'));
  assert.equal(result.enabled, undefined);
});

test('Claude links accept URL precedence, embedded credentials and deduplicated model aliases', () => {
  const result = parseCcSwitchLink(link({ app: 'claude', endpoint: 'https://relay.example.invalid', config: b64({ env: { ANTHROPIC_AUTH_TOKEN: 'config-key', ANTHROPIC_MODEL: 'claude-fixture', ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-fixture', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'small-fixture', NODE_OPTIONS: '--require untrusted' } }), opusModel: 'big-fixture' }));
  assert.equal(result.api, 'anthropic-messages');
  assert.equal(result.baseUrl, 'https://relay.example.invalid');
  assert.deepEqual(result.models, ['claude-fixture', 'small-fixture', 'big-fixture']);
  assert.equal(result.apiKey, 'dummy-key-never-send');
  assert.equal(result.NODE_OPTIONS, undefined);
});

test('Gemini and Pi formats map directly; no invented default model', () => {
  const gemini = parseCcSwitchLink(link({ app: 'gemini', config: b64({ GEMINI_MODEL: 'gemini-fixture' }) }));
  assert.equal(gemini.api, 'google-generative-ai');
  assert.equal(gemini.baseUrl, 'https://relay.example.invalid/v1beta');
  assert.deepEqual(gemini.models, ['gemini-fixture']);
  const pi = parseCcSwitchLink(link({ app: 'pi', apiFormat: 'openai_chat' }));
  assert.equal(pi.api, 'openai-completions');
  assert.deepEqual(pi.models, []);
  assert.equal(parseCcSwitchLink(link({ app: 'claude' })).models.length, 0);
});

test('raw TOML, inline tables and quoted dotted provider names are handled by a real TOML parser', () => {
  const config = `model_provider = "my.route"\nmodel = "fixture"\n[model_providers."my.route"]\nbase_url = "https://relay.example.invalid/v1"\nwire_api = "chat"\nhttp_headers = { "X-A" = "one", "X-B" = "two" }`;
  const values = { configFormat: 'toml', config: b64(config) };
  const result = parseCcSwitchLink(link(values));
  assert.equal(result.api, 'openai-completions');
  assert.deepEqual({ ...result.headers }, { 'X-A': 'one', 'X-B': 'two' });
  assert.equal(parseCcSwitchLink(link({ ...values, apiFormat: 'anthropic' })).api, 'anthropic-messages');
});

test('JSON config supplies missing endpoint and credentials, including UTF-8 and URL-safe Base64', () => {
  const p = new URL(link({ app: 'claude', name: '中文站' }));
  p.searchParams.delete('endpoint'); p.searchParams.delete('apiKey');
  p.searchParams.set('config', Buffer.from(JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://relay.example.invalid', ANTHROPIC_API_KEY: 'dummy-config-key', ANTHROPIC_MODEL: '模型' } })).toString('base64url'));
  const result = parseCcSwitchLink(String(p));
  assert.equal(result.name, '中文站');
  assert.equal(result.id, 'imported-provider');
  assert.equal(result.apiKey, 'dummy-config-key');
  assert.deepEqual(result.models, ['模型']);
});

test('multiple endpoints, local HTTP and skipped metadata are disclosed', () => {
  const result = parseCcSwitchLink(link({ endpoint: 'http://127.0.0.1:8989/v1/responses,https://other.example.invalid/v1', notes: 'ignored' }));
  assert.equal(result.baseUrl, 'http://127.0.0.1:8989/v1');
  for (const warning of ['privateEndpoint','endpointAdjusted','extraEndpoints','metadata']) assert.ok(result.warnings.includes(warning));
});

test('protocol/resource/version and duplicate/remote configuration are rejected without leaking keys', () => {
  rejects('https://example.invalid', 'link');
  rejects(link().replace('v1/', 'v2/'), 'link');
  rejects(link({ resource: 'mcp' }), 'resource');
  rejects(link({ app: 'unknown' }), 'app');
  rejects(link({ configUrl: 'https://example.invalid/config' }), 'link');
  rejects(link() + '&apiKey=dummy-key-other', 'link');
  rejects(link() + '#fragment', 'link');
  rejects(link({ apiFormat: 'constructor' }), 'protocol');
  rejects('x'.repeat(256001), 'link');
});

test('bad JSON, TOML, UTF-8 and Base64 are sanitized; config cannot supply dangerous auth modes', () => {
  for (const config of ['!', 'a', b64('{"broken"'), b64('[]'), Buffer.from([0xff]).toString('base64')]) rejects(link({ config }), 'config');
  rejects(link({ configFormat: 'toml', config: b64('model = [oops') }), 'config');
  for (const field of ['auth', 'aws', 'gateway_oauth', 'env_http_headers']) rejects(link({ configFormat: 'toml', config: b64(`model_provider="r"\n[model_providers.r]\n${field} = { command = "bad" }`) }), 'config');
});

test('unsafe endpoints, invalid keys and dangerous headers fail before any network operation', () => {
  for (const endpoint of ['file:///tmp/key', 'https://user:pass@example.invalid', 'https://example.invalid?key=x', 'https://example.invalid/#x']) rejects(link({ endpoint }), 'endpoint');
  rejects(link({ apiKey: 'bad\nkey' }), 'required');
  for (const header of ['Host', 'Proxy-Authorization', 'Content-Length']) rejects(link({ config: b64({ config: `model_provider="r"\n[model_providers.r]\nhttp_headers={"${header}"="bad"}` }) }), 'headers');
  rejects(link({ config: b64({ config: 'model_provider="r"\n[model_providers.r]\nhttp_headers={"X-A"="one", "x-a"="two"}' }) }), 'headers');
});

test('invalid usage payloads fail, separate usage credentials are disclosed but never copied', () => {
  rejects(link({ usageScript: '!' }), 'usage');
  rejects(link({ usageScript: b64('a'.repeat(65537)) }), 'usage');
  rejects(link({ usageScript: b64('({})'), usageAutoInterval: '-1' }), 'usage');
  const result = parseCcSwitchLink(link({ usageApiKey: 'different-secret', usageBaseUrl: 'https://other.example.invalid' }));
  assert.equal(result.usage, undefined);
  assert.ok(result.warnings.includes('usageExtras'));
  assert.ok(!JSON.stringify(result).includes('different-secret'));
});

test('host validates imported usage config and saves it atomically in provider document, disabled', () => {
  const usageQuery = { enabled: false, template: 'general', script: '({ request: {}, extractor() {} })', intervalMinutes: 30 };
  const value = { provider: 'fixture', baseUrl: 'https://relay.example.invalid/v1', api: 'openai-responses', mode: 'create', models: [{ id: 'fixture' }], usageQuery };
  const request = validateProviderRequest(value);
  const original = { providers: { other: { models: [{ id: 'other' }], desktopUsageQuery: { enabled: true } } } };
  const next = mergeProvider({ data: original }, request);
  assert.deepEqual(next.providers.fixture.desktopUsageQuery, usageQuery);
  assert.deepEqual(next.providers.other, original.providers.other);
  assert.throws(() => validateProviderRequest({ ...value, mode: 'update' }), /用量/);
  assert.throws(() => validateProviderRequest({ ...value, usageQuery: { ...usageQuery, enabled: true } }), /用量/);
  assert.throws(() => validateProviderRequest({ ...value, usageQuery: { ...usageQuery, accessToken: 'unreviewed' } }), /用量/);
  assert.throws(() => validateProviderRequest({ ...value, usageQuery: { ...usageQuery, intervalMinutes: -1 } }), /用量/);
  assert.throws(() => validateProviderRequest({ ...value, usageQuery: { ...usageQuery, script: 'x'.repeat(65537) } }), /用量/);
});

test('normalized imported endpoints produce the correct paths in all four real SDK adapters', async t => {
  const requests = [];
  const server = createServer((req, res) => { requests.push(req.url); res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'Local test only' } })); });
  await listenForFetch(server);
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const root = await mkdtemp(join(tmpdir(), 'pi-ccswitch-adapters-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [app, apiFormat, endpointPath, expected] of [
    ['codex', 'openai_responses', '', '/v1/responses'],
    ['pi', 'openai_chat', '/v1/chat/completions', '/v1/chat/completions'],
    ['claude', 'anthropic', '/gateway/v1', '/gateway/v1/messages?beta=true'],
    ['gemini', 'gemini_native', '/gateway', '/gateway/v1beta/models/fixture-model:streamGenerateContent?alt=sse'],
  ]) {
    const imported = parseCcSwitchLink(link({ app, apiFormat, endpoint: base + endpointPath, model: 'fixture-model' }));
    const modelsPath = join(root, `${app}.json`);
    await writeFile(modelsPath, JSON.stringify({ providers: { 'import-test': { baseUrl: imported.baseUrl, api: imported.api, apiKey: 'local-test', models: [{ id: 'fixture-model', reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 100 }] } } }));
    const credentials = { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} };
    const runtime = await ModelRuntime.create({ modelsPath, credentials, refreshOnCreate: false, allowModelNetwork: false });
    assert.equal(runtime.getError(), undefined);
    const model = runtime.getModel('import-test', 'fixture-model');
    await runtime.streamSimple(model, { messages: [{ role: 'user', content: 'local fixture', timestamp: Date.now() }] }, { maxRetries: 0, timeoutMs: 2000 }).result();
    assert.equal(requests.at(-1), expected, `${app} must not duplicate protocol paths`);
  }
});
