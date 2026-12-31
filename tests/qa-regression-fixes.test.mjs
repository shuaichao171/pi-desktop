import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { AttachmentStore } from '../packages/agent/src/attachmentStore.ts';
import { BackgroundTaskManager, isTaskProcessAlive } from '../packages/agent/src/backgroundTasks.ts';
import { CONVERSATION_RUN_ENTRY } from '../packages/agent/src/conversationRuns.ts';
import {
  getCachedDisabledModels,
  literalApiKey,
  loadModelPrefsFile,
  restoreProviderBackupFiles,
  restoreProviderBackupFilesWithRollback,
  setUsageQueryPref,
} from '../packages/agent/src/customProviders.ts';
import { SessionFileChanges } from '../packages/agent/src/fileChanges.ts';
import { DurableInputQueue } from '../packages/agent/src/inputQueue.ts';
import { McpManager } from '../packages/agent/src/mcpManager.ts';
import { createPresentTool } from '../packages/agent/src/presentFiles.ts';
import {
  runProviderUsageQuery,
  runUsageScriptQuery,
  validateBaseUrl,
  validateRequestUrl,
} from '../packages/agent/src/providerUsageQuery.ts';
import { selectMessageForkBranch } from '../packages/agent/src/sessionFork.ts';
import { createInterruptibleShellOperations } from '../packages/agent/src/shellInterrupt.ts';
import { webdavUrls, testWebdavConnection } from '../packages/desktop/src/main/cloudSync/webdav.ts';
import { hashFeatureProcessStdout, runFeatureProcessTruncated } from '../packages/desktop/src/main/gitFeatureProcess.ts';
import { createGoalWatchService } from '../packages/desktop/src/main/goalWatchService.ts';
import { searchProjectFiles, setProjectSearchRules, getProjectSearchRules } from '../packages/desktop/src/main/indexedSearch.ts';
import { startPaiPipeServer } from '../packages/desktop/src/main/paiPipe.ts';
import { acceptWebSocketUpgrade } from '../packages/desktop/src/main/remote/wsServer.ts';
import { WorkbenchService } from '../packages/desktop/src/main/workbenchService.ts';
import { createWorkspaceWatcher } from '../packages/desktop/src/main/workspaceWatcher.ts';
import { WorktreeDeliveryService } from '../packages/desktop/src/main/worktreeDelivery.ts';
import config from '../packages/desktop/electron.vite.config.ts';
import { RemoteConnectionClient } from '../packages/shared/src/remoteClient.ts';
import { translations } from '../packages/ui/src/i18n.ts';
import { searchSettings } from '../packages/ui/src/settingsSearch.ts';
import { useChatStore } from '../packages/ui/src/store.ts';
import { createDirectoryServer } from '../deploy/directory/server.mjs';
import { createSignalingServer } from '../deploy/webrtc/server.mjs';

test('restoreProviderBackupFiles removes stale auth.json and model-prefs.json when backup omits them', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-qa-backup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, 'models.json');
  const authPath = join(dir, 'auth.json');
  const prefsPath = join(dir, 'model-prefs.json');
  writeFileSync(modelsPath, JSON.stringify({ providers: {} }), 'utf8');
  writeFileSync(authPath, JSON.stringify({ openai: { type: 'api_key', key: 'stale-secret' } }), 'utf8');
  writeFileSync(prefsPath, JSON.stringify({ disabled: { openai: ['gpt-4'] }, usageQueries: {} }), 'utf8');

  await restoreProviderBackupFiles(dir, {
    modelsJson: JSON.stringify({ providers: {} }),
    authJson: null,
    modelPrefsJson: null,
  });

  assert.equal(existsSync(authPath), false, 'stale auth.json must be removed when authJson is null');
  assert.equal(existsSync(prefsPath), false, 'stale model-prefs.json must be removed when modelPrefsJson is null');
  assert.deepEqual(await loadModelPrefsFile(dir), { disabled: {}, usageQueries: {} });

  // Rollback helper restores removed files if a downstream refresh fails.
  writeFileSync(authPath, JSON.stringify({ openai: { type: 'api_key', key: 'original-key' } }), 'utf8');
  const restored = await restoreProviderBackupFilesWithRollback(dir, {
    modelsJson: JSON.stringify({ providers: {} }),
    authJson: null,
    modelPrefsJson: null,
  });
  assert.equal(existsSync(authPath), false);
  await restored.rollback();
  assert.equal(existsSync(authPath), true);
  assert.match(readFileSync(authPath, 'utf8'), /original-key/);
});

test('setUsageQueryPref preserves stored accessToken and userId when omitted and clears them on empty string', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-qa-usage-pref-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await setUsageQueryPref(dir, 'deepseek', {
    enabled: true,
    template: 'newapi',
    accessToken: 'secret-token',
    userId: '42',
    intervalMinutes: 10,
  });
  await setUsageQueryPref(dir, 'deepseek', {
    enabled: true,
    template: 'newapi',
    intervalMinutes: 30,
  });
  let prefs = await loadModelPrefsFile(dir);
  assert.equal(prefs.usageQueries.deepseek?.accessToken, 'secret-token');
  assert.equal(prefs.usageQueries.deepseek?.userId, '42');
  assert.equal(prefs.usageQueries.deepseek?.intervalMinutes, 30);

  await setUsageQueryPref(dir, 'deepseek', {
    enabled: true,
    template: 'newapi',
    accessToken: '',
  });
  prefs = await loadModelPrefsFile(dir);
  assert.equal(prefs.usageQueries.deepseek?.accessToken, '');
  assert.equal(prefs.usageQueries.deepseek?.userId, '42');
});

