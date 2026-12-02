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
function mount(files, hasPush = true) {
  const hooks = [], pushes = [], timers = [];
  let cursor = 0;
  const slot = () => hooks[cursor++] ?? (hooks[cursor - 1] = {});
  const state = { cwd: '/workspace', bridge: {
    getWorkspaceCommitPreview: async () => ({ id: 'preview', branch: 'main', files }),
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
    const tree = exports.ChatCommitDialog({ onClose() {} });
    for (const item of hooks) if (item.pending) { item.pending = false; item.cleanup?.(); item.cleanup = item.callback(); }
    return buttons(tree);
  };
  return { render, pushes };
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
