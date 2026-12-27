import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cloneTodoWidget, parseTodoWidget } from '../packages/shared/src/todoWidget.ts';

const uiRequire = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const desktopRequire = createRequire(new URL('../packages/desktop/package.json', import.meta.url));

// Exact RPC text that @99percentpeople/pi-todo 1.2.x publishes through ctx.ui.setWidget.
const PLAN = ['Todo 1/4 completed · rev 2 · 1 more', '✓ 阅读项目规则 #1', '◐ 适配插件的任务列表 #2 ← #1', '○ 检查窄窗口与浅色主题 #3'];

test('pi-todo RPC lines parse into a plan with dependency display numbers', () => {
  assert.deepEqual(parseTodoWidget(PLAN), {
    done: 1, total: 4, revision: 2, hidden: 1,
    items: [
      { subject: '阅读项目规则', status: 'completed', displayNumber: 1 },
      { subject: '适配插件的任务列表', status: 'in_progress', displayNumber: 2, dependencyNumbers: [1] },
      { subject: '检查窄窗口与浅色主题', status: 'pending', displayNumber: 3 },
    ],
  });
  // A finished plan that shows only its last window: "6/6 completed · rev 31 · 3 more".
  const done = parseTodoWidget(['Todo 6/6 completed · rev 31 · 3 more', '✓ 部署目录服务并验证（relay 容器不重启；ingress 重启一次）', '✓ 端到端验证发布与查询']);
  assert.deepEqual(done, { done: 6, total: 6, revision: 31, hidden: 3, items: [
    { subject: '部署目录服务并验证（relay 容器不重启；ingress 重启一次）', status: 'completed' },
    { subject: '端到端验证发布与查询', status: 'completed' },
  ] });
  // No revision, multiple prerequisites, numbers hidden by the plugin setting.
  assert.deepEqual(parseTodoWidget(['Todo 2/5 completed', '✓ 检查', '◐ 实施 ← #1, #2']), {
    done: 2, total: 5, revision: null, hidden: 3,
    items: [{ subject: '检查', status: 'completed' }, { subject: '实施', status: 'in_progress', dependencyNumbers: [1, 2] }],
  });
  assert.deepEqual(parseTodoWidget(['Todo 0/2 completed', '○ 阅读', '○ 验证']), {
    done: 0, total: 2, revision: null, hidden: 0, items: [{ subject: '阅读', status: 'pending' }, { subject: '验证', status: 'pending' }],
  });
  // Subjects keep numbers that cannot be plan references ("fix #12" in a 3-task plan).
  assert.deepEqual(parseTodoWidget(['Todo 1/3 completed', '✓ Fix issue #12', '◐ A ← B', '○ Fix #1 ← #99']).items, [
    { subject: 'Fix issue #12', status: 'completed' },
    { subject: 'A ← B', status: 'in_progress' },
    { subject: 'Fix #1 ← #99', status: 'pending' },
  ]);
  // Within the plan size, the same trailing text is a display reference.
  assert.deepEqual(parseTodoWidget(['Todo 1/20 completed', '✓ Fix issue #12']).items, [{ subject: 'Fix issue', status: 'completed', displayNumber: 12 }]);
  // Plan numbers start at 1, so "#0" stays subject text even inside the plan size.
  assert.deepEqual(parseTodoWidget(['Todo 1/3 completed', '✓ Fix #0 ← #0']).items, [{ subject: 'Fix #0 ← #0', status: 'completed' }]);
});

test('anything that is not the pi-todo layout stays plain text', () => {
  for (const lines of [
    [],
    ['Background task ready'],
    ['Todo 1/3 completed', '✓ x', '<b>保持原始文本</b>'],
    ['Todo 1/3 completed', '✓ Verify', '…'],
    ['Todo 1/3 completed', '✓ '],
    ['Todo 1/0 completed', '✓ a'],
    ['Todo 5/3 completed', '✓ a'],
    ['Todo 1/3 completed', '✓ a', '✓ b', '✓ c', '✓ d'],
    // More finished tasks in the window than the header counts.
    ['Todo 1/3 completed', '✓ a', '✓ b'],
    ['Todo 1/3 completed', '☐ a'],
  ]) assert.equal(parseTodoWidget(lines), undefined, JSON.stringify(lines));
  // A header alone is still understood: nothing to list yet.
  assert.deepEqual(parseTodoWidget(['Todo 1/3 completed']), { done: 1, total: 3, revision: null, hidden: 3, items: [] });
});

test('plan snapshots are detached from extension-owned state', () => {
  const todo = parseTodoWidget(PLAN);
  const copy = cloneTodoWidget(todo);
  copy.items[1].dependencyNumbers.push(9);
  copy.items.push({ subject: 'renderer-local', status: 'pending' });
  copy.items[0].subject = 'changed';
  assert.deepEqual(todo, parseTodoWidget(PLAN));
});

