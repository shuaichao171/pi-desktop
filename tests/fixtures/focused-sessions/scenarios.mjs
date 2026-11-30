// Isolated renderer verification; all conversations and IPC writes stay in memory.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../focused-sessions/scenarios.mjs
function installFocusedSessionsFixture(options = {}) {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const clone = value => structuredClone(value);
  const home = fixture.snapshot.cwd;
  const project = 'C:/focused-sessions/MapPreview';
  const now = Date.now();
  const row = (id, name, extra = {}) => ({
    id, path: `${home}/${id}.jsonl`, name, firstMessage: `请继续处理${name}，检查实际效果并给出下一步建议。`,
    modified: new Date(now - 3600_000).toISOString(), messageCount: 4, ...extra,
  });
  const rows = options.empty ? [] : [
    row('current', '当前打开的聊天', { modified: new Date(now - 30 * 86400_000).toISOString() }),
    row('pinned', '地图预览的长期计划', { pinned: true }),
    row('running', '正在生成地图预览', { runtime: { phase: 'running' } }),
    row('unread', '地图预览已完成，请检查效果', { unread: true, unreadAt: now - 12000 }),
    row('failed', '构建失败，需要检查依赖', { runtime: { phase: 'failed', message: '依赖解析失败，请检查版本配置。' } }),
    row('waiting-input', '视频策划还需要补充信息', { runtime: { phase: 'waiting-input', message: '希望视频采用哪一种配音风格？' } }),
    row('waiting-approval', '等待确认项目变更', { runtime: { phase: 'waiting-approval', message: '请确认是否应用准备好的改动。' } }),
    row('archived', '归档的未读聊天', { archived: true, unread: true }),
    row('old', '很久以前的普通聊天', { modified: new Date(now - 30 * 86400_000).toISOString() }),
    ...Array.from({ length: 7 }, (_, index) => row(`recent-${index}`, `最近的聊天 ${index + 1}`, { modified: new Date(now - (index + 1) * 7200_000).toISOString() })),
  ];
  const projectRows = options.empty ? [] : [{ ...row('project-unread', '跨项目的代码审查结果', { unread: true }), path: `${project}/project-unread.jsonl` }];
  const state = window.__focusedSessionsReview = { home, project, rows, projectRows, meta: [], switches: [] };
  const find = path => [...rows, ...projectRows].find(entry => entry.path === path);
  bridge.getDefaultWorkspace = async () => home;
  bridge.listConversationWorkspaces = async () => [home];
  bridge.listWorkspaces = async () => [project];
  bridge.listSessions = async cwd => clone(cwd === project ? projectRows : cwd === home ? rows : []);
  bridge.listSessionGroups = async () => [];
  bridge.listPinnedWorkspaces = async () => [];
  bridge.sessionPreview = async (_cwd, path) => ({ lastAssistant: `最新进展：${find(path)?.name ?? '聊天'}。已整理当前结果，可以继续讨论下一步。` });
  bridge.updateSessionMeta = async (path, patch) => {
    state.meta.push([path, clone(patch)]);
    const target = find(path);
    if (target) Object.assign(target, patch);
  };
  bridge.switchWorkspace = async cwd => { state.switches.push({ cwd }); };
  bridge.switchSession = async path => {
    const target = find(path);
    if (!target) throw new Error('Unknown fixture conversation');
    const cwd = projectRows.includes(target) ? project : home;
    state.switches.push({ path });
    Object.assign(fixture.snapshot, {
      cwd, sessionId: target.id, sessionPath: path, status: 'idle',
      messages: [{ id: `user-${target.id}`, order: 1, role: 'user', status: 'done', text: target.firstMessage }],
      activities: [], runs: [], historyTotal: 1, error: null,
    });
    fixture.emitAgent({ type: 'reset', cwd });
    fixture.emitAgent({ ...clone(fixture.snapshot), type: 'ready' });
    fixture.emitAgent({ type: 'status', status: 'idle' });
  };
  Object.assign(fixture.snapshot, {
    cwd: home, sessionId: options.empty ? 'empty-draft' : 'current', sessionPath: options.empty ? null : rows[0].path,
    status: 'idle', messages: [], activities: [], runs: [], historyTotal: 0, error: null,
  });
  fixture.emitAgent({ ...clone(fixture.snapshot), type: 'ready' });
  fixture.emitAgent({ type: 'status', status: 'idle' });
}

