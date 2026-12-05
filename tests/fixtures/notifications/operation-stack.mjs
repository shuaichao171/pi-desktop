// Built renderer, trusted input, and in-memory archive operations only.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../notifications/operation-stack.mjs
function installOperationStackFixture(timeoutSeconds = 0) {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const clone = value => structuredClone(value);
  const cwd = 'C:\\notice-stack-review\\project';
  const rows = Array.from({ length: 6 }, (_, index) => ({
    id: `notice-${index + 1}`, path: `${cwd}\\notice-${index + 1}.jsonl`,
    name: `归档提示 ${index + 1}：连续归档多条对话时，通知应该折叠在一起，仍可展开查看并单独撤销操作。`,
    firstMessage: `归档堆叠检查 ${index + 1}`, modified: new Date(Date.now() - index * 1000).toISOString(),
    messageCount: 2, pinned: true, archived: false,
  }));
  const active = { id: 'keep', path: `${cwd}\\keep.jsonl`, name: '保留当前对话', firstMessage: '检查归档通知的折叠显示', modified: new Date().toISOString(), messageCount: 2, archived: false };
  rows.push(active);
  const state = window.__operationStackReview = { rows, writes: [], navigation: [] };
  bridge.getDefaultWorkspace = async () => 'C:\\notice-stack-review\\home';
  bridge.listConversationWorkspaces = async () => [];
  bridge.listWorkspaces = async () => [cwd];
  bridge.listSessions = async workspace => workspace === cwd ? clone(rows) : [];
  bridge.listSessionGroups = async () => [];
  bridge.listPinnedWorkspaces = async () => [];
  bridge.updateSessionMeta = async (path, patch) => {
    state.writes.push({ path, patch: clone(patch) });
    const row = rows.find(item => item.path === path);
    if (!row) throw new Error('Unexpected archive target');
    Object.assign(row, patch);
  };
  bridge.switchSession = async path => { state.navigation.push(path); };
  Object.assign(fixture.snapshot, {
    cwd, sessionId: active.id, sessionPath: active.path, status: 'idle', activities: [], runs: [], error: null,
    messages: [
      { id: 'notice-stack-user', role: 'user', order: 0, status: 'done', text: '连续归档多条对话，通知不要遮住整个聊天区域。' },
      { id: 'notice-stack-answer', role: 'assistant', order: 1, status: 'done', text: '最新通知显示在输入框上方，其余通知收进同一叠卡片，展开后仍可分别撤销。' },
    ], historyTotal: 2,
  });
  localStorage.setItem('pi-desktop.sidebar-width', '274');
  localStorage.setItem('pi-desktop.sidebar-organization.v1', JSON.stringify({ mode: 'grouped', filter: 'all', sort: 'newest', collapsed: [] }));
  localStorage.setItem('pi-desktop:operation-notice-timeout', String(timeoutSeconds));
  localStorage.setItem('pi-desktop.theme', 'dark');
}

