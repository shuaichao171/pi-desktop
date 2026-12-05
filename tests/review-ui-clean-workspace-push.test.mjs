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
const changedFiles = [{ path: 'src/app.ts', status: 'M' }];
const initialHead = 'a'.repeat(40);
const destination = (state = {}) => {
  const remote = state.remote ?? 'origin', url = state.url ?? 'https://example.invalid/project.git', ref = state.ref ?? `refs/heads/${state.branch ?? 'main'}`;
  return { remote, url, ref, fingerprint: JSON.stringify([remote, url, ref]) };
};
const pushRequest = (head = initialHead, branch = 'main', target = destination({ branch })) => ({ action: 'push', target: { cwd: '/workspace', branch, head, target } });
const plain = value => JSON.parse(JSON.stringify(value));
function elements(node) {
  if (!node || typeof node !== 'object') return [];
  return [node, ...[node.props?.children].flat(Infinity).flatMap(elements)];
}
function mount(files = changedFiles, options = {}) {
  const hooks = [], pushes = [], commits = [], generated = [], scopes = [], timers = [], targetReads = [], keydown = new Set();
  let cursor = 0, tree, closed = 0;
  const slot = () => hooks[cursor++] ?? (hooks[cursor - 1] = {});
  const state = { cwd: '/workspace', branch: 'main', head: initialHead, ...options.repository, bridge: {
    getWorkspaceBranches: async () => ({ isRepository: true, current: state.branch, detached: false, branches: ['main', 'feature/test'] }),
    getWorkspaceCommitPreview: async ({ scope }) => {
      scopes.push(scope);
      return { id: 'preview-' + scope, cwd: state.cwd, branch: state.branch, head: state.head, scope, files: options.filesByScope?.[scope] ?? files, context: 'DIFF:' + scope, additions: 51, deletions: 14 };
    },
    ...(options.hasTarget !== false ? { getWorkspaceGitPushTarget: async (cwd, branch) => {
      targetReads.push({ cwd, branch });
      return options.target ? options.target(cwd, branch) : destination(state);
    } } : {}),
    generateCommitMessage: async context => { generated.push(context); return options.generate ? options.generate(context) : 'Update app from diff'; },
    commitWorkspacePreview: async value => { commits.push(value); const hash = await (options.commit ? options.commit(value) : 'abc123'); state.head = hash; return hash; },
    ...(options.hasPush !== false ? { syncWorkspaceGit: async (action, target) => {
      pushes.push(plain({ action, target }));
      if (!target || target.cwd !== state.cwd || target.branch !== state.branch || target.head !== state.head || JSON.stringify(target.target) !== JSON.stringify(destination(state))) throw new Error('Push target changed; refresh the preview');
      return options.push?.(action, target);
    } } : {}),
  } };
  const exports = {};
  vm.runInNewContext(source, {
    exports, window: { addEventListener(name, listener) { if (name === 'keydown') keydown.add(listener); }, removeEventListener(name, listener) { if (name === 'keydown') keydown.delete(listener); } },
    document: { activeElement: null }, navigator: { platform: 'Win32' }, HTMLElement: class HTMLElement {}, Element: class Element {},
    setTimeout: callback => { timers.push(callback); return timers.length; }, clearTimeout() {},
    require(specifier) {
      if (specifier === 'react') return {
        useState(initial) { const item = slot(); if (!('value' in item)) item.value = typeof initial === 'function' ? initial() : initial; return [item.value, value => { item.value = typeof value === 'function' ? value(item.value) : value; }]; },
        useRef(initial) { const item = slot(); if (!('current' in item)) item.current = initial; return item; },
        useEffect(callback, deps) { const item = slot(); if (!item.deps || !deps || deps.some((value, index) => value !== item.deps[index])) { item.deps = deps; item.callback = callback; item.pending = true; } },
      };
      if (specifier === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
      if (specifier === '../store') return { useChatStore: Object.assign(select => select(state), { getState: () => state }) };
      if (specifier === '../i18n') return { useT: () => ({ t: key => key }) };
      if (specifier === './Icons') return { Icon: 'icon' };
      throw new Error(`Unexpected import: ${specifier}`);
    },
  });
  const render = () => {
    cursor = 0;
    tree = exports.ChatCommitDialog({ onClose() { closed++; } });
    for (const item of hooks) if (item.pending) { item.pending = false; item.cleanup?.(); item.cleanup = item.callback(); }
    return elements(tree);
  };
  const all = () => elements(tree);
  return {
    render, pushes, commits, generated, scopes, state, timers, targetReads, elements: all, get closed() { return closed; },
    escape() { for (const listener of [...keydown]) listener({ key: 'Escape', defaultPrevented: false, preventDefault() {}, stopPropagation() {} }); },
    action: name => all().find(node => node.type === 'button' && node.props['data-action'] === name),
    textarea: () => all().find(node => node.type === 'textarea'),
    checkbox: () => all().find(node => node.type === 'input' && node.props.type === 'checkbox'),
    refresh: () => all().find(node => node.type === 'button' && node.props.className === 'pd-commit-refresh'),
    dialog: () => all().find(node => node.type === 'section' && node.props.role === 'dialog'),
    unmount: () => hooks.forEach(item => item.cleanup?.()),
  };
}
async function ready(files, options) {
  const app = mount(files, options); app.render(); await flush(); app.render(); return app;
}

test('a clean repository can push existing commits while commit actions stay disabled', async () => {
  const app = await ready([]);
  assert.equal(app.action('commit').props.disabled, true);
  assert.equal(app.action('commit-and-push').props.disabled, true);
  assert.equal(app.action('push').props.disabled, false);
  app.action('push').props.onClick(); await flush();
  assert.deepEqual(app.pushes, [pushRequest()]);
  assert.deepEqual(app.commits, []);
  assert.deepEqual(app.generated, []);
});

test('push actions stay disabled when the connected bridge does not support push', async () => {
  const app = await ready(changedFiles, { hasPush: false });
  assert.equal(app.action('push').props.disabled, true);
  assert.equal(app.action('commit-and-push').props.disabled, true);
  assert.equal(app.action('commit').props.disabled, false);
});

test('unavailable push destinations only disable publishing, not local commits', async () => {
  for (const options of [{ hasTarget: false }, { target: async () => { throw new Error('No remote configured'); } }]) {
    const app = await ready(changedFiles, options);
    assert.equal(app.action('push').props.disabled, true);
    assert.equal(app.action('commit-and-push').props.disabled, true);
    assert.equal(app.action('commit').props.disabled, false);
    assert.ok(app.elements().some(node => node.props?.className?.includes('pd-commit-warning')));
    app.action('commit').props.onClick(); await flush();
    assert.equal(app.commits.length, 1);
    assert.deepEqual(app.pushes, []);
  }
});

test('delayed destination reads cannot replace a refreshed preview target', async () => {
  const pending = [];
  const app = await ready(changedFiles, { target: () => new Promise(resolve => pending.push(resolve)) });
  assert.equal(app.action('push').props.disabled, true);
  assert.equal(app.action('commit').props.disabled, false);
  app.checkbox().props.onChange({ target: { checked: false } }); app.render(); await flush(); app.render();
  const current = destination({ remote: 'fork', url: 'https://example.invalid/fork.git' });
  pending[1](current); await flush(); app.render();
  pending[0](destination()); await flush(); app.render();
  const renderedTarget = app.elements().find(node => node.props?.className === 'pd-commit-push-target');
  assert.ok(JSON.stringify(renderedTarget).includes(current.url));
  assert.equal(JSON.stringify(renderedTarget).includes('https://example.invalid/project.git'), false);
  assert.equal(app.action('push').props.disabled, false);
});

test('detached and unborn previews only expose push actions with a resolvable target', async () => {
  const detached = await ready(changedFiles, { repository: { branch: null } });
  assert.equal(detached.action('push').props.disabled, true);
  assert.equal(detached.action('commit-and-push').props.disabled, true);
  assert.equal(detached.action('commit').props.disabled, false);
  const unborn = await ready(changedFiles, { repository: { head: null } });
  assert.equal(unborn.action('push').props.disabled, true);
  assert.equal(unborn.action('commit-and-push').props.disabled, false);
  unborn.action('commit-and-push').props.onClick(); await flush();
  assert.deepEqual(unborn.pushes, [pushRequest('abc123')], 'The first commit supplies the HEAD required to push an unborn branch');
});

test('handwritten messages bypass generation and only commit-and-push pushes', async () => {
  for (const withPush of [false, true]) {
    const app = await ready();
    app.textarea().props.onChange({ target: { value: 'Update app' } }); app.render();
    app.action(withPush ? 'commit-and-push' : 'commit').props.onClick(); await flush();
    assert.deepEqual(JSON.parse(JSON.stringify(app.commits)), [{ id: 'preview-all', message: 'Update app' }]);
    assert.deepEqual(app.generated, []);
    assert.deepEqual(app.pushes, withPush ? [pushRequest('abc123')] : []);
  }
});

test('empty and whitespace-only messages generate from the selected preview before committing', async () => {
  for (const value of ['', ' \n\t ']) {
    const app = await ready();
    app.textarea().props.onChange({ target: { value } }); app.render();
    assert.equal(app.action('commit').props.disabled, false);
    app.action('commit').props.onClick(); await flush();
    assert.deepEqual(app.generated, ['DIFF:all']);
    assert.deepEqual(JSON.parse(JSON.stringify(app.commits)), [{ id: 'preview-all', message: 'Update app from diff' }]);
    assert.deepEqual(app.pushes, []);
  }
});

test('generation errors and empty model output never commit or push and can be retried', async () => {
  for (const generate of [() => { throw new Error('Model unavailable'); }, () => ' \n ']) {
    const app = await ready(changedFiles, { generate });
    app.action('commit-and-push').props.onClick(); await flush(); app.render();
    assert.deepEqual(app.commits, []);
    assert.deepEqual(app.pushes, []);
    assert.equal(app.action('commit').props.disabled, false);
    assert.ok(app.elements().some(node => node.props?.className?.includes('pd-commit-warning')));
  }
});

test('staged-only message generation and commit consume the same preview', async () => {
  const app = await ready();
  assert.equal(app.checkbox().props.checked, true);
  app.checkbox().props.onChange({ target: { checked: false } }); app.render(); await flush(); app.render();
  app.action('commit').props.onClick(); await flush();
  assert.deepEqual(app.scopes, ['all', 'stagedOnly']);
  assert.deepEqual(app.generated, ['DIFF:stagedOnly']);
  assert.equal(app.commits[0].id, 'preview-stagedOnly');
});

test('changing scope after a failed commit discards its generated message and generates for the new preview', async () => {
  let attempts = 0;
  const app = await ready(changedFiles, {
    generate: context => 'Message for ' + context,
    commit: () => { if (++attempts === 1) throw new Error('Preview changed'); return 'abc123'; },
  });
  app.action('commit').props.onClick(); await flush(); app.render();
  assert.equal(app.textarea().props.value, 'Message for DIFF:all');
  assert.equal(app.action('commit').props.disabled, false);
  app.checkbox().props.onChange({ target: { checked: false } }); app.render(); await flush(); app.render();
  assert.equal(app.textarea().props.value, '', 'A generated description cannot survive a scope change');
  app.action('commit').props.onClick(); await flush();
  assert.deepEqual(app.generated, ['DIFF:all', 'DIFF:stagedOnly']);
  assert.deepEqual(JSON.parse(JSON.stringify(app.commits)), [
    { id: 'preview-all', message: 'Message for DIFF:all' },
    { id: 'preview-stagedOnly', message: 'Message for DIFF:stagedOnly' },
  ]);
});

test('editing a generated message makes it a handwritten message that survives scope changes', async () => {
  let attempts = 0;
  const app = await ready(changedFiles, {
    commit: () => { if (++attempts === 1) throw new Error('Preview changed'); return 'abc123'; },
  });
  app.action('commit').props.onClick(); await flush(); app.render();
  assert.equal(app.textarea().props.value, 'Update app from diff');
  app.textarea().props.onChange({ target: { value: 'My edited description' } }); app.render();
  app.checkbox().props.onChange({ target: { checked: false } }); app.render(); await flush(); app.render();
  assert.equal(app.textarea().props.value, 'My edited description');
  app.action('commit').props.onClick(); await flush();
  assert.deepEqual(app.generated, ['DIFF:all'], 'The edited message bypasses a second model call');
  assert.deepEqual(JSON.parse(JSON.stringify(app.commits[1])), { id: 'preview-stagedOnly', message: 'My edited description' });
});

test('repeated clicks cannot start concurrent generation or duplicate commits', async () => {
  let finish;
  const app = await ready(changedFiles, { generate: () => new Promise(resolve => { finish = resolve; }) });
  const submit = app.action('commit').props.onClick;
  submit(); submit(); await flush(); app.render();
  assert.deepEqual(app.generated, ['DIFF:all']);
  assert.equal(app.action('commit').props.disabled, true);
  assert.equal(app.checkbox().props.disabled, true);
  finish('Generated once'); await flush();
  assert.equal(app.commits.length, 1);
});

test('a failed post-commit push retries push without creating another commit', async () => {
  let attempts = 0;
  const app = await ready(changedFiles, { push: () => { if (++attempts === 1) throw new Error('Network unavailable'); } });
  app.action('commit-and-push').props.onClick(); await flush(); app.render();
  assert.equal(app.commits.length, 1);
  assert.equal(app.action('commit').props.disabled, true);
  assert.equal(app.action('commit-and-push').props.disabled, true);
  assert.equal(app.action('push').props.disabled, false);
  app.action('push').props.onClick(); await flush();
  assert.equal(app.commits.length, 1);
  assert.deepEqual(app.pushes, [pushRequest('abc123'), pushRequest('abc123')]);
});

test('post-commit push retries keep the committed branch and hash until explicitly refreshed', async () => {
  for (const change of [state => { state.branch = 'feature/test'; }, state => { state.head = 'b'.repeat(40); }]) {
    let attempts = 0;
    const app = await ready(changedFiles, { push: () => { if (++attempts === 1) throw new Error('Network unavailable'); } });
    app.action('commit-and-push').props.onClick(); await flush(); app.render();
    assert.deepEqual(app.pushes, [pushRequest('abc123')]);
    change(app.state);
    app.action('push').props.onClick(); await flush(); app.render();
    assert.deepEqual(app.pushes, [pushRequest('abc123'), pushRequest('abc123')], 'Retry must retain the original commit target even when repository state changes');
    assert.equal(app.commits.length, 1, 'Rejected push retries must not create another commit');
    assert.equal(app.timers.length, 0, 'A rejected push cannot schedule successful dialog completion');
    assert.equal(app.elements().some(node => node.props?.className?.includes('pd-commit-ok')), false);
    assert.equal(app.action('commit').props.disabled, true);
    assert.equal(app.action('commit-and-push').props.disabled, true);
    assert.ok(app.refresh(), 'The user can refresh the target after a successful commit and failed push');
    app.refresh().props.onClick(); app.render(); await flush(); app.render();
    assert.equal(app.checkbox().props.disabled, false, 'Refresh clears the consumed commit target and reloads scope controls');
    assert.equal(app.action('commit').props.disabled, false);
    assert.equal(app.generated.length, 1);
    app.action('push').props.onClick(); await flush(); app.render();
    assert.deepEqual(app.pushes.at(-1), pushRequest(app.state.head, app.state.branch));
    assert.equal(app.commits.length, 1, 'Refreshing and pushing the new target must not recommit');
    assert.equal(app.timers.length, 1);
    assert.ok(app.elements().some(node => node.props?.className?.includes('pd-commit-ok')));
  }
});

test('push retries retain the displayed remote, URL and destination ref until explicit refresh', async () => {
  for (const change of [state => { state.remote = 'fork'; }, state => { state.url = 'https://example.invalid/another.git'; }, state => { state.ref = 'refs/heads/release'; }]) {
    let attempts = 0;
    const app = await ready(changedFiles, { push: () => { if (++attempts === 1) throw new Error('Network unavailable'); } });
    app.action('commit-and-push').props.onClick(); await flush(); app.render();
    change(app.state);
    app.action('push').props.onClick(); await flush(); app.render();
    assert.deepEqual(app.pushes, [pushRequest('abc123'), pushRequest('abc123')]);
    assert.equal(app.commits.length, 1);
    assert.equal(app.targetReads.length, 1, 'a retry must not implicitly approve a newly resolved target');
    const shown = app.elements().find(node => node.props?.className === 'pd-commit-push-target');
    assert.ok(JSON.stringify(shown).includes('https://example.invalid/project.git'));
    assert.ok(JSON.stringify(shown).includes('refs/heads/main'));
    assert.equal(app.timers.length, 0);
    app.refresh().props.onClick(); app.render(); await flush(); app.render();
    assert.equal(app.targetReads.length, 2);
    app.action('push').props.onClick(); await flush(); app.render();
    assert.deepEqual(app.pushes.at(-1), pushRequest(app.state.head, app.state.branch, destination(app.state)));
    assert.equal(app.commits.length, 1);
    assert.equal(app.timers.length, 1);
  }
});

test('upstream configuration warnings acknowledge successful publication without retry or automatic dismissal', async () => {
  for (const action of ['commit-and-push', 'push']) {
    const app = await ready(changedFiles, { push: async () => ({ pushed: true, upstreamWarning: 'Local config is locked' }) });
    app.action(action).props.onClick(); await flush(); app.render();
    const warning = app.elements().find(node => node.props?.className?.includes('pd-commit-pushed-warning'));
    assert.ok(warning);
    assert.ok(JSON.stringify(warning).includes(action === 'push' ? 'chat.pushUpstreamWarning' : 'chat.commitPushUpstreamWarning'));
    assert.equal(app.refresh(), undefined, 'a completed push must not offer the failure retry flow');
    assert.equal(app.dialog().props['aria-busy'], false, 'successful publication is no longer a running operation');
    for (const name of ['commit', 'commit-and-push', 'push']) assert.equal(app.action(name).props.disabled, true);
    app.action('push').props.onClick(); app.action('commit-and-push').props.onClick(); await flush(); app.render();
    assert.equal(app.pushes.length, 1);
    assert.equal(app.commits.length, action === 'commit-and-push' ? 1 : 0);
    assert.equal(app.timers.length, 0, 'the warning stays available for reading');
    assert.ok(app.elements().find(node => node.props?.className === 'pd-commit-close'));
    app.escape(); assert.equal(app.closed, 1, 'Escape can dismiss the completed operation');
    app.elements().find(node => node.props?.className === 'pd-commit-backdrop').props.onClick();
    assert.equal(app.closed, 2, 'outside presses can dismiss it as well');
  }
});

test('push-only uses the inspected target and requires refresh after an external branch or HEAD change', async () => {
  const app = await ready([]);
  app.state.branch = 'feature/test'; app.state.head = 'c'.repeat(40);
  app.action('push').props.onClick(); await flush(); app.render();
  assert.deepEqual(app.pushes, [pushRequest()]);
  assert.equal(app.timers.length, 0);
  assert.equal(app.elements().some(node => node.props?.className?.includes('pd-commit-ok')), false);
  app.refresh().props.onClick(); app.render(); await flush(); app.render();
  app.action('push').props.onClick(); await flush();
  assert.deepEqual(app.pushes, [pushRequest(), pushRequest('c'.repeat(40), 'feature/test')]);
  assert.deepEqual(app.commits, []);
  assert.deepEqual(app.generated, []);
});

test('the disclosure exposes exact preview files and switches with commit scope', async () => {
  const allFiles = [
    { path: 'src/app.ts', status: 'M' },
    { path: 'src/obsolete.ts', status: 'D' },
    { path: 'assets/new-template.png', status: 'A', binary: true },
  ];
  const stagedFiles = [{ path: 'src/staged.ts', status: 'A' }];
  const app = await ready(allFiles, { filesByScope: { all: allFiles, stagedOnly: stagedFiles } });
  const disclosure = () => app.elements().find(node => node.type === 'details' && node.props.className === 'pd-commit-files');
  assert.ok(disclosure());
  assert.equal(Boolean(disclosure().props.open), false, 'The file list is collapsed initially');
  assert.equal(elements(disclosure()).filter(node => node.type === 'li').length, 3);
  assert.ok(JSON.stringify(disclosure()).includes('assets/new-template.png'));
  app.checkbox().props.onChange({ target: { checked: false } }); app.render(); await flush(); app.render();
  assert.equal(elements(disclosure()).filter(node => node.type === 'li').length, 1);
  assert.ok(JSON.stringify(disclosure()).includes('src/staged.ts'));
  assert.equal(JSON.stringify(disclosure()).includes('assets/new-template.png'), false);
});

test('generation completion after changing workspace or unmounting never commits', async () => {
  for (const abandon of [app => { app.state.cwd = '/other'; }, app => app.unmount()]) {
    let finish;
    const app = await ready(changedFiles, { generate: () => new Promise(resolve => { finish = resolve; }) });
    app.action('commit').props.onClick(); await flush();
    abandon(app); finish('Old workspace message'); await flush();
    assert.deepEqual(app.commits, []);
    assert.deepEqual(app.pushes, []);
  }
});

test('Ctrl or Command Enter submits without pushing and ignores composition', async () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    const app = await ready();
    let prevented = 0;
    const key = { key: 'Enter', [modifier]: true, nativeEvent: { isComposing: true }, preventDefault() { prevented++; } };
    app.dialog().props.onKeyDown(key); await flush();
    assert.equal(app.commits.length, 0);
    key.nativeEvent.isComposing = false;
    app.dialog().props.onKeyDown(key); await flush();
    assert.equal(prevented, 1);
    assert.equal(app.commits.length, 1);
    assert.deepEqual(app.pushes, []);
  }
});