test('providerUsageQuery enforces HTTP(S) schemes, decodes literalApiKey escapes, rejects CLI templates, and escapes script vars safely', async (t) => {
  assert.ok(validateBaseUrl('file://localhost/etc/passwd'));
  assert.ok(validateRequestUrl('data:application/json,{"balance":1}', 'https://example.com', true));
  assert.ok(validateRequestUrl('file://localhost/secret', 'https://example.com', false));

  const dir = mkdtempSync(join(tmpdir(), 'pi-qa-usage-query-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const authPath = join(dir, 'auth.json');

  // 1) literalApiKey escapes ($$ and $!) and malformed ${...} blocks must match Pi SDK resolution.
  const rawSecret = '!sk-test$100$$end';
  writeFileSync(authPath, JSON.stringify({
    relay: { type: 'api_key', key: literalApiKey(rawSecret) },
    malformedBrace: { type: 'api_key', key: '${1$$}-${1$FOO}' },
    cliCmd: { type: 'api_key', key: '!op read op://vault/key' },
    cliEnv: { type: 'api_key', key: '${OPENAI_API_KEY}' },
  }), 'utf8');

  let receivedAuth = '';
  let fetchHandler = async (_url, init) => {
    receivedAuth = init?.headers?.Authorization ?? init?.headers?.authorization ?? '';
    return new Response(JSON.stringify({ balance: 12.5 }), { headers: { 'content-type': 'application/json' } });
  };
  t.mock.method(globalThis, 'fetch', (...args) => fetchHandler(...args));

  const entry = { baseUrl: 'https://relay.example.com', desktopUsageQuery: { enabled: true, template: 'general' } };
  const ok = await runProviderUsageQuery({ provider: 'relay', entry, authPath });
  assert.equal(ok.ok, true);
  assert.equal(receivedAuth, `Bearer ${rawSecret}`);

  const braceOk = await runProviderUsageQuery({ provider: 'malformedBrace', entry, authPath });
  assert.equal(braceOk.ok, true);
  assert.equal(receivedAuth, 'Bearer ${1$$}-${1$FOO}');

  // 2) CLI !command and ${ENV} templates must be rejected rather than sent verbatim.
  const cmdRes = await runProviderUsageQuery({ provider: 'cliCmd', entry, authPath });
  assert.equal(cmdRes.ok, false);
  assert.match(cmdRes.error ?? '', /模板/);
  const envRes = await runProviderUsageQuery({ provider: 'cliEnv', entry, authPath });
  assert.equal(envRes.ok, false);
  assert.match(envRes.error ?? '', /模板/);

  // 3) Special JS replacement patterns ($', $$, $&, quotes, backslashes, {{baseUrl}}) in accessToken must survive verbatim.
  const trickyToken = `tok-$'-$$-$&-"quote"-'single'-\\slash-{{baseUrl}}`;
  let receivedToken = '';
  fetchHandler = async (_url, init) => {
    receivedToken = init?.headers?.Authorization ?? '';
    return new Response(JSON.stringify({ success: true, data: { quota: 500000, used_quota: 0 } }), {
      headers: { 'content-type': 'application/json' },
    });
  };
  const data = await runUsageScriptQuery({
    config: { enabled: true, template: 'newapi', accessToken: trickyToken, userId: '7' },
    baseUrl: 'https://relay.example.com',
    apiKey: 'unused',
  });
  assert.equal(data[0]?.remaining, 1);
  assert.equal(receivedToken, `Bearer ${trickyToken}`);
});

test('McpManager.disposeOwner with stale ownerToken does not evict a replacement session owner', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-qa-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mcp = new McpManager(dir);
  t.after(() => mcp.dispose());
  const fakePi = () => ({
    on() {},
    registerTool() {},
    getActiveTools: () => [],
    setActiveTools() {},
  });
  const oldToken = {};
  const newToken = {};
  await mcp.extension(dir, 'shared-session-id', oldToken)(fakePi());
  await mcp.extension(dir, 'shared-session-id', newToken)(fakePi());

  // Disposing with the stale token must leave the new owner intact.
  await mcp.disposeOwner('shared-session-id', oldToken);
  const snapshot = await mcp.snapshot('shared-session-id');
  assert.ok(snapshot, 'replacement MCP owner must remain accessible after stale service teardown');

  // Disposing with the current token removes it.
  await mcp.disposeOwner('shared-session-id', newToken);
  await assert.rejects(() => mcp.snapshot('shared-session-id'), /已经关闭/);
});

test('FileCheckpoint and SessionFileChanges merge Windows case-differing edits into one reversible entry', { skip: process.platform !== 'win32' }, async (t) => {
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const root = mkdtempSync(join(tmpdir(), 'pi-qa-win-case-'));
  const cwd = join(root, 'repo');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', cwd], { windowsHide: true });

  const file = join(cwd, 'App.tsx');
  writeFileSync(file, 'v0\n', 'utf8');
  const manager = SessionManager.create(cwd, join(root, 'sessions'));
  const tracker = new SessionFileChanges(cwd, manager, () => {});
  await tracker.checkpoint.begin();

  await tracker.beforeTool('t1', 'edit', { path: 'app.tsx' });
  writeFileSync(file, 'v1\n', 'utf8');
  await tracker.afterTool('t1');

  await tracker.beforeTool('t2', 'edit', { path: 'App.tsx' });
  writeFileSync(file, 'v2\n', 'utf8');
  await tracker.afterTool('t2');

  await tracker.checkpoint.complete();
  assert.equal(tracker.snapshot().length, 1, 'case-differing paths must merge into one file change');
  const preview = await tracker.getCheckpoint();
  assert.ok(preview);
  assert.equal(preview.files.length, 1);
  assert.equal(preview.files[0].status, 'ready');
  await tracker.rewindCheckpoint({ id: preview.id, version: preview.version });
  assert.equal(readFileSync(file, 'utf8'), 'v0\n');
});

test('createInterruptibleShellOperations rejects pre-aborted signals without spawning and rejects invalid timeouts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-qa-shell-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, 'should-not-exist.txt');
  const ops = createInterruptibleShellOperations('bash', () => ({
    shell: process.execPath,
    args: ['-e'],
  }));

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    ops.exec(`require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`, dir, {
      onData() {},
      signal: controller.signal,
    }),
    /aborted/,
  );
  assert.equal(existsSync(marker), false, 'pre-aborted signal must not spawn the child process');

  for (const badTimeout of [0, -5, Number.NaN, 3_000_000]) {
    await assert.rejects(
      ops.exec('process.exit(0)', dir, { onData() {}, timeout: badTimeout }),
      /Invalid timeout/,
    );
  }
});

