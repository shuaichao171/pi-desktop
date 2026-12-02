import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { readingRows, literalMatches } from '../packages/ui/src/workbenchReading.ts';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const ts = require('typescript');
const source = ts.transpileModule(readFileSync(new URL('../packages/ui/src/components/WorkbenchTextView.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const elements = node => !node || typeof node !== 'object' ? [] : [node, ...[node.props?.children].flat(Infinity).flatMap(elements)];

function mount(initialProps) {
  const hooks = [], analysis = { html: [], words: {} };
  let cursor = 0, dirty = false, effects = [], nodes = [], props = initialProps, scrolls = 0, finds = 0;
  const slot = () => hooks[cursor++] ?? (hooks[cursor - 1] = {});
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((item, i) => !Object.is(item, b[i]));
  const effect = (run, deps) => { const hook = slot(); if (changed(hook.deps, deps)) { hook.deps = deps; effects.push(run); } };
  const body = {
    top: 0, scrollLeft: 0, clientHeight: 200, clientWidth: 300, scrollHeight: 14000,
    get scrollTop() { return this.top; }, set scrollTop(value) { this.top = value; scrolls++; },
    getBoundingClientRect: () => ({ top: 0, left: 0 }),
    querySelector(selector) {
      if (selector === '[data-current-match]') return { scrollIntoView() { finds++; } };
      const index = Number(/data-row="(\d+)"/.exec(selector)?.[1]);
      const row = nodes.find(node => node.props?.['data-row'] === index);
      if (!row) return null;
      const text = readingRows(props.text, props.diff)[index].text;
      // Syntax highlighting may split a logical line into several text nodes.
      const parts = [{ textContent: text.slice(0, 2), offset: 0 }, { textContent: text.slice(2), offset: 2 }];
      const code = { parts, style: { setProperty(name, value) { row.caret = { name, value }; } }, getBoundingClientRect: () => ({ left: 40 }) };
      return { querySelector: () => code, getBoundingClientRect: () => ({ top: index * 20 - body.top, height: 20 }) };
    },
  };
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  vm.runInNewContext(source, {
    exports, NodeFilter: { SHOW_TEXT: 4 }, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    document: {
      createTreeWalker(code) { let index = 0; return { nextNode: () => code.parts[index++] ?? null }; },
      createRange() { let node, offset; return { setStart(n, o) { node = n; offset = o; }, collapse() {}, getClientRects: () => [{ left: 40 + (node.offset + offset) * 8 }] }; },
    },
    require(specifier) {
      if (specifier === 'react') return {
        useEffect: effect, useLayoutEffect: effect,
        useMemo(compute, deps) { const hook = slot(); if (changed(hook.deps, deps)) { hook.deps = deps; hook.value = compute(); } return hook.value; },
        useRef(initial) { const hook = slot(); if (!('current' in hook)) hook.current = initial; return hook; },
        useState(initial) { const hook = slot(); if (!('value' in hook)) hook.value = initial; return [hook.value, value => { const next = typeof value === 'function' ? value(hook.value) : value; if (!Object.is(hook.value, next)) { hook.value = next; dirty = true; } }]; },
      };
      if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (specifier === '../workbenchReading') return { readingRows };
      if (specifier === '../useReadingFind') return { useReadingFind: literalMatches };
      if (specifier === '../useReadingAnalysis') return { useReadingAnalysis: () => analysis };
      if (specifier === '../i18n') return { useT: () => ({ t: key => key }) };
      return new Proxy({}, { get: (_target, key) => key });
    },
  });
  function render(next = props) {
    props = next;
    for (let count = 0; count < 10; count++) {
      cursor = 0; dirty = false; effects = [];
      nodes = elements(exports.WorkbenchTextView(props));
      nodes.find(node => node.props?.className === 'pd-workbench-reader-body').props.ref.current = body;
      for (const run of effects) run();
      if (!dirty) return nodes;
    }
    throw new Error('Reader render did not converge');
  }
  return { render, body, get scrolls() { return scrolls; }, get finds() { return finds; } };
}

test('file locations reveal lines beyond the preview limit and clamp line/column to actual text', () => {
  const text = Array.from({ length: 700 }, (_, i) => `line ${i + 1}`).join('\n');
  const app = mount({ text, initialLine: 650, initialColumn: 4 });
  let nodes = app.render();
  const target = nodes.find(node => node.props?.['data-location-line'] === 650);
  assert.equal(nodes.filter(node => node.props?.['data-row'] != null).length, 690);
  assert.equal(target.props['data-location-column'], 4);
  assert.equal(target.caret.value, '24px', 'column position crosses highlighted text spans');
  assert.ok(app.body.scrollTop > 12000);
  nodes.find(node => node.props?.className === 'pd-workbench-show-lines').props.onClick();
  assert.equal(app.render().filter(node => node.props?.['data-row'] != null).length, 700, 'more lines advances beyond the revealed location');
  nodes = app.render({ text, initialLine: 9999, initialColumn: 9999 });
  assert.equal(nodes.find(node => node.props?.['data-location-line'] === 700).props['data-location-column'], 9);
});

test('reopening the same location scrolls again while query edits retain search navigation', () => {
  const props = { text: 'first\nsecond\nthird', initialLine: 2, initialColumn: 2, locationKey: 1 };
  const app = mount(props);
  let nodes = app.render();
  const before = app.scrolls;
  app.render();
  assert.equal(app.scrolls, before, 'ordinary re-renders do not restore the old scroll position');
  nodes = app.render({ ...props, locationKey: 2 });
  assert.equal(app.scrolls, before + 1);
  const scrolls = app.scrolls;
  nodes.find(node => node.type === 'input').props.onChange({ target: { value: 'third' } });
  nodes = app.render({ ...props, locationKey: 2 });
  assert.equal(app.scrolls, scrolls, 'search does not trigger another location jump');
  assert.equal(app.finds, 1);
  assert.ok(nodes.some(node => node.type === 'mark' && node.props['data-current-match']));
  nodes = app.render({ ...props, locationKey: 3 });
  assert.equal(nodes.find(node => node.type === 'input').props.value, 'third', 'repeated file links preserve the query');
});

test('ordinary previews keep pagination and command following, and invalid locations remain inactive', () => {
  const text = Array.from({ length: 500 }, () => 'output').join('\n');
  for (const initialLine of [undefined, 0, -1, 1.5, NaN, Infinity]) {
    const app = mount({ text, initialLine });
    const nodes = app.render();
    assert.equal(nodes.filter(node => node.props?.['data-row'] != null).length, 400);
    assert.ok(!nodes.some(node => node.props?.['data-location-line'] != null));
    assert.equal(app.scrolls, 0);
  }
  const command = mount({ text, command: true });
  assert.equal(command.render().filter(node => node.props?.['data-row'] != null).length, 500);
  assert.equal(command.body.scrollTop, command.body.scrollHeight);
  const empty = mount({ text: '', initialLine: 100, initialColumn: 100 }).render();
  assert.equal(empty.find(node => node.props?.['data-location-line'] === 1).props['data-location-column'], 1);
});

test('diff locations address logical new-file lines instead of patch row indices', () => {
  const text = '--- a/file\n+++ b/file\n@@ -40,2 +40,2 @@\n same\n-old\n+new';
  const app = mount({ text, diff: true, initialLine: 41, initialColumn: 2 });
  const target = app.render().find(node => node.props?.['data-location-line'] === 41);
  assert.equal(target.props['data-row'], 5);
  assert.ok(target.props.className.includes('is-added'));
  assert.equal(target.caret.value, '16px', 'diff columns exclude the patch prefix');
});

test('background readers defer new locations and returning tabs retain their reading position', () => {
  const props = { text: '', initialLine: 650, locationKey: 1, active: false };
  const app = mount(props);
  app.render();
  const loaded = { ...props, text: Array.from({ length: 700 }, (_, i) => `line ${i + 1}`).join('\n') };
  app.render(loaded);
  assert.equal(app.scrolls, 0, 'background load never consumes the pending location');
  app.render({ ...loaded, active: true });
  assert.equal(app.scrolls, 1);
  assert.ok(app.body.scrollTop > 12000);
  app.body.top = 42;
  app.render(loaded);
  app.render({ ...loaded, active: true });
  assert.equal(app.scrolls, 1, 'showing a previously viewed tab does not repeat its old navigation');
  assert.equal(app.body.scrollTop, 42);
  const next = { ...loaded, initialLine: 20, locationKey: 2 };
  app.render(next);
  assert.equal(app.scrolls, 1, 'a hidden location change remains pending');
  app.render({ ...next, active: true });
  assert.equal(app.scrolls, 2);
  assert.ok(app.body.scrollTop > 0 && app.body.scrollTop < 500);
});
