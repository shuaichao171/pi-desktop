import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { McpManager } from '../packages/agent/src/mcpManager.ts';

const fixturePath = fileURLToPath(new URL('./fixtures/mcp/stdio-server.mjs', import.meta.url));

for (const action of ['disconnect', 'disable', 'dispose', 'reconnect']) {
  test(`MCP ${action} during final config validation cannot reactivate stale tools`, { timeout: 10_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'pi-mcp-connect-race-'));
    const cwd = join(root, 'workspace');
    await mkdir(cwd);
    const manager = new McpManager(join(root, 'agent'));
    const handlers = new Map(), tools = new Map();
    let active = ['read'];
    await manager.extension(cwd, 'session')({
      on: (event, callback) => handlers.set(event, callback),
      registerTool: definition => tools.set(definition.name, definition),
      getAllTools: () => [...tools.values()],
      getActiveTools: () => active,
      setActiveTools: names => { active = names; },
    });
    await handlers.get('session_start')({}, { isProjectTrusted: () => true });
    const target = { cwd, sessionId: 'session', scope: 'user', id: 'echo' };
    const config = { id: 'echo', name: 'Echo', enabled: true, transport: 'stdio', command: process.execPath, args: [fixturePath], requestTimeoutMs: 3000 };
    await manager.save({ ...target, config });

    const paused = Promise.withResolvers(), resume = Promise.withResolvers();
    const configs = manager.configs.bind(manager);
    let reads = 0;
    manager.configs = async (...args) => {
      const result = await configs(...args);
      if (args[1] === 'user' && ++reads === 2) {
        paused.resolve();
        await resume.promise;
      }
      return result;
    };
    t.after(async () => { resume.resolve(); await manager.dispose(); await rm(root, { recursive: true, force: true }); });
    // Pause after the final configuration has been read, before connect commits.
    const connecting = manager.connect(target);
    const outcome = connecting.then(value => ({ value }), error => ({ error }));
    await paused.promise;
    let disposing, retry;
    if (action === 'dispose') disposing = manager.disposeOwner('session');
    else if (action === 'disable') await manager.save({ ...target, config: { ...config, enabled: false } });
    else {
      await manager.disconnect(target);
      if (action === 'reconnect') retry = manager.connect(target);
    }
    resume.resolve();
    const result = await outcome;
    await disposing;

    if (retry) {
      const [server] = (await retry).servers;
      assert.equal(server.status, 'connected', 'a new explicit connect must not join the cancelled operation');
      assert.equal(server.tools.length, 1);
      assert.deepEqual(active, ['read', server.tools[0].registeredName]);
      return;
    }
    assert.equal(tools.size, 0, 'cancelled connections must not register stale tool definitions');
    assert.deepEqual(active, ['read']);
    if (action !== 'dispose') {
      assert.equal(result.error, undefined);
      assert.equal((await manager.snapshot('session')).servers[0].status, 'disconnected');
    }
  });
}