test('AttachmentStore tolerates transient temp files in blobs directory during put and collect', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-qa-attach-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new AttachmentStore(dir);
  writeFileSync(join(dir, 'blobs', 'transient.tmp'), 'partial', 'utf8');
  const ref = store.put(
    { cwd: dir, sessionPath: null },
    { kind: 'text', name: 'note.txt', mimeType: 'text/plain', text: 'hello' },
  );
  assert.equal(ref.name, 'note.txt');
  assert.doesNotThrow(() => store.collect(Date.now() + 1000 * 60 * 60 * 48));
});

test('WorkbenchService.validateEntryName rejects multi-dot and space-before-dot Windows reserved device names', () => {
  for (const name of ['CON.tar.gz', 'NUL.foo.txt', 'COM1.log.bak', 'LPT9.a.b', 'CONIN$', 'CONOUT$', 'COM¹.txt', 'CON .txt', 'NUL  .tar.gz', 'CONIN$ .txt', 'COM1 .txt']) {
    assert.throws(() => WorkbenchService.validateEntryName(name), /保留设备名/, `expected ${name} to be rejected`);
  }
  assert.equal(WorkbenchService.validateEntryName('console.tar.gz'), 'console.tar.gz');
});

test('development CSP keeps http: and https: in frame-src for Workbench Web Preview', () => {
  const plugin = config.renderer.plugins.find((candidate) => candidate?.name === 'development-content-security-policy');
  const html = '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; frame-src \'self\' data: http: https:;" />';
  const devHtml = plugin.transformIndexHtml(html, { filename: 'packages/desktop/src/renderer/index.html' });
  assert.match(devHtml, /frame-src 'self' data: http: https:/);
});

