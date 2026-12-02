import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import * as contexts from '../packages/ui/src/resultFileContext.ts';
import { isHtmlResultPath } from '../packages/ui/src/workbenchTabs.ts';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const ts = require('typescript');
const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const storeSource = compile('../packages/ui/src/resultFilePreviewStore.ts');
const rootSource = compile('../packages/ui/src/components/ResultFilePreviewDialog.tsx');

function mount(route = true, fileRoute = false) {
  const state = { bridge: {}, cwd: '/work', sessionId: 'one', sessionPath: null, navigationRequestId: 0, navigationPending: false };
  const useChatStore = Object.assign(select => select(state), { getState: () => state });
  let previewState;
  const useResultFilePreviewStore = Object.assign(select => select(previewState), { getState: () => previewState });
  const store = {};
  vm.runInNewContext(storeSource, {
    exports: store,
    require(specifier) {
      if (specifier === 'zustand') return { create: initialize => {
        previewState = initialize(patch => { previewState = { ...previewState, ...patch }; });
        return useResultFilePreviewStore;
      } };
      if (specifier === './store') return { useChatStore };
      if (specifier === './resultFileContext') return contexts;
      throw new Error(specifier);
    },
  });
  const hooks = [], pending = [], routed = [], files = [];
  let cursor = 0;
  const slot = () => hooks[cursor++] ?? (hooks[cursor - 1] = {});
  const root = {};
  vm.runInNewContext(rootSource, {
    exports: root,
    require(specifier) {
      if (specifier === 'react') return {
        lazy: () => 'OfficeFilePreview',
        useRef(initial) { const item = slot(); if (!('current' in item)) item.current = initial; return item; },
        useEffect(callback, deps) {
          const item = slot();
          if (!item.deps || deps.some((value, index) => !Object.is(value, item.deps[index]))) { item.deps = deps; pending.push(callback); }
        },
      };
      if (specifier === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }) };
      if (specifier === '../resultFilePreviewStore') return { useResultFilePreviewStore };
      if (specifier === '../store') return { useChatStore };
      if (specifier === '../resultFileContext') return contexts;
      if (specifier === '../workbenchTabs') return { isHtmlResultPath };
      return {};
    },
  });
  return {
    state, routed, files,
    open: target => previewState.open(target),
    get target() { return previewState.target; },
    render(beforeEffects) {
      cursor = 0;
      const tree = root.ResultFilePreviewDialogRoot({
        ...(route ? { onOpenHtml: (target, origin) => routed.push({ target, origin }) } : {}),
        ...(fileRoute ? { onOpenFile: (target, origin) => files.push({ target, origin }) } : {}),
      });
      beforeEffects?.();
      while (pending.length) pending.shift()();
      return tree;
    },
  };
}

test('main-window preview requests route HTML targets with resolution hints to tabs', () => {
  const app = mount();
  const target = { cwd: '/work', path: 'report.HTML', candidates: ['/output/report.HTML'] };
  app.open(target);
  assert.equal(app.render(), null, 'the HTML request must not briefly open a modal');
  assert.equal(app.routed.length, 1);
  assert.deepEqual(app.routed[0].target, target);
  assert.equal(app.routed[0].origin.sessionId, 'one');
  assert.equal(app.target, null, 'the consumed request is cleared');
  app.render();
  assert.equal(app.routed.length, 1);
});

test('HTML line links route to file tabs with their source location and resolution hints', () => {
  for (const location of [{ line: 120 }, { line: 120, column: 5 }]) {
    const app = mount(true, true);
    const target = { cwd: '/work', path: 'page.html', candidates: ['/output/page.html'], ...location };
    app.open(target);
    assert.equal(app.render(), null, 'the source request must not briefly open a modal');
    assert.equal(app.routed.length, 0, 'source navigation must not reach the interactive HTML tab');
    assert.equal(app.files.length, 1);
    assert.deepEqual(app.files[0].target, target);
    assert.equal(app.files[0].origin.sessionId, 'one');
    assert.equal(app.target, null);
  }
});

test('HTML source links retain the source-reader modal when file tabs are unavailable', () => {
  const app = mount();
  const target = { cwd: '/work', path: 'page.html', line: 120, column: 5 };
  app.open(target);
  const tree = app.render();
  assert.equal(tree.type.name, 'ResultFilePreviewDialog');
  assert.deepEqual(tree.props.target, target);
  assert.equal(app.routed.length, 0);
});

test('ordinary previews and compact-window HTML retain the modal fallback', () => {
  for (const [route, path] of [[true, 'notes.md'], [false, 'report.html']]) {
    const app = mount(route);
    app.open({ cwd: '/work', path });
    const tree = app.render();
    assert.equal(tree.type.name, 'ResultFilePreviewDialog');
    assert.equal(tree.props.target.path, path);
    assert.equal(app.routed.length, 0);
  }
});

test('HTML routing drops requests after conversation, workspace, bridge or navigation changes', () => {
  for (const change of [
    state => { state.sessionId = 'two'; },
    state => { state.cwd = '/other'; },
    state => { state.bridge = {}; },
    state => { state.navigationRequestId++; },
    state => { state.navigationPending = true; },
  ]) {
    const app = mount();
    app.open({ cwd: '/work', path: 'report.html' });
    app.render(() => change(app.state));
    assert.equal(app.routed.length, 0);
    assert.equal(app.target, null);
  }
});

test('first-session persistence does not cancel an HTML click', () => {
  const app = mount();
  app.open({ cwd: '/work', path: 'report.html' });
  app.render(() => { app.state.sessionPath = '/sessions/one.jsonl'; });
  assert.equal(app.routed.length, 1);
});
