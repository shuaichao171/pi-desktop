import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { listenForFetch } from './fixtures/loopback-http.mjs';
import { McpManager, mcpToolName } from '../packages/agent/src/mcpManager.ts';

const fixturePath = fileURLToPath(new URL('./fixtures/mcp/stdio-server.mjs', import.meta.url));
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pi-mcp-')), cwd = join(root, 'workspace'), agentDir = join(root, 'agent');
  await mkdir(cwd); await mkdir(agentDir);
  const manager = new McpManager(agentDir), value = { root, cwd, agentDir, manager };
  t.after(async () => { await value.beforeCleanup?.(); await manager.dispose(); await rm(root, { recursive: true, force: true }); });
  return value;
}
async function owner(manager, cwd, sessionId, trusted = true) {
  const handlers = new Map(), tools = new Map(); let active = ['read', 'bash'];
  const pi = { on: (event, callback) => handlers.set(event, callback), registerTool: definition => tools.set(definition.name, definition),
    getAllTools: () => [...tools.values()], getActiveTools: () => active, setActiveTools: values => { active = values; } };
  await manager.extension(cwd, sessionId)(pi); await handlers.get('session_start')({}, { isProjectTrusted: () => trusted });
  return { pi, tools, active: () => active, invoke: (name, args, signal) => tools.get(name).execute('call', args, signal, undefined, { isProjectTrusted: () => trusted }) };
}
function config(id, args = []) { return { id, name: `Server ${id}`, enabled: true, transport: 'stdio', command: process.execPath, args: [fixturePath, ...args], requestTimeoutMs: 1500 }; }
function target(f, id, scope = 'user', sessionId = 'session-one') { return { cwd: f.cwd, sessionId, scope, id }; }
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

for (const [reason, fields, expected] of [
  ['blank display names', { name: '   ' }, /配置无效/],
  ['overlong encoded URLs', { transport: 'http', url: 'https://example.invalid/' + '路'.repeat(500) }, /HTTP 地址无效/],
  ['sparse argument arrays', { args: new Array(1) }, /参数无效/],
]) test(`MCP rejects ${reason} without making an existing file unreadable`, async t => {
  const f = await fixture(t);
  await owner(f.manager, f.cwd, 'session-one');
  const request = target(f, 'kept'), server = config('kept');
  await f.manager.save({ ...request, config: server });
  const path = join(f.agentDir, 'mcp-servers.json'), before = await readFile(path);
  await assert.rejects(f.manager.save({ ...request, config: { ...server, ...fields } }), expected);
  assert.equal((await readFile(path)).equals(before), true, 'invalid data must be rejected before replacing the file');
  assert.equal((await f.manager.snapshot(request.sessionId)).servers[0].name, server.name);
});

test('MCP enforces the read limit on the actual serialized bytes, including after removal', async t => {
  const f = await fixture(t);
  await owner(f.manager, f.cwd, 'session-one');
  const request = target(f, 'large'), max = 512 * 1024;
  const path = join(f.agentDir, 'mcp-servers.json');
  const server = { ...config('large'), args: [...Array(63).fill('x'.repeat(8192)), ''] };
  const value = { version: 1, servers: [server] };
  server.args[63] = 'y'.repeat(max - Buffer.byteLength(JSON.stringify(value)) - 16);
  assert.ok(Buffer.byteLength(JSON.stringify(value, null, 2)) > max);
  const saved = await f.manager.save({ ...request, config: server });
  assert.deepEqual(saved.servers[0].args, server.args);
  assert.ok((await readFile(path)).length <= max);
  await f.manager.remove(target(f, 'absent'));
  const before = await readFile(path);
  await assert.rejects(f.manager.save({ ...target(f, 'extra'), config: config('extra') }), /512 KiB/);
  assert.deepEqual(await readFile(path), before);
});

for (const action of ['save', 'remove']) test(`an MCP ${action} cannot commit after the original session has been reloaded`, async t => {
  const f = await fixture(t);
  const request = target(f, 'kept', 'project');
  await owner(f.manager, f.cwd, request.sessionId);
  await f.manager.save({ ...request, config: config(request.id) });
  const path = join(f.cwd, '.pi', 'mcp-servers.json');
  const before = await readFile(path);
  const read = Promise.withResolvers(), resume = Promise.withResolvers();
  const configs = f.manager.configs.bind(f.manager);
  t.mock.method(f.manager, 'configs', async (session, scope) => {
    const list = await configs(session, scope);
    if (scope === request.scope) { read.resolve(); await resume.promise; }
    return list;
  });
  const pending = action === 'save'
    ? f.manager.save({ ...request, config: { ...config(request.id), name: 'Stale edit' } })
    : f.manager.remove(request);
  await read.promise;
  // Reloading can replace the owner without changing its workspace or session ID.
  try { await owner(f.manager, f.cwd, request.sessionId); }
  finally { resume.resolve(); }
  await assert.rejects(pending, /会话/);
  assert.deepEqual(await readFile(path), before);
  const next = await f.manager.save({ ...request, config: { ...config(request.id), name: 'Current edit' } });
  assert.equal(next.servers[0].name, 'Current edit');
});

