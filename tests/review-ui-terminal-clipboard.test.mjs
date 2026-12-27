import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { translate } from '../packages/ui/src/i18n.ts';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const ts = require('typescript');
const source = ts.transpileModule(readFileSync(new URL('../packages/ui/src/components/WorkspaceTerminalPane.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const flush = () => new Promise(resolve => setImmediate(resolve));
function find(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (predicate(node)) return node;
  for (const child of [node.props?.children].flat(Infinity)) {
    const found = find(child, predicate); if (found) return found;
  }
  return null;
}
function mount({ deferredRender = false, visible = false } = {}) {
  const hooks = [], workers = [], reads = [], acks = [], resizes = [];
  let receive;
  let cursor = 0;
  const slot = () => hooks[cursor++] ?? (hooks[cursor - 1] = {});
  const jsx = (type, props) => ({ type, props });
  const state = { cwd: '/first', bridge: {
    onWorkspaceTerminalEvent: callback => { receive = callback; return () => { receive = undefined; }; },
    getWorkspaceTerminal: async cwd => ({ id: cwd, running: true, output: '', sequence: 1 }),
    acknowledgeWorkspaceTerminal: async request => { acks.push(request.sequence); },
    resizeWorkspaceTerminal: async request => { resizes.push([request.id, request.cols, request.rows]); },
  } };
  const exports = {}, store = { getState: () => state };
  vm.runInNewContext(source, {
    exports, navigator: { clipboard: { readText: () => new Promise(resolve => reads.push(resolve)) } },
    window: { addEventListener() {}, removeEventListener() {}, innerWidth: 800, innerHeight: 600 },
    document: { body: {} }, ResizeObserver: class { observe() {} disconnect() {} },
    require(specifier) {
      if (specifier === 'react') return {
        useState(initial) { const item = slot(); if (!('value' in item)) item.value = initial; return [item.value, value => { item.value = typeof value === 'function' ? value(item.value) : value; }]; },
        useRef(initial) { const item = slot(); if (!('current' in item)) item.current = initial; return item; },
        useEffect(callback, deps) { const item = slot(); if (!item.deps || deps.some((value, index) => value !== item.deps[index])) { item.deps = deps; item.callback = callback; item.pending = true; } },
      };
      if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (specifier === 'react-dom') return { createPortal: node => node };
      if (specifier === '../i18n') return { useT: () => ({ t: (key, params) => translate(key, params, 'zh-CN') }) };
      if (specifier === '../store') return { useChatStore: Object.assign(select => select(state), store), useChatStoreInstance: () => store };
      if (specifier === '@xterm/xterm') return { Terminal: class {
        constructor() { this.pasted = []; this.writes = []; this.cols = 91; this.rows = 31; workers.push(this); }
        loadAddon() {} open() {} focus() {} dispose() {} write(text, ack) { if (deferredRender) this.writes.push({ text, ack }); else ack(); }
        attachCustomKeyEventHandler(callback) { this.key = callback; }
        hasSelection() { return false; }
        onData(callback) { this.send = callback; return { dispose() {} }; }
        paste(text) { this.pasted.push(text); }
      } };
      if (specifier === '@xterm/addon-fit') return { FitAddon: class { fit() {} } };
      return {};
    },
  });
  const render = () => {
    cursor = 0;
    const tree = exports.WorkspaceTerminalPane({ active: true });
    find(tree, node => node.props?.className === 'pd-terminal-screen').props.ref.current = { clientWidth: visible ? 800 : 0, clientHeight: visible ? 600 : 0 };
    for (const item of hooks) if (item.pending) { item.pending = false; item.cleanup?.(); item.cleanup = item.callback(); }
    return tree;
  };
  const menuPaste = () => {
    find(render(), node => node.props?.className === 'pd-terminal-screen').props.onContextMenu({ preventDefault() {}, clientX: 0, clientY: 0 });
    find(render(), node => node.props?.role === 'menuitem' && node.props.children === '粘贴').props.onClick();
  };
  const unmount = () => { for (const item of hooks) item.cleanup?.(); };
  return { state, workers, reads, render, menuPaste, unmount, acks, resizes, emit: event => receive(event) };
}

test('terminal history only acknowledges its own cursor when newer output is still rendering', async t => {
  const app = mount({ deferredRender: true }); t.after(app.unmount);
  app.render();
  app.emit({ id: '/first', cwd: '/first', type: 'data', sequence: 2, data: 'live' });
  await flush();
  const [history, live] = app.workers[0].writes;
  history.ack();
  assert.deepEqual(app.acks, [1]);
  live.ack();
  assert.deepEqual(app.acks, [1, 2]);
});

test('an attached running shell gets the already measured pane dimensions', async t => {
  const app = mount({ visible: true }); t.after(app.unmount);
  app.render(); await flush();
  assert.deepEqual(app.resizes, [['/first', 91, 31]]);
});

test('terminal controls clear the previous session while the workspace bridge is unavailable', async t => {
  const app = mount(); t.after(app.unmount);
  const button = (tree, label) => find(tree, node => node.type === 'button' && node.props.children === label);
  app.render(); await flush();
  assert.ok(button(app.render(), '终止终端'));
  const original = app.state.bridge;
  for (const bridge of [null, {}]) {
    app.state.bridge = bridge;
    app.render(); await flush();
    const tree = app.render();
    assert.equal(button(tree, '终止终端'), null);
    assert.equal(button(tree, '启动终端')?.props.disabled, true);
  }
  app.state.bridge = original;
  app.render(); await flush();
  assert.ok(button(app.render(), '终止终端'));
});

test('terminal input chunks preserve non-BMP characters when independently encoded', async t => {
  const app = mount(); t.after(app.unmount);
  const sent = [];
  app.state.bridge.writeWorkspaceTerminal = async ({ data }) => { sent.push(data); };
  app.render(); await flush();
  const text = 'x'.repeat(16 * 1024 - 1) + '🚀' + 'abc';
  app.workers[0].send(text); await flush();
  assert.ok(sent.every(chunk => chunk.length <= 16 * 1024 && chunk.isWellFormed()));
  assert.equal(sent.join('') === text, true);
});

for (const change of ['workspace', 'unmount', 'exit', 'failed write']) {
  test(`a long paste stops sending queued chunks after ${change}`, async t => {
    const app = mount(); t.after(app.unmount);
    const first = Promise.withResolvers();
    let writes = 0;
    app.state.bridge.writeWorkspaceTerminal = async () => { if (++writes === 1) await first.promise; };
    app.render(); await flush();
    app.workers[0].send('x'.repeat(33_000)); await flush();
    assert.equal(writes, 1);
    if (change === 'workspace') app.state.cwd = '/other';
    if (change === 'unmount') app.unmount();
    if (change === 'exit') app.emit({ id: '/first', cwd: '/first', type: 'exit', sequence: 2, exitCode: 0 });
    if (change === 'failed write') first.reject(new Error('failed'));
    else first.resolve();
    await flush();
    assert.equal(writes, 1);
  });
}

test('terminal context-menu paste remains scoped to the shell where it was requested', async () => {
  const app = mount(); app.render(); await flush();
  app.menuPaste();
  app.state.cwd = '/second'; app.render(); await flush();
  app.reads.shift()('build\n'); await flush();
  assert.deepEqual(app.workers.flatMap(worker => worker.pasted), []);
  app.menuPaste(); app.reads.shift()('echo current'); await flush();
  assert.deepEqual(app.workers[1].pasted, ['echo current']);
  app.unmount();
});

test('terminal keyboard paste discards clipboard replies after navigation starts or unmount', async () => {
  for (const change of ['navigation', 'unmount']) {
    const app = mount(); app.render(); await flush();
    app.workers[0].key({ type: 'keydown', key: 'v', ctrlKey: true, preventDefault() {} });
    if (change === 'navigation') app.state.cwd = '/second';
    else app.unmount();
    app.reads.shift()('command\n'); await flush();
    assert.deepEqual(app.workers[0].pasted, []);
    if (change === 'navigation') app.unmount();
  }
});