export default async function focusedSessionsScenarios(review) {
  const q = JSON.stringify;
  const toggle = '.pd-sidebar-focus-toggle';
  const list = '.pd-sidebar-priorities';
  const items = '.pd-priority-item[data-session-path]';
  const item = id => `.pd-priority-item[data-session-path$="/${id}.jsonl"]`;
  const source = options => `(${installFocusedSessionsFixture.toString()})(${q(options ?? {})});`;
  const titles = `[...document.querySelectorAll('${items}')].map(row => row.dataset.sessionPath.split('/').pop().replace('.jsonl', ''))`;
  const chooseFilter = async label => {
    await review.click('.pd-sidebar-organize-actions button[aria-label="视图选项"]');
    await review.clickText('.pd-sidebar-popover button', label);
    // Closing with Escape works whether the option keeps its menu open or dismisses it.
    await review.key('Escape');
  };
  await review.waitFor('window.__modelReview?.ready === true && Boolean(document.querySelector(".pd-activity-bar"))');
  await review.viewport(1440, 1000);
  await review.reducedMotion(true);
  await review.reloadWithFixture(source());
  await review.waitFor(`Boolean(document.querySelector('${toggle}')) && document.querySelectorAll('.pd-session-item[data-session-path]').length > 0`);
  await review.assert(`(() => {
    const actions = document.querySelector('.pd-sidebar-organize-actions');
    const buttons = [...actions.querySelectorAll('button')];
    return buttons.findIndex(button => button.matches('.pd-sidebar-new-session')) < buttons.findIndex(button => button.matches('${toggle}')) && buttons.findIndex(button => button.matches('${toggle}')) < buttons.findIndex(button => button.getAttribute('aria-label') === '视图选项');
  })()`, 'Focus action sits between new conversation and view options');
  await review.click(toggle);
  await review.waitFor(`document.querySelector('${toggle}')?.getAttribute('aria-pressed') === 'true' && document.querySelectorAll('${items}').length >= 8`);
  await review.waitFor(`Boolean(document.querySelector(${q(item('project-unread'))}))`);
  await review.assert(`document.querySelector('${list}').textContent.includes('优先事项')`, 'Focus view shows the priorities heading');
  await review.assert(`(() => { const ids = ${titles}; return ids.indexOf('waiting-approval') < ids.indexOf('failed') && ids.indexOf('waiting-input') < ids.indexOf('failed') && ids.indexOf('failed') < ids.indexOf('unread') && ids.indexOf('unread') < ids.indexOf('running') && ids.indexOf('running') < ids.indexOf('pinned'); })()`, 'Actionable conversations precede unread results, running work, and pinned work');
  await review.assert(`(() => { const ids = ${titles}; return !ids.includes('archived') && !ids.includes('old') && ids.filter(id => id.startsWith('recent-')).length === 5 && ids.includes('project-unread'); })()`, 'Focus spans projects, excludes archived and stale history, and limits recent fallbacks');
  await review.assert(`Boolean(document.querySelector('${list} .pd-priority-title')) && Boolean(document.querySelector('${list} .pd-priority-preview')?.textContent.trim())`, 'Priority rows show both a title and a readable preview');
  for (const theme of ['dark', 'light']) {
    // Use the product setting: AppShell updates data-theme, color-scheme and any
    // inline palette tokens together. Editing only data-theme can leave stale colors.
    await review.click('.pd-settings-entry');
    await review.clickText('.pd-settings-nav button', '外观');
    await review.clickText('.pd-appearance-choice', theme === 'dark' ? '深色' : '浅色');
    await review.click('.pd-settings-header button[aria-label="关闭设置"]');
    await review.waitFor(`document.documentElement.dataset.theme === ${q(theme)} && document.documentElement.style.colorScheme === ${q(theme)} && !document.querySelector('.pd-settings-overlay')`);
    await review.record(`focused-sessions-${theme}-colors`, `({ theme: document.documentElement.dataset.theme, sidebarBackground: getComputedStyle(document.querySelector('.pd-sidebar')).backgroundColor, text: getComputedStyle(document.querySelector('${list}')).color })`);
    await review.mouseMove(950, 800);
    await review.screenshot(`focused-sessions-${theme}`);
  }

  await chooseFilter('需要关注');
  await review.assert(`(() => { const ids = ${titles}; return ids.includes('waiting-approval') && ids.includes('failed') && ids.includes('unread') && !ids.includes('running') && !ids.includes('pinned'); })()`, 'Attention filter keeps only conversations needing review or a response');
  await chooseFilter('进行中');
  await review.assert(`JSON.stringify(${titles}) === JSON.stringify(['running'])`, 'Running filter excludes idle and unread work');
  await chooseFilter('已置顶');
  await review.assert(`JSON.stringify(${titles}) === JSON.stringify(['pinned'])`, 'Pinned filter shows pinned conversations');
  await chooseFilter('全部优先事项');

  await review.click(`${item('unread')} .pd-priority-open`);
  await review.waitFor(`window.__focusedSessionsReview.switches.some(entry => entry.path?.endsWith('/unread.jsonl')) && window.__focusedSessionsReview.meta.some(([path, patch]) => path.endsWith('/unread.jsonl') && patch.unread === false)`);
  await review.assert(`document.querySelector(${q(`${item('unread')} .pd-priority-open`)})?.getAttribute('aria-current') === 'page'`, 'Opening unread work clears its unread marker and retains the current row');
  await review.click(toggle);
  await review.waitFor(`!document.querySelector('${list}') && Boolean(document.querySelector('.pd-sidebar-regions'))`);
  await review.assert(`document.querySelector('${toggle}').getAttribute('aria-pressed') === 'false'`, 'Toggling focus off restores the project view');
  await review.click('.pd-activity-plugins');
  await review.waitFor(`Boolean(document.querySelector('.pd-plugins-page'))`);
  await review.key('u', { ctrl: true, alt: true });
  await review.waitFor(`Boolean(document.querySelector('${list}'))`);
  await review.assert(`document.querySelector('.pd-plugins-page').closest('.pd-page-host').hidden && document.querySelector('${list}').getBoundingClientRect().width > 0`, 'Focus shortcut returns from plugins and reveals priorities');
  await review.reloadWithFixture(source());
  await review.waitFor(`Boolean(document.querySelector('${list}')) && document.querySelectorAll('${items}').length >= 8`);
  await review.assert(`document.querySelector('${toggle}').getAttribute('aria-pressed') === 'true'`, 'Focus preference survives a renderer reload');

  // Reach the supported minimum via the real keyboard resizing control.
  await review.evaluate(`document.querySelector('.pd-sidebar-resize').focus()`);
  for (let index = 0; index < 12; index++) await review.key('ArrowLeft');
  await review.assert(`Number(document.querySelector('.pd-sidebar-resize').getAttribute('aria-valuenow')) === 232`, 'Sidebar reaches its supported minimum width');
  await review.assert(`(() => { const side = document.querySelector('.pd-sidebar').getBoundingClientRect(); return [...document.querySelectorAll('.pd-sidebar-organize-actions button, ${list} .pd-priority-open')].every(button => { const rect = button.getBoundingClientRect(); return rect.left >= side.left - 1 && rect.right <= side.right + 1; }); })()`, 'Focus toolbar and rows fit the 232 px sidebar');
  await review.screenshot('focused-sessions-min-width');
  await review.key('b', { ctrl: true });
  await review.key('u', { ctrl: true, alt: true });
  await review.assert(`!document.querySelector('.pd-sidebar').classList.contains('is-collapsed')`, 'Focus shortcut reveals a collapsed sidebar');

  // The base fixture's locale initialization runs first. These overrides run
  // afterward, still before React mounts, and exercise real persisted settings.
  await review.reloadWithFixture(`${source()}\nlocalStorage.setItem('pi-desktop.locale', 'en-US'); localStorage.setItem('pi-desktop.focused-chats', 'false'); localStorage.setItem('pi-desktop.sidebar-width', '232');`);
  await review.waitFor(`document.querySelector('${toggle}')?.getAttribute('aria-pressed') === 'false' && document.querySelector('.pd-sidebar-new-session')?.getAttribute('aria-label') === 'New conversation'`);
  await review.assert(`Number(document.querySelector('.pd-sidebar-resize').getAttribute('aria-valuenow')) === 232`, 'English project view uses the minimum supported sidebar width');
  await review.assert(`(() => {
    const side = document.querySelector('.pd-sidebar').getBoundingClientRect();
    const toolbar = document.querySelector('.pd-sidebar-organize-toolbar');
    const buttons = [...toolbar.querySelectorAll('button')];
    return toolbar.scrollWidth <= toolbar.clientWidth + 1 && buttons.every((button, index) => {
      const rect = button.getBoundingClientRect();
      const icon = button.querySelector('svg')?.getBoundingClientRect();
      const previous = buttons[index - 1]?.getBoundingClientRect();
      return rect.width > 0 && rect.left >= side.left - 1 && rect.right <= side.right + 1 && (!previous || previous.right <= rect.left + 1) && (!icon || (icon.width > 0 && icon.left >= rect.left - 1 && icon.right <= rect.right + 1));
    });
  })()`, 'English toolbar labels may truncate while all actions and icons remain within the 232 px sidebar without overlap');
  await review.mouseMove(950, 800);
  await review.screenshot('focused-sessions-english-project-min-width');

  await review.reloadWithFixture(`${source({ empty: true })}\nlocalStorage.setItem('pi-desktop.locale', 'zh-CN');`);
  if (await review.evaluate(`document.querySelector('${toggle}').getAttribute('aria-pressed') !== 'true'`)) await review.click(toggle);
  await review.waitFor(`Boolean(document.querySelector('${list}')) && !document.querySelector('${items}')`);
  await review.assert(`document.querySelector('${list}').textContent.trim().length > '优先事项'.length`, 'Empty priorities explain the state instead of leaving a blank panel');
  await review.screenshot('focused-sessions-empty');
}