test('failed MCP tests release their temporary connections', async t => {
  const f = await fixture(t);
  await owner(f.manager, f.cwd, 'session-one');
  const request = target(f, 'missing');
  await f.manager.save({ ...request, config: { ...config('missing'), command: join(f.root, 'missing-executable') } });
  await assert.rejects(f.manager.test(request), /MCP/);
  const state = f.manager.owners.get(request.sessionId);
  assert.equal(state.operations.size, 0);
  assert.equal(state.connections.size, 0);
});

test('a late MCP call failure cannot overwrite a disconnect or a replacement connection', async t => {
  const f = await fixture(t), first = await owner(f.manager, f.cwd, 'session-one');
  const request = target(f, 'echo');
  await f.manager.save({ ...request, config: config('echo') });
  for (const reconnect of [false, true]) {
    const snapshot = await f.manager.connect(request);
    const tool = snapshot.servers[0].tools[0].registeredName;
    const pending = Promise.withResolvers();
    f.manager.owners.get(request.sessionId).connections.get('user:echo').client.callTool = () => pending.promise;
    const result = first.invoke(tool, { text: 'slow' });
    await f.manager.disconnect(request);
    if (reconnect) await f.manager.connect(request);
    pending.reject(new Error('old call ended'));
    await assert.rejects(result, /MCP/);
    const [current] = (await f.manager.snapshot(request.sessionId)).servers;
    assert.equal(current.status, reconnect ? 'connected' : 'disconnected');
    assert.equal(current.error, undefined);
    assert.equal(current.tools.length, reconnect ? 1 : 0);
  }
});

test('an MCP server closing during final validation is not published as connected', async t => {
  const f = await fixture(t), first = await owner(f.manager, f.cwd, 'session-one');
  const request = target(f, 'echo');
  await f.manager.save({ ...request, config: config('echo') });
  const configs = f.manager.configs.bind(f.manager);
  let closed = false;
  t.mock.method(f.manager, 'configs', async (session, scope) => {
    const result = await configs(session, scope);
    const pending = session.connections.get('user:echo');
    if (!closed && pending) {
      closed = true;
      await pending.client.close();
    }
    return result;
  });
  await assert.rejects(f.manager.connect(request), /关闭/);
  assert.equal(closed, true);
  assert.equal((await f.manager.snapshot(request.sessionId)).servers[0].status, 'error');
  assert.equal(first.tools.size, 0);
  assert.deepEqual(first.active(), ['read', 'bash']);
});

test('MCP discovery cannot deactivate another extension tool with the same registered name', async t => {
  const f = await fixture(t), first = await owner(f.manager, f.cwd, 'session-one');
  const request = target(f, 'echo'), conflict = mcpToolName('user', 'echo', 'echo.test');
  first.tools.set(conflict, { name: conflict });
  first.pi.setActiveTools(['read', conflict]);
  await f.manager.save({ ...request, config: config('echo') });
  await assert.rejects(f.manager.connect(request), /冲突/);
  assert.deepEqual(first.active(), ['read', conflict]);
});

test('stdio tools register into a specific session, calls execute, disable/disconnect prevent calls and owned processes exit', async t => {
  const f = await fixture(t), first = await owner(f.manager, f.cwd, 'session-one'), second = await owner(f.manager, f.cwd, 'session-two');
  const pidPath = join(f.root, 'pid.json'), server = config('echo', ['tree', pidPath]);
  await f.manager.save({ ...target(f, 'echo'), config: server });
  assert.equal(first.tools.size, 0); assert.equal((await f.manager.snapshot('session-one')).servers[0].status, 'disconnected');
  const connected = await f.manager.connect(target(f, 'echo')), tool = connected.servers[0].tools[0].registeredName;
  assert.ok(first.active().includes(tool)); assert.equal(second.tools.size, 0);
  assert.match((await first.invoke(tool, { text: 'hello' })).content[0].text, /echo:hello/);
  const { pid, child } = JSON.parse(await readFile(pidPath, 'utf8')); assert.ok(alive(pid)); assert.ok(alive(child));
  await f.manager.disconnect(target(f, 'echo'));
  assert.ok(!first.active().includes(tool)); await assert.rejects(first.invoke(tool, { text: 'later' }), /断开/);
  assert.equal(alive(pid), false); assert.equal(alive(child), false);
  await f.manager.connect(target(f, 'echo'));
  await f.manager.save({ ...target(f, 'echo'), config: { ...server, enabled: false } });
  await assert.rejects(first.invoke(tool, { text: 'disabled' }), /断开/);
  await assert.rejects(f.manager.connect(target(f, 'echo')), /禁用/);
});

