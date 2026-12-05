import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import * as resultFileContext from '../packages/ui/src/resultFileContext.ts';
import * as filePreviewBase from '../packages/ui/src/filePreviewBase.ts';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const ts = require('typescript');
const source = ts.transpileModule(readFileSync(new URL('../packages/ui/src/components/ResultFilePreviewDialog.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const flush = () => new Promise(resolve => setImmediate(resolve));
const preview = (kind, extra = {}) => ({ path: '/resolved/report.bin', name: 'report.bin', size: 100, kind, ...extra });
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function elements(node) {
  if (!node || typeof node !== 'object') return [];
  return [node, ...[node.props?.children].flat(Infinity).flatMap(elements)];
}

function mount({ read, open = async () => {}, reveal = async () => {}, target: initialTarget = { cwd: '/workspace', path: 'report.bin' }, resolvedPath, onResolved, embedded = false, active: initialActive = true }) {
  const hooks = [], revealed = [], opened = [], reads = [], listeners = new Set();
  let cursor = 0, dirty = false, closes = 0, target = initialTarget, active = initialActive;
  const slot = () => hooks[cursor++] ?? (hooks[cursor - 1] = {});
  const bridge = {
    previewResultFile(value) { reads.push(structuredClone(value)); return Promise.resolve().then(() => read(value)); },
    revealResultFile(value) { revealed.push(structuredClone(value)); return Promise.resolve().then(() => reveal(value)); },
    openResultFile(value) { opened.push(structuredClone(value)); return Promise.resolve().then(() => open(value)); },
  };
  const state = { bridge, cwd: '/workspace', sessionId: 'session-1', sessionPath: '/sessions/one.jsonl', navigationRequestId: 0 };
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  vm.runInNewContext(source, {
    exports, document: { body: {}, activeElement: null }, HTMLElement: class {},
    require(specifier) {
      if (specifier === 'react') return {
        lazy: () => 'OfficeFilePreview', Suspense: 'Suspense',
        useId: () => 'preview-title',
        useCallback(callback, deps) {
          const item = slot();
          if (!item.deps || deps.some((value, index) => !Object.is(value, item.deps[index]))) { item.deps = deps; item.value = callback; }
          return item.value;
        },
        useRef(initial) { const item = slot(); if (!('current' in item)) item.current = initial; return item; },
        useState(initial) {
          const item = slot();
          if (!('value' in item)) item.value = typeof initial === 'function' ? initial() : initial;
          return [item.value, value => {
            const next = typeof value === 'function' ? value(item.value) : value;
            if (!Object.is(next, item.value)) { item.value = next; dirty = true; }
          }];
        },
        useEffect(callback, deps) {
          const item = slot();
          if (!item.deps || deps.length !== item.deps.length || deps.some((value, index) => !Object.is(value, item.deps[index]))) {
            item.deps = deps; item.callback = callback; item.pending = true;
          }
        },
      };
      if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (specifier === 'react-dom') return { createPortal: node => node };
      if (specifier === '../store') return {
        useChatStore: Object.assign(select => select(state), {
          getState: () => state,
          subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        }),
      };
      if (specifier === '../resultFileContext') return resultFileContext;
      if (specifier === '../filePreviewBase') return filePreviewBase;
      if (specifier === '../i18n') return { useT: () => ({ t: key => key, locale: 'en' }) };
      return new Proxy({}, { get: (_object, property) => String(property) });
    },
  });
  const render = () => {
    for (let round = 0; round < 30; round++) {
      cursor = 0; dirty = false;
      const tree = exports.ResultFilePreviewDialog({ target, resolvedPath, onResolved, embedded, active, onClose() { closes++; } });
      for (const item of hooks) if (item.pending) {
        item.pending = false; item.cleanup?.(); item.cleanup = item.callback();
      }
      if (!dirty) return elements(tree);
    }
    throw new Error('Preview render did not converge');
  };
  return {
    render, revealed, opened, reads,
    get closes() { return closes; },
    async settle() { let nodes; for (let index = 0; index < 4; index++) { await flush(); nodes = render(); } return nodes; },
    setTarget(next) { target = next; return render(); },
    setActive(next) { active = next; return render(); },
    switchSession() { state.sessionId = 'session-2'; state.sessionPath = '/sessions/two.jsonl'; for (const notify of listeners) notify(); },
    unmount() { for (const item of hooks) item.cleanup?.(); },
  };
}

test('blocked scripts keep their usable text preview without invoking the operating system', async t => {
  const app = mount({ read: () => preview('text', { systemOpenBlocked: true, path: '/resolved/tool.py', text: 'print("hello")' }) });
  t.after(app.unmount);
  app.render();
  const nodes = await app.settle();
  assert.equal(nodes.find(node => node.type === 'WorkbenchTextView')?.props.text, 'print("hello")');
  assert.deepEqual(app.revealed, []);
  assert.deepEqual(app.opened, []);
  assert.equal(app.closes, 0);
});

test('embedded images fit width by default while modal previews retain fit-to-window', async t => {
  for (const embedded of [false, true]) {
    const app = mount({ embedded, read: () => preview('image', { dataUrl: 'data:image/png;base64,AAAA' }) });
    t.after(app.unmount);
    app.render();
    const nodes = await app.settle();
    const selected = nodes.find(node => node.type === 'button' && node.props.children === (embedded ? 'filePreview.fitToWidth' : 'filePreview.fitToWindow'));
    assert.equal(selected.props['aria-pressed'], true);
    assert.ok(nodes.some(node => node.props?.className === `pd-result-file-preview-image ${embedded ? 'is-width' : 'is-fit'}`));
    assert.equal(nodes.find(node => node.type === 'img').props.role, embedded ? 'button' : undefined);
  }
});

test('image zoom continues from the visible fitted scale and keeps the existing keyboard shortcuts', async t => {
  const app = mount({ embedded: true, read: () => preview('image', { dataUrl: 'data:image/png;base64,AAAA' }) });
  t.after(app.unmount);
  app.render();
  let nodes = await app.settle();
  nodes.find(node => node.type === 'img').props.ref.current = { naturalWidth: 1440, getBoundingClientRect: () => ({ width: 600 }) };
  nodes.find(node => node.props?.['aria-label'] === 'filePreview.zoomIn').props.onClick();
  nodes = app.render();
  assert.equal(nodes.find(node => node.type === 'img').props.style.zoom, .67, 'fit-width zoom-in must not jump to 125%');
  const key = value => nodes.find(node => node.type === 'section').props.onKeyDown({ key: value, nativeEvent: {}, preventDefault() {} });
  key('0');
  nodes = app.render();
  assert.equal(nodes.find(node => node.type === 'button' && node.props.children === 'filePreview.fitToWindow').props['aria-pressed'], true);
  key('1');
  nodes = app.render();
  assert.equal(nodes.find(node => node.type === 'img').props.style.zoom, 1);
  nodes.find(node => node.type === 'button' && node.props.children === 'filePreview.fitToWidth').props.onClick();
  nodes = app.render();
  assert.equal(nodes.find(node => node.type === 'button' && node.props.children === 'filePreview.fitToWidth').props['aria-pressed'], true);
});

test('embedded image clicks reuse the loaded bytes in the full viewer and inactive tabs close it', async t => {
  const app = mount({ embedded: true, read: () => preview('image', { name: 'screenshot.png', dataUrl: 'data:image/png;base64,AAAA' }) });
  t.after(app.unmount);
  app.render();
  let nodes = await app.settle();
  const trigger = {};
  nodes.find(node => node.type === 'img').props.onClick({ currentTarget: trigger });
  nodes = app.render();
  const viewer = nodes.find(node => node.type === 'ImagePreviewDialog');
  assert.equal(viewer?.props.returnFocus, trigger);
  assert.equal(viewer?.props.images[0].attachment.data, 'AAAA');
  assert.equal(viewer?.props.images[0].attachment.mimeType, 'image/png');
  assert.equal(app.reads.length, 1, 'larger preview shares the loaded image');
  nodes = app.setActive(false);
  assert.equal(nodes.some(node => node.type === 'ImagePreviewDialog'), false);
  nodes = app.setActive(true);
  assert.equal(nodes.some(node => node.type === 'ImagePreviewDialog'), false, 'reactivating a tab does not reopen a dismissed viewer');
  nodes.find(node => node.type === 'img').props.onKeyDown({ key: 'Enter', currentTarget: trigger, preventDefault() {}, stopPropagation() {} });
  nodes = app.render();
  assert.ok(nodes.some(node => node.type === 'ImagePreviewDialog'));
  nodes = app.setTarget({ cwd: '/workspace', path: 'other.png' });
  assert.equal(nodes.some(node => node.type === 'ImagePreviewDialog'), false, 'a replacement image cannot inherit the old viewer');
});

test('unsupported ordinary files retain the preview fallback UI', async t => {
  const app = mount({ read: () => preview('unsupported', { path: '/resolved/archive.zip', reason: 'unsupported' }) });
  t.after(app.unmount);
  app.render();
  const nodes = await app.settle();
  assert.ok(nodes.some(node => node.type === 'strong' && node.props.children === 'filePreview.none'));
  assert.deepEqual(app.revealed, []);
  assert.deepEqual(app.opened, []);
  assert.equal(app.closes, 0);
});

test('refresh binds to the resolved file and never retries candidates after that file disappears', async t => {
  const target = { cwd: '/workspace', path: 'report.md', candidates: ['/first/report.md', '/second/report.md'] };
  const resolved = [];
  const app = mount({ target, onResolved: (request, path) => resolved.push({ request, path }), read: value => {
    if (value.path === '/first/report.md') throw new Error('Original file removed');
    return preview('text', { path: '/first/report.md', text: '# First report' });
  } });
  t.after(app.unmount);
  app.render();
  const nodes = await app.settle();
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].path, '/first/report.md');
  assert.deepEqual(app.reads, [target], 'binding does not trigger a second read');
  nodes.find(node => node.props?.className === 'pd-result-file-preview-refresh').props.onClick();
  app.render();
  const refreshed = await app.settle();
  assert.deepEqual(app.reads[1], { ...target, path: '/first/report.md', candidates: undefined });
  assert.ok(refreshed.some(node => node.props?.role === 'alert'));
  assert.ok(refreshed.some(node => node.type === 'p' && String(node.props.children).includes('Original file removed')));
  assert.equal(resolved.length, 1);
});

test('a remounted retained reader loads its resolved path without old candidates', async t => {
  const target = { cwd: '/workspace', path: 'report.md', candidates: ['/second/report.md'] };
  const app = mount({ target, resolvedPath: '/first/report.md', read: value => preview('text', { path: value.path, text: '# First report' }) });
  t.after(app.unmount);
  app.render();
  await app.settle();
  assert.deepEqual(app.reads, [{ ...target, path: '/first/report.md', candidates: undefined }]);
});

for (const embedded of [false, true]) {
  test(`${embedded ? 'embedded' : 'modal'} preview actions keep the bound file while refreshing and after failure`, async t => {
    const target = { cwd: '/workspace', path: 'report.md', candidates: ['/first/report.md', '/second/report.md'], line: 12, column: 3 };
    const bound = { ...target, path: '/first/report.md', candidates: undefined };
    const refresh = deferred();
    let removed = false;
    const dispatch = value => { if (removed && value.path === bound.path) throw new Error('Original file removed'); };
    const app = mount({ embedded, target, open: dispatch, reveal: dispatch, read: () => removed ? refresh.promise : preview('text', { path: bound.path, text: '# Report' }) });
    t.after(app.unmount);
    app.render();
    let nodes = await app.settle();
    removed = true;
    nodes.find(node => node.props?.className === 'pd-result-file-preview-refresh').props.onClick();
    app.render();
    nodes = await app.settle();
    for (const phase of ['loading', 'failed']) {
      if (phase === 'failed') {
        refresh.reject(new Error('Original file removed'));
        nodes = await app.settle();
      }
      for (const action of ['open', 'reveal']) {
        nodes.find(node => node.props?.className === `pd-result-file-preview-${action}`).props.onClick();
        nodes = await app.settle();
        assert.deepEqual((action === 'open' ? app.opened : app.revealed).at(-1), bound, `${phase} ${action} must not resolve the original relative path again`);
        assert.ok(nodes.some(node => node.props?.className === 'pd-result-file-preview-error' && String(node.props.children).includes('Original file removed')));
      }
    }
    assert.deepEqual(app.reads, [target, bound]);
    assert.equal(app.closes, 0);
  });

  test(`${embedded ? 'embedded' : 'modal'} remounted preview uses its saved binding for actions even when the first read fails`, async t => {
    const target = { cwd: '/workspace', path: 'report.md', candidates: ['/second/report.md'] };
    const bound = { ...target, path: '/first/report.md', candidates: undefined };
    const pending = deferred();
    const app = mount({ embedded, target, resolvedPath: bound.path, read: () => pending.promise });
    t.after(app.unmount);
    let nodes = app.render();
    nodes.find(node => node.props?.className === 'pd-result-file-preview-open').props.onClick();
    await app.settle();
    pending.reject(new Error('Original file removed'));
    nodes = await app.settle();
    nodes.find(node => node.props?.className === 'pd-result-file-preview-reveal').props.onClick();
    await app.settle();
    assert.deepEqual(app.reads, [bound]);
    assert.deepEqual(app.opened, [bound]);
    assert.deepEqual(app.revealed, [bound]);
  });
}

test('reusing the preview for another file clears the previous action binding', async t => {
  const next = { cwd: '/workspace', path: 'other.md', candidates: ['/other/other.md'] };
  const app = mount({ read: value => {
    if (value.path === next.path) throw new Error('Other file unavailable');
    return preview('text');
  } });
  t.after(app.unmount);
  app.render();
  await app.settle();
  app.setTarget(next);
  const nodes = await app.settle();
  nodes.find(node => node.props?.className === 'pd-result-file-preview-open').props.onClick();
  await app.settle();
  assert.deepEqual(app.reads.at(-1), next);
  assert.deepEqual(app.opened, [next]);
});

test('HTML source links open the reader at the requested line and column', async t => {
  const target = { cwd: '/workspace', path: 'page.html', line: 120, column: 5 };
  const app = mount({ target, read: () => preview('html', { path: '/workspace/page.html', text: '<main>Example</main>' }) });
  t.after(app.unmount);
  app.render();
  const nodes = await app.settle();
  const reader = nodes.find(node => node.type === 'WorkbenchTextView');
  assert.equal(reader?.props.initialLine, 120);
  assert.equal(reader?.props.initialColumn, 5);
  assert.equal(reader?.props.active, true);
  assert.equal(nodes.some(node => node.type === 'HtmlFilePreview'), false);
});

test('plain HTML stays interactive and a later source link selects the reader without refetching', async t => {
  const target = { cwd: '/workspace', path: 'page.html' };
  const app = mount({ target, read: () => preview('html', { path: '/workspace/page.html', text: '<main>Example</main>' }) });
  t.after(app.unmount);
  app.render();
  const nodes = await app.settle();
  assert.ok(nodes.some(node => node.type === 'HtmlFilePreview'));
  assert.equal(nodes.some(node => node.type === 'WorkbenchTextView'), false);
  const sourceNodes = app.setTarget({ ...target, line: 120, column: 5 });
  const reader = sourceNodes.find(node => node.type === 'WorkbenchTextView');
  assert.equal(reader?.props.initialLine, 120);
  assert.equal(reader?.props.initialColumn, 5);
  assert.equal(app.reads.length, 1);
});

test('blocked unsupported files reveal the resolved candidate and close the preview', async t => {
  const target = { cwd: '/workspace', path: 'report.txt', candidates: ['/other/tool.exe'], line: 2 };
  const app = mount({ target, read: () => preview('unsupported', { systemOpenBlocked: true, path: '/other/tool.exe' }) });
  t.after(app.unmount);
  app.render();
  await app.settle();
  assert.deepEqual(app.revealed, [{ ...target, path: '/other/tool.exe', candidates: undefined }]);
  assert.deepEqual(app.opened, [], 'blocked files must never reach the default application');
  assert.equal(app.closes, 1);
});

test('failed automatic reveal keeps the error visible and does not retry on rerender', async t => {
  const app = mount({ read: () => preview('unsupported', { systemOpenBlocked: true }), reveal: async () => { throw new Error('Explorer unavailable'); } });
  t.after(app.unmount);
  app.render();
  let nodes = await app.settle();
  for (let index = 0; index < 5; index++) { app.render(); nodes = await app.settle(); }
  assert.equal(app.revealed.length, 1);
  assert.equal(app.closes, 0);
  assert.ok(nodes.some(node => node.props?.role === 'alert' && String(node.props.children).includes('Explorer unavailable')));
  assert.deepEqual(app.opened, []);
});

test('retrying a failed media preview does not reveal its stale result while the new read is pending', async t => {
  const retryRead = deferred();
  let reads = 0;
  const app = mount({
    read: () => ++reads === 1 ? preview('image', { systemOpenBlocked: true, dataUrl: 'data:image/png;base64,AAAA' }) : retryRead.promise,
    reveal: async () => { throw new Error('Explorer unavailable'); },
  });
  t.after(app.unmount);
  app.render();
  const image = (await app.settle()).find(node => node.type === 'img');
  image.props.onError();
  const failedNodes = app.render();
  assert.equal(app.revealed.length, 1);
  // Let the rejected reveal enqueue its final busy/error updates, then retry
  // before that render. Both effects see the old image on the retry commit.
  await flush();
  const retryButton = failedNodes.find(node => node.type === 'button' && node.props.children === 'filePreview.retry');
  assert.ok(retryButton);
  retryButton.props.onClick();
  app.render();
  await app.settle();
  assert.equal(reads, 2);
  assert.equal(app.revealed.length, 1, 'the new request must not reuse the old image or its decode failure');
  assert.equal(app.closes, 0);
  retryRead.resolve(preview('image', { systemOpenBlocked: true, dataUrl: 'data:image/png;base64,BBBB' }));
  const loadedNodes = await app.settle();
  assert.equal(loadedNodes.find(node => node.type === 'img')?.props.src, 'data:image/png;base64,BBBB');
  assert.equal(app.revealed.length, 1, 'the usable retry result must remain previewed');
  assert.deepEqual(app.opened, []);
});

test('a preview request superseded by another file cannot reveal its late result', async t => {
  const old = deferred();
  const app = mount({ read: target => target.path === 'report.bin' ? old.promise : preview('text', { path: '/resolved/new.txt', text: 'new file' }) });
  t.after(app.unmount);
  app.render();
  await flush();
  app.setTarget({ cwd: '/workspace', path: 'new.txt' });
  await app.settle();
  old.resolve(preview('unsupported', { systemOpenBlocked: true }));
  const nodes = await app.settle();
  assert.equal(nodes.find(node => node.type === 'WorkbenchTextView')?.props.text, 'new file');
  assert.deepEqual(app.revealed, []);
  assert.equal(app.closes, 0);
});

test('switching conversations prevents a pending blocked preview from revealing a file', async t => {
  const pending = deferred();
  const app = mount({ read: () => pending.promise });
  t.after(app.unmount);
  app.render();
  await flush();
  app.switchSession();
  pending.resolve(preview('unsupported', { systemOpenBlocked: true }));
  await app.settle();
  assert.deepEqual(app.revealed, []);
  assert.equal(app.closes, 1, 'the context switch closes the dialog without launching Explorer');
});

test('preview lookup errors do not reveal an unverified target', async t => {
  const app = mount({ read: async () => { throw new Error('ENOENT: missing file'); } });
  t.after(app.unmount);
  app.render();
  const nodes = await app.settle();
  assert.ok(nodes.some(node => node.type === 'p' && String(node.props.children).includes('ENOENT')));
  assert.deepEqual(app.revealed, []);
  assert.equal(app.closes, 0);
});

for (const [kind, type, dataUrl] of [['image', 'img', 'data:image/png;base64,AAAA'], ['pdf', 'iframe', 'data:application/pdf;base64,AAAA']]) {
  test(`a blocked ${kind} reveals only after the media preview fails`, async t => {
    const app = mount({ read: () => preview(kind, { systemOpenBlocked: true, dataUrl }) });
    t.after(app.unmount);
    app.render();
    const nodes = await app.settle();
    assert.equal(app.revealed.length, 0, 'a usable media preview stays in the application');
    const media = nodes.find(node => node.type === type);
    assert.ok(media);
    media.props.onError();
    app.render();
    await app.settle();
    assert.equal(app.revealed.length, 1);
    assert.equal(app.closes, 1);
    assert.deepEqual(app.opened, []);
  });
}

test('blocked application directories are revealed rather than launched', async t => {
  const app = mount({ read: () => preview('directory', { systemOpenBlocked: true, path: '/resolved/Tool.app' }) });
  t.after(app.unmount);
  app.render();
  await app.settle();
  assert.equal(app.revealed[0]?.path, '/resolved/Tool.app');
  assert.equal(app.closes, 1);
  assert.deepEqual(app.opened, []);
});

for (const systemOpenBlocked of [true, false]) {
  test(`a rendering failure ${systemOpenBlocked ? 'reveals a blocked file' : 'keeps ordinary files inside the error UI'}`, async t => {
    const app = mount({ read: () => preview('text', { systemOpenBlocked, text: 'document' }) });
    t.after(app.unmount);
    app.render();
    const nodes = await app.settle();
    assert.equal(app.revealed.length, 0);
    const boundary = nodes.find(node => node.type === 'ScopedErrorBoundary');
    assert.equal(typeof boundary?.props.onError, 'function');
    boundary.props.onError();
    app.render();
    await app.settle();
    assert.equal(app.revealed.length, systemOpenBlocked ? 1 : 0);
    assert.equal(app.closes, systemOpenBlocked ? 1 : 0);
    assert.deepEqual(app.opened, []);
  });

  test(`an Office parsing failure ${systemOpenBlocked ? 'reveals a blocked target' : 'does not launch Explorer for ordinary documents'}`, async t => {
    const app = mount({ read: () => preview('office', { systemOpenBlocked, officeFormat: 'docx', bytesBase64: 'UEsDBA==' }) });
    t.after(app.unmount);
    app.render();
    const nodes = await app.settle();
    assert.equal(app.revealed.length, 0);
    const office = nodes.find(node => node.type === 'OfficeFilePreview');
    assert.equal(typeof office?.props.onPreviewError, 'function');
    office.props.onPreviewError();
    app.render();
    await app.settle();
    assert.equal(app.revealed.length, systemOpenBlocked ? 1 : 0);
    assert.equal(app.closes, systemOpenBlocked ? 1 : 0);
    assert.deepEqual(app.opened, []);
  });
}

for (const revealFinishesFirst of [true, false]) {
  test(`manual reveal before preview completion suppresses duplicate automatic reveal (${revealFinishesFirst ? 'reveal resolves first' : 'preview resolves first'})`, async t => {
    const reading = deferred(), revealing = deferred();
    const app = mount({ read: () => reading.promise, reveal: () => revealing.promise });
    t.after(app.unmount);
    const nodes = app.render();
    const button = nodes.find(node => node.type === 'button' && [node.props.children].flat(Infinity).includes('filePreview.reveal'));
    assert.ok(button);
    button.props.onClick();
    app.render();
    assert.equal(app.revealed.length, 1);
    if (revealFinishesFirst) { revealing.resolve(); await app.settle(); }
    reading.resolve(preview('unsupported', { systemOpenBlocked: true }));
    await app.settle();
    if (!revealFinishesFirst) { revealing.resolve(); await app.settle(); }
    app.render();
    await app.settle();
    assert.equal(app.revealed.length, 1, 'the automatic fallback must not repeat a manual reveal for the same preview request');
    assert.deepEqual(app.opened, []);
    assert.equal(app.closes, 0, 'manual reveal keeps its existing dialog behavior');
  });
}
