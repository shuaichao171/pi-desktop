import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compilePanel } from './helpers/settings-panel.mjs';

const mount = compilePanel('McpSettingsPanel');
const flush = () => new Promise(resolve => setImmediate(resolve));
const snapshot = (sessionId, cwd = '/project') => ({ cwd, sessionId, projectTrusted: true, servers: [
  { id: sessionId, name: sessionId, scope: 'project', enabled: true, status: 'connected', transport: 'stdio', command: 'example', tools: [] },
] });
function fixture() {
  const reads = [], writes = [];
  const bridge = {
    getMcpSnapshot() { const next = Promise.withResolvers(); reads.push(next); return next.promise; },
    async saveMcpServer(request) { writes.push(request); },
  };
  const state = { bridge, cwd: '/project', sessionId: 'first' };
  let publish;
  const render = mount(state, { '../mcpTasks': { runMcpSaveInBackground: ({ request }) => writes.push(request), mcpTasks: {
    isBusy: () => false,
    getBusyVersion: () => 0, tryAcquireLocal: () => () => {}, onSnapshotUpdated(listener) { publish = listener; return () => { publish = undefined; }; },
  } } });
  render();
  return { state, render, reads, writes, publish: next => publish(bridge, next),
    servers: () => render().filter(node => node.props.className === 'pd-mcp-server-title').map(node => node.props.children[0].props.children),
    toggle: () => render().find(node => node.props.role === 'switch')?.props.onClick };
}

test('switches clear the old MCP controls and stale handlers cannot act when the new read fails', async () => {
  const app = fixture();
  app.reads[0].resolve(snapshot('first')); await flush();
  const toggle = app.toggle();
  assert.ok(toggle);
  app.state.sessionId = 'second';
  toggle();
  app.render();
  app.reads[1].reject(new Error('offline')); await flush();
  assert.equal(app.toggle(), undefined);
  const messages = app.render().map(node => node.props.children);
  assert.ok(!messages.includes('mcp.untrustedNotice'));
  assert.ok(!messages.includes('mcp.emptyTitle'));
  assert.ok(messages.some(message => typeof message === 'string' && message.includes('offline')));
  assert.deepEqual(app.writes, []);
});

test('a foreign MCP snapshot from the current bridge cannot populate the new session', async () => {
  const app = fixture();
  app.reads[0].resolve(snapshot('stale')); await flush();
  assert.equal(app.toggle(), undefined);
  app.publish(snapshot('first', '/another'));
  assert.equal(app.toggle(), undefined);
});

test('editing an MCP name preserves the original arguments and never implies an automatic connection', async () => {
  const app = fixture(), initial = snapshot('first');
  const args = ['--label', '', 'two\nlines'];
  Object.assign(initial.servers[0], { args, tools: [{ name: 'echo', registeredName: 'mcp_echo' }] });
  app.reads[0].resolve(initial); await flush();
  const edit = app.render().find(node => node.type === 'button' && node.props.children?.some?.(item => item.props?.children === 'mcp.edit'));
  edit.props.onClick();
  app.render().find(node => node.props.placeholder === 'mcp.namePlaceholder').props.onChange({ target: { value: 'Renamed' } });
  app.render().find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  assert.equal(app.writes[0].config.name, 'Renamed');
  assert.deepEqual(app.writes[0].config.args, args);
  assert.ok(app.render().some(node => node.props.children === 'mcp.statusDisconnected'));
  assert.ok(!app.render().some(node => node.type === 'details'));
});

test('a late host read cannot replace the new MCP list or a fresher background update', async () => {
  const app = fixture();
  app.state.bridge = { getMcpSnapshot: async () => snapshot('first') };
  app.render(); await flush();
  app.reads[0].resolve(snapshot('stale')); await flush();
  assert.deepEqual(app.servers(), ['first']);
  const sameHost = fixture();
  sameHost.publish(snapshot('first'));
  sameHost.reads[0].resolve({ ...snapshot('first'), servers: [] }); await flush();
  assert.deepEqual(sameHost.servers(), ['first']);
});