test('manual tests do not register tools; trust, workspace ownership, name collision and timeout failures are isolated', async t => {
  const f = await fixture(t), first = await owner(f.manager, f.cwd, 'session-one', false);
  await assert.rejects(f.manager.save({ ...target(f, 'untrusted', 'project'), config: config('untrusted') }), /尚未受信任/);
  await f.manager.save({ ...target(f, 'test'), config: config('test') });
  const result = await f.manager.test(target(f, 'test')); assert.equal(result.tools.length, 1); assert.equal(first.tools.size, 0);
  await assert.rejects(f.manager.connect({ ...target(f, 'test'), cwd: f.root }), /不属于/);
  const conflict = mcpToolName('user', 'test', 'echo.test'); first.tools.set(conflict, { name: conflict });
  await assert.rejects(f.manager.connect(target(f, 'test')), /冲突/); assert.deepEqual(first.active(), ['read', 'bash']);
  await f.manager.save({ ...target(f, 'hang'), config: config('hang', ['hang']) });
  const started = Date.now(); await assert.rejects(f.manager.connect(target(f, 'hang')), /MCP/);
  assert.ok(Date.now() - started < 7000); assert.equal((await f.manager.snapshot('session-one')).servers.find(server => server.id === 'hang').status, 'error');
  assert.deepEqual(first.active(), ['read', 'bash']);
});

test('HTTP transport discovers and invokes real tools with credential references and cancellation', async t => {
  const f = await fixture(t), first = await owner(f.manager, f.cwd, 'session-one');
  let authorized = false;
  const http = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(405).end(); return; }
    let body = ''; for await (const chunk of request) body += chunk;
    const rpc = JSON.parse(body);
    authorized ||= request.headers.authorization === 'Bearer fixture-value';
    if (!('id' in rpc)) { response.writeHead(202).end(); return; }
    let result;
    if (rpc.method === 'initialize') result = { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'http-fixture', version: '1' } };
    else if (rpc.method === 'tools/list') result = { tools: [{ name: 'sum', description: 'Sum', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] } }] };
    else result = { content: [{ type: 'text', text: String(rpc.params.arguments.a + rpc.params.arguments.b) }] };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  });
  await listenForFetch(http);
  t.after(async () => { await f.manager.dispose(); await new Promise(resolve => http.close(resolve)); delete process.env.PI_MCP_FIXTURE_AUTH; });
  process.env.PI_MCP_FIXTURE_AUTH = 'Bearer fixture-value';
  const server = { id: 'http', name: 'HTTP fixture', enabled: true, transport: 'http', url: `http://127.0.0.1:${http.address().port}/mcp`, headers: { Authorization: 'PI_MCP_FIXTURE_AUTH' }, requestTimeoutMs: 1500 };
  await f.manager.save({ ...target(f, 'http'), config: server });
  const snapshot = await f.manager.connect(target(f, 'http')), tool = snapshot.servers[0].tools[0].registeredName;
  assert.equal((await first.invoke(tool, { a: 7, b: 4 })).content[0].text, '11'); assert.equal(authorized, true);
  assert.doesNotMatch(JSON.stringify(snapshot), /fixture-value/); assert.doesNotMatch(await readFile(join(f.agentDir, 'mcp-servers.json'), 'utf8'), /fixture-value/);
  const signal = AbortSignal.abort(); await assert.rejects(first.invoke(tool, { a: 1, b: 2 }, signal), /MCP/);
});

