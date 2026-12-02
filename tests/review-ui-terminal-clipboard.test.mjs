import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';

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
function mount() {
  const hooks = [], workers = [], reads = [];
  let cursor = 0;
  const slot = () => hooks[cursor++] ?? (hooks[cursor - 1] = {});
  const jsx = (type, props) => ({ type, props });
  const state = { cwd: '/first', bridge: {
    onWorkspaceTerminalEvent: () => () => {},
    getWorkspaceTerminal: async cwd => ({ id: cwd, running: true, output: '', sequence: 1 }),
    acknowledgeWorkspaceTerminal: async () => {},
  } };
  const exports = {};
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
      if (specifier === '../store') return { useChatStore: Object.assign(select => select(state), { getState: () => state }) };
      if (specifier === '@xterm/xterm') return { Terminal: class {
        constructor() { this.pasted = []; workers.push(this); }
        loadAddon() {} open() {} focus() {} dispose() {} write(_text, ack) { ack(); }
        attachCustomKeyEventHandler(callback) { this.key = callback; }
        hasSelection() { return false; }
        onData() { return { dispose() {} }; }
        paste(text) { this.pasted.push(text); }
      } };
      if (specifier === '@xterm/addon-fit') return { FitAddon: class { fit() {} } };
      return {};
    },
  });
  const render = () => {
    cursor = 0;
    const tree = exports.WorkspaceTerminalPane({ active: true });
    find(tree, node => node.props?.className === 'pd-terminal-screen').props.ref.current = { clientWidth: 0, clientHeight: 0 };
    for (const item of hooks) if (item.pending) { item.pending = false; item.cleanup?.(); item.cleanup = item.callback(); }
    return tree;
  };
  const menuPaste = () => {
    find(render(), node => node.props?.className === 'pd-terminal-screen').props.onContextMenu({ preventDefault() {}, clientX: 0, clientY: 0 });
    find(render(), node => node.props?.role === 'menuitem' && node.props.children === '粘贴').props.onClick();
  };
  const unmount = () => { for (const item of hooks) item.cleanup?.(); };
  return { state, workers, reads, render, menuPaste, unmount };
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