test('extension widgets render pi-todo plans as a structured list and other text verbatim', async () => {
  const { createServer } = await import(pathToFileURL(desktopRequire.resolve('vite')).href);
  const { createElement } = await import(pathToFileURL(uiRequire.resolve('react')).href);
  const { renderToStaticMarkup } = await import(pathToFileURL(uiRequire.resolve('react-dom/server')).href);
  const server = await createServer({
    root: fileURLToPath(new URL('../packages/ui', import.meta.url)),
    configFile: false, server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom',
  });
  try {
    const { createChatStore, ChatStoreProvider } = await server.ssrLoadModule('/src/store.ts');
    const { ExtensionWidgets } = await server.ssrLoadModule('/src/components/ExtensionWidgets.tsx');
    const { setLocale, translate } = await server.ssrLoadModule('/src/i18n.ts');
    const render = (extensionWidgets) => {
      const store = createChatStore();
      store.setState({ extensionWidgets });
      return renderToStaticMarkup(createElement(ChatStoreProvider, { value: { ...store, getInitialState: () => store.getState() } }, createElement(ExtensionWidgets, { placement: 'aboveEditor' })));
    };
    setLocale('zh-CN');

    // Unfinished plan: expanded by default, each task carries its status class and glyph.
    const active = render([{ key: 'pi-todo-widget', placement: 'aboveEditor', lines: PLAN, todo: parseTodoWidget(PLAN) }]);
    assert.match(active, /data-extension-widget="pi-todo-widget" data-todo-state="active"/);
    assert.match(active, /class="pd-todo-head"[^>]*aria-expanded="true"/);
    assert.ok(active.includes('已完成 1/4'), 'progress is announced in the reader locale');
    assert.ok(active.includes(translate('todo.moreHidden', { count: '1' })), 'the collapsed window reports what the plugin hid');
    assert.ok(active.includes('还有 1 项'));
    assert.ok(!active.includes('Todo 1/4 completed'), 'the raw English header never reaches the user');
    assert.ok(active.includes('title="计划版本 2 · 收起任务列表"'), 'the revision moves to a tooltip');
    assert.ok(active.includes(`aria-label="${translate('todo.title')} ${translate('todo.progress', { done: '1', total: '4' })}"`), 'the section label announces the progress');
    assert.match(active, /<span class="pd-todo-bar" aria-hidden="true"><span style="width:25%"><\/span><\/span>/, 'the bar inside the disclosure button is decorative');
    assert.equal((active.match(/<li class="pd-todo-item is-/g) ?? []).length, 3);
    assert.match(active, /<li class="pd-todo-item is-in_progress"><svg class="pd-todo-glyph"[^>]*><circle[^>]*fill="currentColor"><\/circle><circle class="pd-todo-dot"/);
    assert.match(active, /is-completed"><svg class="pd-todo-glyph"[^>]*><circle[^>]*fill="currentColor"><\/circle><path class="pd-todo-check"/);
    assert.match(active, /is-pending"><svg class="pd-todo-glyph"[^>]*><circle class="pd-todo-ring"/);
    assert.match(active, /适配插件的任务列表<\/span><span class="pd-todo-ref">#2<\/span><span class="pd-todo-ref">← #1<\/span>/);
    assert.ok(active.includes(translate('todo.status.in_progress')), 'status is available to assistive technology');
    assert.equal((active.match(/pd-extension-widget-line/g) ?? []).length, 0, 'a parsed plan never repeats its raw text lines');

    // Finished plan: folded to one strip until the user opens it.
    const complete = render([{ key: 'pi-todo-widget', placement: 'aboveEditor', lines: ['Todo 6/6 completed · rev 31 · 3 more', '✓ 端到端验证发布与查询'], todo: parseTodoWidget(['Todo 6/6 completed · rev 31 · 3 more', '✓ 端到端验证发布与查询']) }]);
    assert.match(complete, /data-todo-state="complete"/);
    assert.match(complete, /class="pd-todo-head"[^>]*aria-expanded="false"/);
    assert.ok(complete.includes('6/6') && complete.includes(translate('todo.allDone')));
    assert.ok(!complete.includes('pd-todo-list') && !complete.includes('端到端验证发布与查询'), 'folded strips list nothing');
    assert.ok(complete.includes(translate('todo.expand')));

    // Every visible task shown: no hidden count, no revision tooltip.
    const fullLines = ['Todo 2/2 completed', '✓ Verify', '✓ Ship'];
    const full = render([{ key: 'pi-todo-widget', placement: 'aboveEditor', lines: fullLines, todo: parseTodoWidget(fullLines) }]);
    assert.match(full, /data-todo-state="complete"/);
    assert.ok(!full.includes('pd-todo-more') && !full.includes('计划版本'), 'nothing hidden and no revision to explain');
    assert.ok(!full.includes('pd-todo-list'), 'a finished plan still folds by default');
    // SSR always renders the server locale; the English strings are checked directly.
    assert.equal(translate('todo.progress', { done: '2', total: '2' }, 'en-US'), '2 of 2 completed');
    assert.equal(translate('todo.moreHidden', { count: '3' }, 'en-US'), '3 more');
    assert.equal(translate('todo.current', { subject: 'Verify' }, 'en-US'), 'Current: Verify');

    // Anything else keeps the plain text renderer, literally.
    const plain = render([{ key: 'pi-todo-widget', placement: 'aboveEditor', lines: ['Todo 1/3 completed', '✓ x', '<b>保持原始文本</b>'] }]);
    assert.equal((plain.match(/class="pd-extension-widget-line"/g) ?? []).length, 3);
    assert.ok(plain.includes('&lt;b&gt;保持原始文本&lt;/b&gt;'));
    assert.ok(!plain.includes('pd-todo-head'));
    // Other placements never leak into this slot.
    assert.equal(render([{ key: 'footer-note', placement: 'belowEditor', lines: ['Background task ready'] }]), '');
  } finally {
    await server.close();
  }
});