test('disconnect cancels a pending handshake and disposal closes a connected session', async t => {
  const f = await fixture(t); await owner(f.manager, f.cwd, 'session-one');
  const pidPath = join(f.root, 'hang-pid.json');
  await f.manager.save({ ...target(f, 'hang'), config: { ...config('hang', ['hang', pidPath]), requestTimeoutMs: 10_000 } });
  const connecting = f.manager.connect(target(f, 'hang'));
  let pid;
  for (let attempt = 0; attempt < 50; attempt++) { try { pid = JSON.parse(await readFile(pidPath, 'utf8')).pid; break; } catch { await new Promise(resolve => setTimeout(resolve, 10)); } }
  assert.ok(pid);
  const started = Date.now(); await f.manager.disconnect(target(f, 'hang')); await connecting;
  assert.ok(Date.now() - started < 3000); assert.equal(alive(pid), false); assert.equal((await f.manager.snapshot('session-one')).servers[0].status, 'disconnected');
  await f.manager.save({ ...target(f, 'echo'), config: config('echo', ['normal', pidPath]) });
  await f.manager.connect(target(f, 'echo')); pid = JSON.parse(await readFile(pidPath, 'utf8')).pid;
  await f.manager.disposeOwner('session-one'); assert.equal(alive(pid), false); await assert.rejects(f.manager.snapshot('session-one'), /关闭/);
});

test('the real Pi SDK session exposes and executes the MCP adapter and workspace switches cannot inherit it', async t => {
  const f = await fixture(t), previousDirectory = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = f.agentDir;
  const { AgentService } = await import('../packages/agent/src/index.ts');
  const service = new AgentService();
  f.beforeCleanup = async () => { await service.dispose(); if (previousDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDirectory; };
  await service.init({ cwd: f.cwd });
  const initial = await service.getMcpSnapshot(), request = { cwd: f.cwd, sessionId: initial.sessionId, scope: 'user', id: 'sdk-echo' };
  await service.saveMcpServer({ ...request, config: config('sdk-echo') });
  const connected = await service.connectMcpServer(request), toolName = connected.servers[0].tools[0].registeredName;
  const session = service.active.runtime.session;
  assert.ok(session.getActiveToolNames().includes(toolName));
  const tool = session.agent.state.tools.find(value => value.name === toolName);
  assert.ok(tool, 'the MCP tool must be installed in Pi agent state, not just UI metadata');
  assert.match((await tool.execute('sdk-call', { text: 'through-pi' })).content[0].text, /echo:through-pi/);
  const secondCwd = join(f.root, 'second-project'); await mkdir(secondCwd); await service.switchWorkspace(secondCwd);
  assert.ok(!service.active.runtime.session.getActiveToolNames().includes(toolName));
  await assert.rejects(async () => service.connectMcpServer(request), /所属会话已改变/);
  assert.equal((await service.getMcpSnapshot()).servers[0].status, 'disconnected');
});

test('snapshot lists CLI mcp.json servers read-only, tolerates malformed files and trust gates project scope', async t => {
  const f = await fixture(t);
  await writeFile(join(f.agentDir, 'mcp.json'), JSON.stringify({ mcpServers: {
    rea: { command: 'npx', args: ['-y', 'rea-agents@latest', 'mcp'], env: { REA_ANALYSIS_PROVIDER: 'ida' }, timeout: 600, description: 'Reverse engineering' },
    docs: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer token' } },
    off: { command: 'tool', enabled: false },
    unrecognized: { unknown: true }
  } }));
  await mkdir(join(f.cwd, '.pi'), { recursive: true });
  await writeFile(join(f.cwd, '.pi', 'mcp.json'), '{ broken');
  const trusted = await owner(f.manager, f.cwd, 'session-one');
  const snap = await f.manager.snapshot('session-one');
  assert.deepEqual(snap.cliServers.map(server => server.name), ['rea', 'docs', 'off']);
  assert.deepEqual(snap.cliServers.map(server => server.scope), ['user', 'user', 'user']);
  assert.equal(snap.cliServers[0].transport, 'stdio'); assert.ok(snap.cliServers[0].enabled); assert.equal(snap.cliServers[0].timeoutSeconds, 600);
  assert.equal(snap.cliServers[0].sourcePath, join(f.agentDir, 'mcp.json'));
  assert.equal(snap.cliServers[1].transport, 'http'); assert.equal(snap.cliServers[1].url, 'https://example.com/mcp');
  assert.equal(snap.cliServers[2].enabled, false);
  assert.equal(snap.servers.length, 0); assert.equal(trusted.tools.size, 0);
  await writeFile(join(f.cwd, '.pi', 'mcp.json'), JSON.stringify({ mcpServers: { local: { command: 'helper' } } }));
  assert.equal((await f.manager.snapshot('session-one')).cliServers.filter(server => server.scope === 'project').length, 1);
  const untrusted = await owner(f.manager, f.cwd, 'session-two', false);
  assert.equal((await f.manager.snapshot('session-two')).cliServers.filter(server => server.scope === 'project').length, 0);
  assert.equal(untrusted.tools.size, 0);
});