function makeMaskedClientFrame(opcode, payload, fin) {
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | len]);
  } else {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

test('wsServer accepts >256 legitimate kilobyte fragments while rejecting tiny-fragment floods', async () => {
  const createSocket = () => {
    const sock = new EventEmitter();
    sock.writable = true;
    sock.destroyed = false;
    sock.writableLength = 0;
    sock.remoteAddress = '127.0.0.1';
    sock.write = () => true;
    sock.end = () => { sock.writable = false; };
    sock.destroy = () => { sock.destroyed = true; sock.writable = false; };
    return sock;
  };
  const fakeReq = {
    headers: { upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
    socket: { remoteAddress: '127.0.0.1' },
  };

  // 1) 300 fragments of 2 KiB each (600 KiB total) must succeed.
  const sock1 = createSocket();
  const conn1 = acceptWebSocketUpgrade(fakeReq, sock1, Buffer.alloc(0));
  assert.ok(conn1);
  let received = null;
  conn1.onMessage((data) => { received = data; });
  const chunk = Buffer.alloc(2048, 0x61); // 'a'
  const frames = [makeMaskedClientFrame(0x1, chunk, false)];
  for (let i = 1; i < 299; i += 1) frames.push(makeMaskedClientFrame(0x0, chunk, false));
  frames.push(makeMaskedClientFrame(0x0, chunk, true));
  sock1.emit('data', Buffer.concat(frames));
  assert.equal(received?.length, 300 * 2048);
  conn1.close(1000, 'done');

  // 2) >256 empty/tiny continuation frames must still terminate with 1009.
  const sock2 = createSocket();
  const conn2 = acceptWebSocketUpgrade(fakeReq, sock2, Buffer.alloc(0));
  assert.ok(conn2);
  let closeCode = null;
  conn2.onClose((code) => { closeCode = code; });
  const flood = [makeMaskedClientFrame(0x1, Buffer.from('a'), false)];
  for (let i = 0; i < 260; i += 1) flood.push(makeMaskedClientFrame(0x0, Buffer.alloc(0), false));
  sock2.emit('data', Buffer.concat(flood));
  assert.equal(closeCode, 1009);
});

test('deploy/directory accepts >16 proxy/CDN headers without dropping Authorization or X-Real-IP', async (t) => {
  const server = createDirectoryServer({
    allowPublic: true,
    trustedProxyIps: ['127.0.0.1'],
    limits: { records: 10, connections: 20, ipRequestBurst: 1, ipRequestsPerSecond: 1 },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.shutdown());
  const { port } = server.address();
  const baseHeaders = () => {
    const headers = {};
    for (let i = 0; i < 20; i += 1) headers[`x-proxy-header-${i}`] = `val-${i}`;
    return headers;
  };
  assert.ok(server.maxHeadersCount >= 64);

  // Distinct X-Real-IP headers past header #20 must each receive their own burst slot (200, 200, then 429 on repeat).
  const r1 = await fetch(`http://127.0.0.1:${port}/healthz`, { headers: { ...baseHeaders(), 'x-real-ip': '203.0.113.10' } });
  assert.equal(r1.status, 200);
  const r2 = await fetch(`http://127.0.0.1:${port}/healthz`, { headers: { ...baseHeaders(), 'x-real-ip': '203.0.113.11' } });
  assert.equal(r2.status, 200);
  const r3 = await fetch(`http://127.0.0.1:${port}/healthz`, { headers: { ...baseHeaders(), 'x-real-ip': '203.0.113.10' } });
  assert.equal(r3.status, 429);

  // Authorization header past header #20 must reach device lookup (404 not found, NOT 401 unauthenticated).
  const authRes = await fetch(`http://127.0.0.1:${port}/v1/devices/${'a'.repeat(64)}`, {
    headers: { ...baseHeaders(), 'x-real-ip': '203.0.113.12', authorization: `Bearer ${'b'.repeat(64)}` },
  });
  assert.equal(authRes.status, 404);
});

test('deploy/webrtc signaling answers JSON ping with pong for registered hosts', async (t) => {
  const { WebSocket } = await import('ws');
  const regToken = 'reg_secret_0123456789abcdef0123456789abcdef';
  const server = createSignalingServer({
    registrationToken: regToken,
    turnSecret: 'turn_secret_fedcba9876543210fedcba9876543210',
    turnUrls: ['turn:turn.example.com:3478'],
    stunUrls: ['stun:stun.example.com:3478'],
    allowPublic: true,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/webrtc`);
  t.after(async () => {
    ws.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  const nextMessage = () => new Promise((resolve) => ws.once('message', (data) => resolve(JSON.parse(String(data)))));
  await new Promise((resolve) => ws.once('open', resolve));
  const registeredPromise = nextMessage();
  ws.send(JSON.stringify({
    type: 'host',
    room: 'a'.repeat(32),
    token: regToken,
    joinToken: 'c'.repeat(64),
  }));
  assert.equal((await registeredPromise)?.type, 'registered');
  const pongPromise = nextMessage();
  ws.send(JSON.stringify({ type: 'ping' }));
  assert.deepEqual(await pongPromise, { type: 'pong' });
});

test('RemoteConnectionClient backup probe timeout during maintainHandoff does not abort an in-flight recoverViaRelay', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10_000 });
  const flush = () => new Promise(setImmediate);
  let relayActivationResolve;
  let relayClosed = false;
  let probeReject;
  const fakeBackup = {
    route: { id: 'relay', kind: 'relay', label: 'Relay', httpBaseUrl: 'https://r.invalid', wsBaseUrl: 'wss://r.invalid', learned: false },
    closed: false,
    canActivate: true,
    socket: { readyState: 1, send() {}, close() { relayClosed = true; } },
    transport: {},
    probe: () => new Promise((_res, rej) => { probeReject = rej; }),
    activate: () => new Promise((res) => { relayActivationResolve = res; }),
    commit() {},
    close() { relayClosed = true; this.closed = true; },
  };
  const client = new RemoteConnectionClient({ fetch: async () => { throw new Error('unused'); }, createWebSocket() { throw new Error('unused'); } }, {});
  client.desired = true;
  client.env = { environmentId: 'env-1', sessionId: 's1', accessToken: 'tok', role: 'full', scopes: [], pairedOverHttps: true, routes: [] };
  client.socket = { readyState: 1, webRtcPath: 'direct', close() {} };
  client.state = {
    phase: 'connected',
    activeRoute: { id: 'rtc', kind: 'webrtc', label: 'WebRTC · P2P', httpBaseUrl: 'https://rtc.invalid', wsBaseUrl: 'wss://rtc.invalid', learned: false },
    descriptor: { environmentId: 'env-1', label: 'Desktop', protocolVersion: 1, directEndpoints: [], capabilities: { transportHandoff: 'standby-v1' } },
    error: null,
    reconnectAttempt: 0,
  };
  client.auxiliary = fakeBackup;
  client.nextHandoffAt = 0;

  const handoffPromise = client.maintainHandoff();
  await flush();
  const recoverPromise = client.recoverViaRelay(1006, 'WebRTC lost');
  await flush();
  // Backup probe now times out while recoverViaRelay is awaiting peer.activate()!
  probeReject(new Error('Standby health check timed out'));
  await handoffPromise;
  assert.equal(relayClosed, false, 'maintainHandoff probe timeout must not close the backup while recoverViaRelay owns it');
  relayActivationResolve({
    type: 'hello', environmentId: 'env-1', sessionId: 's1',
    descriptor: { environmentId: 'env-1', label: 'Desktop', protocolVersion: 1, directEndpoints: [] },
    snapshot: { sequence: 0, status: 'idle' }, role: 'full', scopes: [], pendingDialogs: [],
  });
  await recoverPromise;
  assert.equal(client.getState().phase, 'connected');
  assert.equal(client.getState().activeRoute?.kind, 'relay');
  client.disconnect();
});

test('store.selectSession still calls switchWorkspace when optimistic cwd matches target but settled host is on another workspace', async () => {
  useChatStore.setState(useChatStore.getInitialState(), true);
  const calls = [];
  const bridge = {
    getAppInfo: async () => ({ appVersion: 'test', nodeVersion: process.version, electronVersion: 'test', platform: process.platform, windowMode: 'full' }),
    getAgentSnapshot: async () => ({
      sequence: 1, status: 'idle', cwd: '/w1', sessionId: 's1', sessionPath: '/w1/s1.jsonl',
      model: 'm', modelProvider: 'p', thinkingLevel: 'off', availableThinkingLevels: ['off'],
      contextUsage: null, messages: [], activities: [], queuedCount: 0, error: null,
    }),
    onAgentEvent() { return () => {}; },
    listWorkspaces: async () => ['/w1', '/w2'],
    listConversationWorkspaces: async () => [],
    getDefaultWorkspace: async () => '/w1',
    listSessions: async (cwd) => [{ path: `${cwd}/s.jsonl`, id: 's', name: 'S', modified: new Date().toISOString(), messageCount: 1 }],
    newSession: async () => { throw new Error('transient newSession failure'); },
    switchWorkspace: async (cwd) => { calls.push(['switchWorkspace', cwd]); },
    switchSession: async (path) => { calls.push(['switchSession', path]); },
  };
  useChatStore.getState().setBridge(bridge);
  await new Promise((r) => setTimeout(r, 20));
  // Trigger a failed optimistic newSession for /w2: store.cwd becomes '/w2', while settled host stays '/w1'.
  await useChatStore.getState().newSession({ cwd: '/w2' }).catch(() => {});
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(useChatStore.getState().cwd, '/w2');

  await useChatStore.getState().selectSession('/w2', '/w2/s2.jsonl');
  assert.deepEqual(calls, [
    ['switchWorkspace', '/w2'],
    ['switchSession', '/w2/s2.jsonl'],
  ]);
  useChatStore.setState(useChatStore.getInitialState(), true);
});

test('UI i18n includes {count} in queue.readItemAttachments and defines bilingual workbenchTerminal keys', () => {
  assert.match(translations['queue.readItemAttachments']['zh-CN'], /\{count\}/);
  assert.match(translations['queue.readItemAttachments']['en-US'], /\{count\}/);
  for (const key of [
    'workbenchTerminal.title', 'workbenchTerminal.start', 'workbenchTerminal.stop',
    'workbenchTerminal.clear', 'workbenchTerminal.running', 'workbenchTerminal.exited',
    'workbenchTerminal.copySelection', 'workbenchTerminal.paste',
  ]) {
    assert.ok(translations[key]['zh-CN'], `missing zh-CN for ${key}`);
    assert.ok(translations[key]['en-US'], `missing en-US for ${key}`);
  }
});

test('restoreProviderBackupFilesWithRollback removes stale models.json when builtin-only backup sets modelsJson null and reloads cached disabled models', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-qa-builtin-backup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { custom: { baseUrl: 'https://example.com', api: 'openai-completions', models: [] } } }), 'utf8');
  writeFileSync(join(dir, 'model-prefs.json'), JSON.stringify({ disabled: { openai: ['old-disabled'] } }), 'utf8');
  await loadModelPrefsFile(dir);
  assert.deepEqual(getCachedDisabledModels(), { openai: ['old-disabled'] });

  const { summary, rollback } = await restoreProviderBackupFilesWithRollback(dir, {
    modelsJson: null,
    authJson: JSON.stringify({ openai: { type: 'api_key', key: 'k' } }),
    modelPrefsJson: JSON.stringify({ disabled: { openai: ['restored-disabled'] } }),
  });
  assert.deepEqual(summary, { providers: 0, models: 0, credentials: 1 });
  assert.equal(existsSync(join(dir, 'models.json')), false);
  assert.deepEqual(getCachedDisabledModels(), { openai: ['restored-disabled'] });

  await rollback();
  assert.equal(existsSync(join(dir, 'models.json')), true);
  assert.deepEqual(getCachedDisabledModels(), { openai: ['old-disabled'] });
});

test('webdavUrls appends trailing slash to collection dirUrl so PROPFIND avoids 301 redirects', async (t) => {
  const urls = webdavUrls({ url: 'https://dav.example.invalid/dav', username: 'u', password: 'p', remotePath: 'sub/backup.json' });
  assert.equal(urls.dirUrl, 'https://dav.example.invalid/dav/sub/');
  assert.equal(urls.fileUrl, 'https://dav.example.invalid/dav/sub/backup.json');
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    seen.push(String(url));
    return new Response(null, { status: String(url).endsWith('/') ? 207 : 404 });
  });
  const result = await testWebdavConnection({ url: 'https://dav.example.invalid/dav', username: 'u', password: 'p', remotePath: 'sub/backup.json' });
  assert.equal(result.ok, true);
  assert.equal(seen[0], 'https://dav.example.invalid/dav/sub/');
});

test('indexedSearch globMatcher is linear-time against nested ** ReDoS patterns and supports Windows backslashes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-qa-glob-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deep = join(root, 'a', 'a', 'a', 'a', 'a', 'a', 'a', 'a', 'a', 'a');
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, 'y.txt'), 'hello', 'utf8');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'app.ts'), 'export const x = 1;', 'utf8');

  const base = getProjectSearchRules(root);
  const started = Date.now();
  setProjectSearchRules(root, {
    ...base,
    include: ['src\\*.ts'],
    exclude: ['**/**/**/**/**/**/**/**/**/**/**/**x'],
  });
  const res = await searchProjectFiles(root, { query: 'app', refresh: true });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `glob matching should stay linear-time, took ${elapsed}ms`);
  assert.deepEqual(res.files.map((f) => f.path), ['src/app.ts']);
});

test('selectMessageForkBranch rejects forking a mid-turn steered reply inside an unclosed active run', () => {
  const makeRun = (id, parentId, runId, status) => ({
    type: 'custom', id, parentId, timestamp: '2026-12-28T00:00:00.000Z',
    customType: CONVERSATION_RUN_ENTRY, data: { version: 1, run: { id: runId, startedAt: 1000, finishedAt: status === 'running' ? null : 2000, status } },
  });
  const makeMsg = (id, parentId, message) => ({ type: 'message', id, parentId, timestamp: '2026-12-28T00:00:00.000Z', message });
  const activeBranch = [
    makeRun('r1s', null, 'run-1', 'running'),
    makeMsg('u1', 'r1s', { role: 'user', content: 'Turn 1', timestamp: 1001 }),
    makeMsg('a1', 'u1', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done 1' }], timestamp: 1002 }),
    makeRun('r1e', 'a1', 'run-1', 'completed'),
    makeRun('r2s', 'r1e', 'run-2', 'running'),
    makeMsg('u2', 'r2s', { role: 'user', content: 'Turn 2', timestamp: 2001 }),
    makeMsg('a2_split', 'u2', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Partial before steer' }], timestamp: 2002 }),
    makeMsg('u2_steer', 'a2_split', { role: 'user', content: 'Steer note', timestamp: 2003 }),
  ];
  assert.throws(
    () => selectMessageForkBranch(activeBranch, activeBranch.slice(0, 7), 'a2_split'),
    /当前回答尚未完成/,
  );
});

test('present tool accepts canonical realpath inside a symlinked/junctioned workspace and still rejects outside paths', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-qa-present-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const targetDir = join(root, 'real-workspace');
  const aliasDir = join(root, 'alias-workspace');
  const outsideFile = join(root, 'outside.txt');
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(targetDir, 'report.txt'), 'ok', 'utf8');
  writeFileSync(outsideFile, 'secret', 'utf8');
  symlinkSync(targetDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');

  const tool = createPresentTool();
  const result = await tool.execute('call-1', { files: [{ path: join(targetDir, 'report.txt') }] }, undefined, undefined, { cwd: aliasDir });
  assert.deepEqual(result.details.presentedFiles, [{ path: 'report.txt' }]);
  await assert.rejects(
    tool.execute('call-2', { files: [{ path: outsideFile }] }, undefined, undefined, { cwd: aliasDir }),
    /当前对话目录内/,
  );
});

test('paiPipe rejects oversized requests even when terminated by newline in a single chunk', async (t) => {
  if (process.platform !== 'win32') return;
  let handled = 0;
  const pipeName = `pi-qa-pipe-${process.pid}-${Date.now()}`;
  const server = startPaiPipeServer({
    pipeName,
    async handle() { handled += 1; },
  });
  t.after(() => server.stop());
  await new Promise((resolve) => setTimeout(resolve, 100));

  const response = await new Promise((resolve, reject) => {
    const client = createConnection(`\\\\.\\pipe\\${pipeName}`);
    let out = '';
    client.setEncoding('utf8');
    client.on('data', (chunk) => { out += chunk; });
    client.on('end', () => resolve(out.trim()));
    client.on('error', reject);
    client.on('connect', () => {
      const payload = JSON.stringify({ cwd: 'C:\\' + 'a'.repeat(9000) }) + '\n';
      client.write(payload);
    });
  });
  assert.equal(handled, 0);
  assert.deepEqual(JSON.parse(response), { ok: false, error: 'request too large' });
});

test('goalWatchService preserves first ledger line at exact 64KiB+1 boundary and releases watchers on unwatch', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-qa-goal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const goalsDir = join(root, '.pi', 'goals');
  mkdirSync(goalsDir, { recursive: true });
  const first = JSON.stringify({ type: 'first_event' });
  const second = JSON.stringify({ type: 'second_event', pad: 'x'.repeat(64 * 1024 + 1 - first.length - 1 - '{"type":"second_event","pad":""}'.length) });
  const content = `${first}\n${second}`;
  assert.equal(Buffer.byteLength(content, 'utf8'), 64 * 1024 + 1);
  writeFileSync(join(goalsDir, 'goal_events.jsonl'), content, 'utf8');

  const service = createGoalWatchService({ onChanged() {} });
  t.after(() => service.dispose());
  const snap = await service.snapshot(root);
  assert.deepEqual(snap.recentEvents.map((e) => e.type), ['second_event', 'first_event']);
  service.unwatch(root);
  // Deleting directory on Windows verifies no lingering FSWatcher holds it open.
  rmSync(root, { recursive: true, force: true });
  assert.equal(existsSync(root), false);
});

test('backgroundTasks rejects same-boot reused PID via processStartedAt and refuses to kill it in stop()', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-qa-bg-pid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const staleRecord = {
    taskId: 'bg-reused',
    sessionId: 'sess-pid',
    command: 'echo old',
    cwd: dir,
    pid: process.pid,
    logFile: join(dir, '.pi-desktop-background-tasks', 'bg-reused.log'),
    startedAt: Date.now() - 5000,
    processStartedAt: Date.now() - 120_000, // mismatched OS creation time for current process
    status: 'running',
  };
  assert.equal(isTaskProcessAlive(staleRecord), false);

  const registryDir = join(dir, '.pi-desktop-background-tasks');
  mkdirSync(registryDir, { recursive: true });
  writeFileSync(join(registryDir, 'sess-pid.json'), JSON.stringify([staleRecord]), 'utf8');
  const manager = new BackgroundTaskManager({ adoptPollMs: 50 });
  t.after(() => manager.clear());
  manager.adopt('sess-pid', dir);
  const deadline = Date.now() + 10_000;
  while (manager.runningCount('sess-pid') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  const [adopted] = manager.currentRecords('sess-pid');
  assert.equal(adopted.status, 'completed');
  assert.equal(adopted.exitedOffline, true);
  assert.equal(manager.stop('bg-reused', 'sess-pid'), false);
});

test('DurableInputQueue requeues untouched messages before beforeResume/runResumed failure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-qa-queue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const makeQueue = () => {
    const q = {
      messages: [],
      enqueue(m) { q.messages.push(m); },
      drain() { const copy = [...q.messages]; q.messages = []; return copy; },
      clear() { q.messages = []; },
      peek() { return [...q.messages]; },
      hasItems() { return q.messages.length > 0; },
    };
    return q;
  };
  const port = {
    isIdle: true,
    agent: { steeringQueue: makeQueue(), followUpQueue: makeQueue() },
    _steeringMessages: [],
    _followUpMessages: [],
    _emitQueueUpdate() {},
    _startRun: async () => {},
  };
  const storage = new AttachmentStore(join(dir, 'attachments'));
  let calls = 0;
  const queue = new DurableInputQueue(port, { cwd: dir, sessionId: 'q1', sessionPath: join(dir, 'q1.jsonl') }, join(dir, 'queues'), storage, {
    currentInput: () => undefined,
    preview: (m) => ({ text: typeof m.content === 'string' ? m.content : m.content[0].text, attachments: [] }),
    changed() {},
    error() {},
    resume() {},
    beforeResume: () => { if (++calls === 1) throw new Error('当前模型不支持图片'); },
    runResumed: async () => false,
  });
  t.after(() => queue.dispose());

  const m1 = { role: 'user', content: [{ type: 'text', text: 'first-failing' }] };
  const m2 = { role: 'user', content: [{ type: 'text', text: 'second-valid' }] };
  port.agent.followUpQueue.enqueue(m1);
  port.agent.followUpQueue.enqueue(m2);

  await assert.rejects(queue.resumeIdle(), /不支持图片/);
  const items = queue.snapshot().items;
  assert.equal(items.find((i) => i.text === 'first-failing')?.state, 'recovered');
  assert.equal(items.find((i) => i.text === 'second-valid')?.state, 'accepted');
  assert.equal(port.agent.followUpQueue.messages.length, 1);
});

test('WorktreeDeliveryService handles non-ENOENT sessionPath errors, checks 1000-entry limit before git add, and omits ephemeral flags on save', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-qa-wt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const blockerFile = join(dir, 'not-a-dir');
  writeFileSync(blockerFile, 'file', 'utf8');
  const wtCwd = join(dir, 'wt-1');
  mkdirSync(wtCwd);
  writeFileSync(join(dir, 'worktrees.json'), JSON.stringify([
    { id: 'w1', project: dir, cwd: wtCwd, branch: 'b1', ref: 'HEAD', commit: 'abc', createdAt: '2026-01-01T00:00:00Z', sessionPath: join(blockerFile, 'child.jsonl') },
  ]), 'utf8');

  let gitCalls = 0;
  const service = new WorktreeDeliveryService(() => wtCwd, dir, async () => { gitCalls += 1; return { stdout: '', stderr: '' }; });
  const listed = await service.listWorktrees();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionMissing, true);

  await service.bindWorktree({ id: 'w1', sessionPath: join(dir, 'bound.jsonl') });
  const saved = JSON.parse(readFileSync(join(dir, 'worktrees.json'), 'utf8'));
  assert.equal('missing' in saved[0], false);
  assert.equal('sessionMissing' in saved[0], false);

  const thousand = Array.from({ length: 1000 }, (_, i) => ({ id: `w-${i}`, project: dir, cwd: wtCwd, branch: `b-${i}`, ref: 'HEAD', commit: 'abc', createdAt: '2026-01-01T00:00:00Z' }));
  writeFileSync(join(dir, 'worktrees.json'), JSON.stringify(thousand), 'utf8');
  await assert.rejects(service.createWorktree({ cwd: wtCwd, ref: 'HEAD', branch: 'overflow' }), /达到上限/);
  assert.equal(gitCalls, 0, 'git worktree add must not run when 1000-entry limit is already reached');
});

test('createWorkspaceWatcher watches external gitdir and commondir for Git worktrees', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-qa-wt-watch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktreeDir = join(root, 'wt');
  const commonGitDir = join(root, 'main-git');
  const wtGitDir = join(commonGitDir, 'worktrees', 'wt');
  mkdirSync(worktreeDir, { recursive: true });
  mkdirSync(join(commonGitDir, 'refs', 'heads'), { recursive: true });
  mkdirSync(wtGitDir, { recursive: true });
  writeFileSync(join(worktreeDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');
  writeFileSync(join(wtGitDir, 'commondir'), '../..\n', 'utf8');

  const events = [];
  const watcher = createWorkspaceWatcher((event) => events.push(event));
  t.after(() => watcher.stop());
  watcher.watch(worktreeDir);
  await new Promise((resolve) => setTimeout(resolve, 100));
  writeFileSync(join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat\n', 'utf8');
  const deadline = Date.now() + 4000;
  while (!events.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(events.some((e) => e.git === true && e.files === false), `expected git-only event from worktree gitdir, got ${JSON.stringify(events)}`);
});

test('runFeatureProcessTruncated strips incomplete multi-byte UTF-8 tails and hashFeatureProcessStdout hashes streams cleanly', async () => {
  const truncated = await runFeatureProcessTruncated(process.execPath, ['-e', 'process.stdout.write("A".repeat(200000))'], { maxBytes: 1024 });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.stdout.length, 1024);

  const utf8Truncated = await runFeatureProcessTruncated(process.execPath, ['-e', 'process.stdout.write("中".repeat(100))'], { maxBytes: 10 });
  assert.equal(utf8Truncated.truncated, true);
  assert.equal(utf8Truncated.stdout, '中中中');
  assert.equal(utf8Truncated.stdout.includes('\uFFFD'), false);

  const hash1 = await hashFeatureProcessStdout(process.execPath, ['-e', 'process.stdout.write("hello world")']);
  const hash2 = await hashFeatureProcessStdout(process.execPath, ['-e', 'process.stdout.write("hello world!")']);
  assert.equal(hash1.length, 64);
  assert.notEqual(hash1, hash2);
});

test('DurableInputQueue prevents concurrent double-drain re-entrancy when resumeIdle is invoked concurrently', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-qa-queue-reentry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const makeQueue = () => {
    const q = {
      messages: [],
      enqueue(m) { q.messages.push(m); },
      drain() { const copy = [...q.messages]; q.messages = []; return copy; },
      clear() { q.messages = []; },
      peek() { return [...q.messages]; },
      hasItems() { return q.messages.length > 0; },
    };
    return q;
  };
  let started = 0;
  let releaseStart;
  const port = {
    isIdle: true,
    agent: { steeringQueue: makeQueue(), followUpQueue: makeQueue() },
    _steeringMessages: [],
    _followUpMessages: [],
    _emitQueueUpdate() {},
    _startRun: async () => {
      started += 1;
      await new Promise((resolve) => { releaseStart = resolve; });
    },
  };
  const storage = new AttachmentStore(join(dir, 'attachments'));
  const queue = new DurableInputQueue(port, { cwd: dir, sessionId: 'q2', sessionPath: join(dir, 'q2.jsonl') }, join(dir, 'queues'), storage, {
    currentInput: () => undefined,
    preview: (m) => ({ text: m.content[0].text, attachments: [] }),
    changed() {},
    error() {},
    resume() {},
    runResumed: () => false,
  });
  t.after(() => queue.dispose());

  port.agent.followUpQueue.enqueue({ role: 'user', content: [{ type: 'text', text: 'first' }] });
  port.agent.followUpQueue.enqueue({ role: 'user', content: [{ type: 'text', text: 'second' }] });

  const p1 = queue.resumeIdle();
  const p2 = queue.resumeIdle();
  releaseStart();
  await Promise.all([p1, p2]);
  assert.equal(started, 1);
  assert.equal(queue.snapshot().items.find((i) => i.text === 'second')?.state, 'accepted');
});

test('searchSettings hides conversationStorage in paiMode', () => {
  const tFn = (key) => translations[key]?.['zh-CN'] ?? key;
  const inMain = searchSettings('新对话保存位置', tFn, ['general'], { paiMode: false, windows: true, desktopSettings: true });
  const inPai = searchSettings('新对话保存位置', tFn, ['general'], { paiMode: true, windows: true, desktopSettings: true });
  assert.ok(inMain.some((entry) => entry.selector === '[data-setting="conversation-storage"]'));
  assert.equal(inPai.some((entry) => entry.selector === '[data-setting="conversation-storage"]'), false);
});

test('workspace opener capsule in conversation header never shrinks under a long title', () => {
  const css = readFileSync(join(process.cwd(), 'packages/ui/src/styles.css'), 'utf8');
  const rule = /\.pd-workspace-open-wrap\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, 'expected .pd-workspace-open-wrap CSS rule');
  assert.match(rule[1], /flex:\s*0\s+0\s+auto\b/, 'capsule wrapper must set flex-shrink: 0 so a long sibling title cannot crush it');
  assert.match(rule[1], /max-width:\s*40%/, 'capsule wrapper retains max-width cap for long project names');
});
