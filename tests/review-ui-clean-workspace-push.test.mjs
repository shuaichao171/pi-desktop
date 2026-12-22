import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeEach, test } from 'node:test';
import vm from 'node:vm';
import { operationFeedback } from '../packages/ui/src/operationFeedback.ts';
import * as gitTasks from '../packages/ui/src/gitTasks.ts';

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
function clearNotices() {
  for (const notice of operationFeedback.getSnapshot()) operationFeedback.dismiss(notice.id);
}
beforeEach(() => clearNotices());

function mount(files = changedFiles, options = {}) {
  const hooks = [], pushes = [], commits = [], generated = [], scopes = [], targetReads = [], keydown = new Set();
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
    setTimeout, clearTimeout,
    require(specifier) {
      if (specifier === 'react') return {
        useState(initial) { const item = slot(); if (!('value' in item)) item.value = typeof initial === 'function' ? initial() : initial; return [item.value, value => { item.value = typeof value === 'function' ? value(item.value) : value; }]; },
        useRef(initial) { const item = slot(); if (!('current' in item)) item.current = initial; return item; },
        useEffect(callback, deps) { const item = slot(); if (!item.deps || !deps || deps.some((value, index) => value !== item.deps[index])) { item.deps = deps; item.callback = callback; item.pending = true; } },
      };
      if (specifier === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
      if (specifier === '../store') return { useChatStore: Object.assign(select => select(state), { getState: () => state }) };
      if (specifier === '../i18n') return { useT: () => ({ t: key => key }) };
      if (specifier === '../gitTasks') return gitTasks;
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
    render, pushes, commits, generated, scopes, state, targetReads, elements: all, get closed() { return closed; },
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

test('a clean repository pushes in the background immediately after closing the dialog', async () => {
  const app = await ready([]);
  assert.equal(app.action('commit').props.disabled, true);
  assert.equal(app.action('commit-and-push').props.disabled, true);
  assert.equal(app.action('push').props.disabled, false);
  app.action('push').props.onClick();
  assert.equal(app.closed, 1, 'dialog closes immediately instead of trapping the user');
  await flush();
  assert.deepEqual(app.pushes, [pushRequest()]);
  assert.deepEqual(app.commits, []);
  assert.deepEqual(app.generated, []);
  assert.equal(operationFeedback.getSnapshot().at(-1)?.kind, 'success');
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
    app.action('commit').props.onClick();
    assert.equal(app.closed, 1);
    await flush();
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

test('generation errors and empty model output never commit or push and surface retryable background notice', async () => {
  for (const generate of [() => { throw new Error('Model unavailable'); }, () => ' \n ']) {
    clearNotices();
    const app = await ready(changedFiles, { generate });
    app.action('commit-and-push').props.onClick(); await flush();
    assert.deepEqual(app.commits, []);
    assert.deepEqual(app.pushes, []);
    const notice = operationFeedback.getSnapshot().at(-1);
    assert.equal(notice?.kind, 'error');
    assert.ok(notice?.retry);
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

test('repeated clicks cannot start concurrent generation or duplicate commits', async () => {
  let finish;
  const app = await ready(changedFiles, { generate: () => new Promise(resolve => { finish = resolve; }) });
  const submit = app.action('commit').props.onClick;
  submit(); submit(); await flush();
  assert.deepEqual(app.generated, ['DIFF:all']);
  assert.equal(app.closed, 1);
  finish('Generated once'); await flush();
  assert.equal(app.commits.length, 1);
});

test('a failed post-commit push retries push in background without creating another commit', async () => {
  let attempts = 0;
  const app = await ready(changedFiles, { push: () => { if (++attempts === 1) throw new Error('Network unavailable'); } });
  app.action('commit-and-push').props.onClick(); await flush();
  assert.equal(app.commits.length, 1);
  const notice = operationFeedback.getSnapshot().at(-1);
  assert.equal(notice?.kind, 'error');
  assert.ok(notice?.action, 'surfaces push-only retry action');
  await notice.action.run();
  assert.equal(app.commits.length, 1, 'retry must not create a second commit');
  assert.deepEqual(app.pushes, [pushRequest('abc123'), pushRequest('abc123')]);
  assert.equal(operationFeedback.getSnapshot().at(-1)?.kind, 'success');
});

test('post-commit push retries keep the committed branch, hash and remote target', async () => {
  for (const change of [
    state => { state.branch = 'feature/test'; },
    state => { state.head = 'b'.repeat(40); },
    state => { state.remote = 'fork'; },
    state => { state.url = 'https://example.invalid/another.git'; },
    state => { state.ref = 'refs/heads/release'; },
  ]) {
    clearNotices();
    let attempts = 0;
    const app = await ready(changedFiles, { push: () => { if (++attempts === 1) throw new Error('Network unavailable'); } });
    app.action('commit-and-push').props.onClick(); await flush();
    assert.deepEqual(app.pushes, [pushRequest('abc123')]);
    change(app.state);
    const notice = operationFeedback.getSnapshot().at(-1);
    assert.equal(notice?.kind, 'error');
    await notice.action.run();
    assert.deepEqual(app.pushes, [pushRequest('abc123'), pushRequest('abc123')], 'Retry retains original commit target even when repo state changes');
    assert.equal(app.commits.length, 1);
    assert.equal(app.targetReads.length, 1);
    assert.equal(operationFeedback.getSnapshot().at(-1)?.kind, 'error');
  }
});

test('upstream configuration warnings surface as warning notice without retry', async () => {
  for (const action of ['commit-and-push', 'push']) {
    clearNotices();
    const app = await ready(changedFiles, { push: async () => ({ pushed: true, upstreamWarning: 'Local config is locked' }) });
    app.action(action).props.onClick(); await flush();
    const notice = operationFeedback.getSnapshot().at(-1);
    assert.equal(notice?.kind, 'warning');
    assert.equal(notice?.retry, undefined);
    assert.equal(notice?.action, undefined);
    assert.equal(app.pushes.length, 1);
    assert.equal(app.commits.length, action === 'commit-and-push' ? 1 : 0);
  }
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

test('Ctrl or Command Enter submits in background and ignores composition', async () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    const app = await ready();
    let prevented = 0;
    const key = { key: 'Enter', [modifier]: true, nativeEvent: { isComposing: true }, preventDefault() { prevented++; } };
    app.dialog().props.onKeyDown(key); await flush();
    assert.equal(app.commits.length, 0);
    assert.equal(app.closed, 0);
    key.nativeEvent.isComposing = false;
    app.dialog().props.onKeyDown(key); await flush();
    assert.equal(prevented, 1);
    assert.equal(app.closed, 1);
    assert.equal(app.commits.length, 1);
    assert.deepEqual(app.pushes, []);
  }
});

test('reopened ChatCommitDialog reflects in-flight background commit/push and refuses to discard the user draft', async () => {
  let finishCommit;
  const first = await ready(changedFiles, {
    commit: () => new Promise(resolve => { finishCommit = resolve; }),
  });
  first.textarea().props.onChange({ target: { value: 'First commit' } }); first.render();
  first.action('commit').props.onClick(); await flush();
  assert.equal(first.closed, 1);
  assert.equal(gitTasks.gitTasks.isCommitBusy('/workspace'), true);

  // Reopen the dialog while the first commit is still running in background.
  const second = await ready(changedFiles);
  second.textarea().props.onChange({ target: { value: 'Second draft that must not be dropped' } }); second.render();
  assert.equal(second.action('commit').props.disabled, true, 'commit stays disabled while background commit is active');
  assert.equal(second.action('commit-and-push').props.disabled, true);
  second.action('commit').props.onClick(); await flush();
  assert.equal(second.closed, 0, 'dialog stays open instead of silently closing and discarding draft');
  assert.equal(second.textarea().props.value, 'Second draft that must not be dropped');

  finishCommit('fedcba987654'); await flush();
  second.render();
  assert.equal(gitTasks.gitTasks.isCommitBusy('/workspace'), false);
  assert.equal(second.action('commit').props.disabled, false);
});

test('a commit refused because files changed leaves its message and scope in the reopened dialog', async () => {
  let refuse = true;
  const commit = () => { if (refuse) throw new Error('工作区或暂存区已改变，请刷新预览后重新确认'); return 'abc123'; };
  const first = await ready(changedFiles, { commit });
  first.checkbox().props.onChange({ target: { checked: false } }); first.render(); await flush(); first.render();
  first.textarea().props.onChange({ target: { value: 'Several lines\nwritten by hand' } }); first.render();
  first.action('commit').props.onClick(); await flush();
  assert.equal(first.closed, 1);

  const second = await ready(changedFiles, { commit });
  assert.equal(second.textarea().props.value, 'Several lines\nwritten by hand');
  assert.equal(second.checkbox().props.checked, false);
  assert.deepEqual(second.scopes, ['stagedOnly'], 'the refreshed preview covers what the user had chosen');
  refuse = false;
  second.action('commit').props.onClick(); await flush();
  assert.equal(second.commits[0].message, 'Several lines\nwritten by hand');
  assert.equal((await ready(changedFiles)).textarea().props.value, '');
});
