import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const ts = require('typescript');
const source = ts.transpileModule(readFileSync(new URL('../packages/ui/src/components/ChatCommitDialog.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const flush = () => new Promise(resolve => setImmediate(resolve));
function buttons(node) {
  if (!node || typeof node !== 'object') return [];
  return [...(node.type === 'button' ? [node] : []), ...[node.props?.children].flat(Infinity).flatMap(buttons)];
}
function elements(node) {
  if (!node || typeof node !== 'object') return [];
  return [node, ...[node.props?.children].flat(Infinity).flatMap(elements)];
}
function mount(files, hasPush = true) {
  const hooks = [], pushes = [], commits = [], timers = [];
  let cursor = 0;
  let tree;
  const slot = () => hooks[cursor++] ?? (hooks[cursor - 1] = {});
  const state = { cwd: '/workspace', bridge: {
    getWorkspaceCommitPreview: async () => ({ id: 'preview', branch: 'main', files }),
    commitWorkspacePreview: async value => { commits.push(value); return 'abc123'; },
    ...(hasPush ? { syncWorkspaceGit: async action => { pushes.push(action); } } : {}),
  } };
  const exports = {};
  vm.runInNewContext(source, {
    exports, window: { addEventListener() {}, removeEventListener() {} },
    setTimeout: callback => { timers.push(callback); return timers.length; }, clearTimeout() {},
    require(specifier) {
      if (specifier === 'react') return {
        useState(initial) { const item = slot(); if (!('value' in item)) item.value = initial; return [item.value, value => { item.value = typeof value === 'function' ? value(item.value) : value; }]; },
        useRef(initial) { const item = slot(); if (!('current' in item)) item.current = initial; return item; },
        useEffect(callback, deps) { const item = slot(); if (!item.deps || deps.some((value, index) => value !== item.deps[index])) { item.deps = deps; item.callback = callback; item.pending = true; } },
      };
      if (specifier === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
      if (specifier === '../store') return { useChatStore: Object.assign(select => select(state), { getState: () => state }) };
      if (specifier === '../i18n') return { useT: () => ({ t: key => key }) };
      throw new Error(`Unexpected import: ${specifier}`);
    },
  });
  const render = () => {
    cursor = 0;
    tree = exports.ChatCommitDialog({ onClose() {} });
    for (const item of hooks) if (item.pending) { item.pending = false; item.cleanup?.(); item.cleanup = item.callback(); }
    return buttons(tree);
  };
  return { render, pushes, commits, elements: () => elements(tree) };
}

test('a clean repository can push existing commits without manufacturing a new change', async () => {
  const app = mount([]); app.render(); await flush();
  const controls = app.render();
  const push = controls.find(button => button.props.children === 'chat.pushOnly');
  assert.ok(push, 'push-only remains available when the commit preview has no changed files');
  assert.equal(push.props.disabled, false);
  assert.equal(controls.some(button => button.props['data-action'] === 'commit'), false);
  push.props.onClick(); await flush();
  assert.deepEqual(app.pushes, ['push']);
});

test('clean-repository push remains disabled when the connected bridge does not support it', async () => {
  const app = mount([], false); app.render(); await flush();
  const push = app.render().find(button => button.props.children === 'chat.pushOnly');
  assert.ok(push);
  assert.equal(push.props.disabled, true);
});

test('the single commit action only pushes when the user opts in', async () => {
  for (const withPush of [false, true]) {
    const app = mount([{ path: 'src/app.ts', status: 'M' }]);
    app.render(); await flush(); app.render();
    app.elements().find(node => node.type === 'textarea').props.onChange({ target: { value: 'Update app' } });
    app.elements().find(node => node.type === 'input' && node.props.type === 'checkbox').props.onChange({ target: { checked: withPush } });
    const primary = app.render().filter(button => button.props.className?.includes('is-primary'));
    assert.equal(primary.length, 1);
    assert.equal(primary[0].props.disabled, false);
    primary[0].props.onClick(); await flush();
    assert.deepEqual(JSON.parse(JSON.stringify(app.commits)), [{ id: 'preview', message: 'Update app' }]);
    assert.deepEqual(app.pushes, withPush ? ['push'] : []);
  }
});