export default async function operationStackScenarios(review) {
  const q = JSON.stringify, state = 'window.__operationStackReview';
  const stack = '.pd-composer-notice-stack .pd-operation-feedback';
  const list = `${stack} .pd-operation-feedback-list`;
  const cards = `${stack} .pd-operation-notice`;
  const toggle = `${stack} .pd-operation-feedback-toggle`;
  const row = id => `.pd-session-item[data-session-path$="${id}.jsonl"]`;
  const card = id => `${stack} .pd-operation-notice[data-operation-id$="${id}.jsonl"]`;
  const expanded = `document.querySelector(${q(stack)})?.classList.contains('is-expanded')`;
  const count = `document.querySelectorAll(${q(cards)}).length`;
  const moveTo = async selector => {
    const point = await review.evaluate(`(() => { const node = document.querySelector(${q(selector)}); if (!node) throw new Error('Missing hover target'); node.scrollIntoView({ block: 'nearest' }); const rect = node.getBoundingClientRect(); return { x: rect.left + Math.min(48, rect.width / 2), y: rect.top + rect.height / 2 }; })()`);
    await review.mouseMove(point.x, point.y);
  };
  const leaveStack = async () => {
    await review.mouseMove(400, 100);
    await review.evaluate(`document.querySelector('.pd-composer-shell > textarea').focus()`);
    await review.waitFor(`!${expanded}`);
  };
  const archive = async id => {
    await review.waitFor(`Boolean(document.querySelector(${q(row(id))}))`);
    await moveTo(row(id));
    await review.click(`${row(id)} [data-session-action="archive"]`);
    await review.waitFor(`${state}.rows.find(item => item.id === ${q(id)}).archived === true && document.querySelector(${q(card(id))})?.classList.contains('is-success')`);
  };
  const bounded = `(() => {
    const body = document.querySelector(${q(list)}), region = document.querySelector(${q(stack)});
    const b = body.getBoundingClientRect(), r = region.getBoundingClientRect();
    return b.height <= Math.min(innerHeight * .4, 360) + 2 && body.scrollHeight > body.clientHeight
      && r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0
      && r.bottom <= document.querySelector('.pd-composer-shell').getBoundingClientRect().top
      && document.documentElement.scrollWidth <= innerWidth;
  })()`;

  await review.viewport(1440, 1000);
  await review.reloadWithFixture(`(${installOperationStackFixture.toString()})()`);
  await review.reducedMotion(true);
  await review.waitFor(`Boolean(document.querySelector(${q(row('notice-1'))}))`);
  await review.evaluate(`${state}.composerTop = document.querySelector('.pd-composer-shell').getBoundingClientRect().top`);
  for (let index = 1; index <= 6; index++) await archive(`notice-${index}`);
  await leaveStack();
  await review.assert(`${count} === 6 && ${state}.writes.length === 6 && ${state}.navigation.length === 0`, 'Six real archive actions keep six independent recovery notices without changing conversations');
  await review.assert(`(() => {
    const region = document.querySelector(${q(stack)}), entries = [...region.querySelectorAll('.pd-operation-notice')];
    const newest = entries[0], r = region.getBoundingClientRect(), n = newest.getBoundingClientRect();
    const painted = entries.filter(entry => entry.getClientRects().length && getComputedStyle(entry).visibility !== 'hidden' && getComputedStyle(entry).display !== 'none' && getComputedStyle(entry).opacity !== '0');
    return !region.classList.contains('is-expanded') && newest.dataset.operationId.endsWith('notice-6.jsonl')
      && r.height <= n.height + 80 && painted.length <= 3
      && entries.slice(1).every(entry => entry.inert && entry.getAttribute('aria-hidden') === 'true')
      && document.querySelector(${q(toggle)}).getAttribute('aria-expanded') === 'false'
      && Math.abs(document.querySelector('.pd-composer-shell').getBoundingClientRect().top - ${state}.composerTop) < 1;
  })()`, 'The newest notice stays in front while six results occupy only one card and a small stack preview');
  await review.evaluate(`document.querySelector(${q(card('notice-1') + ' .pd-operation-notice-close')}).focus()`);
  await review.assert(`document.activeElement.matches('.pd-composer-shell > textarea') && !${expanded}`, 'Collapsed background actions cannot take keyboard focus or accidentally expand the stack');
  await review.screenshot('operation-notices-collapsed');

  await review.evaluate(`${state}.newestBottom = document.querySelector(${q(card('notice-6'))}).getBoundingClientRect().bottom`);
  await moveTo(card('notice-6'));
  await review.waitFor(expanded);
  await review.assert(bounded, 'Expanding six archive notices produces a scrollable list bounded to 40vh instead of covering the conversation');
  await review.assert(`Math.abs(document.querySelector(${q(card('notice-6'))}).getBoundingClientRect().bottom - ${state}.newestBottom) < 2 && [...document.querySelectorAll(${q(cards)})].every(entry => !entry.inert && entry.getAttribute('aria-hidden') !== 'true')`, 'Expansion keeps the latest card anchored above the input and exposes each recovery action');
  await review.screenshot('operation-notices-expanded');
  await review.click(`${card('notice-1')} .pd-operation-notice-retry`);
  await review.waitFor(`${state}.rows.find(item => item.id === 'notice-1').archived === false && document.querySelector(${q(card('notice-1'))}).textContent.includes('已撤销')`);
  await review.assert(`${state}.writes.length === 7 && ${state}.writes.at(-1).path.endsWith('notice-1.jsonl') && ${state}.writes.at(-1).patch.archived === false && ${state}.rows.filter(item => item.archived).length === 5`, 'Undo on an older expanded card restores only its own archived conversation');
  await review.click(`${card('notice-2')} .pd-operation-notice-close`);
  await review.waitFor(`${count} === 5`);
  await review.assert(`${state}.writes.length === 7 && ${state}.rows.find(item => item.id === 'notice-2').archived === true && !document.querySelector(${q(card('notice-2'))})`, 'Closing an older card dismisses only its notification and leaves the archive operation intact');
  await review.record('focus-after-dismissing-scrolled-old-notice', `(() => {
    const active = document.activeElement, body = document.querySelector(${q(list)});
    return { noticeId: active.closest('.pd-operation-notice')?.dataset.operationId,
      scrollTop: body.scrollTop, activeRect: active.getBoundingClientRect().toJSON(), listRect: body.getBoundingClientRect().toJSON() };
  })()`);
  await review.assert(`(() => {
    const active = document.activeElement, body = document.querySelector(${q(list)});
    const rect = active.getBoundingClientRect(), viewport = body.getBoundingClientRect();
    return body.contains(active) && active.matches('.pd-operation-notice-close')
      && rect.top >= viewport.top - 1 && rect.bottom <= viewport.bottom + 1
      && Math.abs(document.querySelector('.pd-composer-shell').getBoundingClientRect().top - ${state}.composerTop) < 1;
  })()`, 'Dismissing an old notice keeps the transferred focus visible without moving the composer');
  await review.screenshot('operation-notices-dismiss-old-focus');

  // Focus expands the group for keyboard users; the toggle can still explicitly collapse it.
  await leaveStack();
  await review.evaluate(`document.querySelector(${q(toggle)}).focus()`);
  await review.waitFor(expanded);
  await review.key('Enter');
  await review.waitFor(`!${expanded}`);
  await review.assert(`document.querySelector(${q(toggle)}).getAttribute('aria-expanded') === 'false' && [...document.querySelectorAll(${q(cards)})].slice(1).every(entry => entry.inert)`, 'The keyboard toggle collapses the stack without exposing hidden tab stops');

  await leaveStack();
  await review.viewport(680, 800);
  await review.assert(`(() => { const r = document.querySelector(${q(stack)}).getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 1 && r.bottom <= document.querySelector('.pd-composer-shell').getBoundingClientRect().top && document.documentElement.scrollWidth <= innerWidth; })()`, 'A narrow window keeps the collapsed group within the composer width');
  await review.screenshot('operation-notices-narrow-collapsed');
  // A touch press happens before browser focus, then produces a click. Focus must not invert that first tap.
  await review.evaluate(`document.querySelector(${q(toggle)}).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 1 }))`);
  await review.evaluate(`document.querySelector(${q(toggle)}).focus()`);
  await review.waitFor(expanded);
  await review.evaluate(`document.querySelector(${q(toggle)}).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))`);
  await review.assert(expanded, 'The first touch-style press expands once even though focus arrives before click');
  await leaveStack();
  await moveTo(`${cards}:first-child`);
  await review.waitFor(expanded);
  await review.assert(bounded, 'The expanded narrow stack stays scrollable and within the viewport');
  await review.screenshot('operation-notices-narrow-expanded');

  // A separate short-lived fixture proves that expansion pauses every card, not just the hovered one.
  await review.viewport(1440, 1000);
  await review.reloadWithFixture(`(${installOperationStackFixture.toString()})(3)`);
  await review.reducedMotion(true);
  await archive('notice-1');
  await archive('notice-2');
  await moveTo(card('notice-2'));
  await review.waitFor(expanded);
  await review.evaluate('new Promise(resolve => setTimeout(resolve, 3300))');
  await review.assert(`${count} === 2`, 'Expanding the stack pauses the countdown of older cards as well as the front one');
  await leaveStack();
  await review.waitFor(`!document.querySelector(${q(stack)})`);
  await review.assert(`${state}.writes.length === 2 && ${state}.navigation.length === 0`, 'Leaving resumes dismissal without changing the completed archive operations');
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; return { x: 400, y: 400 }; };
  const noop = async () => {};
  await operationStackScenarios({
    evaluate: async value => compile(value), reloadWithFixture: async value => compile(value),
    waitFor: async value => compile(value), assert: async value => compile(value),
    record: async (_name, value) => compile(value),
    viewport: noop, reducedMotion: noop, mouseMove: noop, click: noop, key: noop, screenshot: noop,
  });
  console.log(`Prepared ${count} operation-notice expressions; no browser launched.`);
}
