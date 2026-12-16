// Real renderer with isolated storage and in-memory IPC; no user conversations are touched.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../sidebar-sections/scenarios.mjs
function installSidebarSectionsFixture(reset = false) {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const home = fixture.snapshot.cwd;
  const project = 'C:/sidebar-sections/project';
  const session = { id: 'section-session', path: `${home}/section-session.jsonl`, name: '区域开关验证对话',
    firstMessage: '验证隐藏和恢复', modified: '2026-10-01T12:00:00Z', messageCount: 2 };
  const state = window.__sidebarSectionsReview = { loads: [], unloads: [], path: session.path };
  const getAppInfo = bridge.getAppInfo;
  bridge.getAppInfo = async () => ({ ...await getAppInfo(), windowMode: 'full' });
  if (reset) {
    localStorage.removeItem('pi-desktop.sidebar-sections.v1');
    localStorage.setItem('pi-desktop.focused-chats', 'false');
    localStorage.setItem('pi-desktop:loaded-sessions', JSON.stringify([{ cwd: home, path: session.path }]));
    localStorage.setItem('pi-desktop.project-groups.v1', JSON.stringify([{ id: 'section-group', name: '保留的项目分组', projects: [] }]));
  }
  bridge.getDefaultWorkspace = async () => home;
  bridge.listConversationWorkspaces = async () => [home];
  bridge.listWorkspaces = async () => [project];
  bridge.listSessions = async cwd => cwd === home ? [structuredClone(session)] : [{ ...session, id: 'project-session', path: project + '/project-session.jsonl' }];
  bridge.listSessionsPage = async cwd => ({ sessions: await bridge.listSessions(cwd), total: 1, hasMore: false, revision: 1 });
  bridge.listSessionGroups = async () => [];
  bridge.listPinnedWorkspaces = async () => [];
  bridge.loadSession = async (_cwd, path) => { state.loads.push(path); };
  bridge.unloadSession = async path => { state.unloads.push(path); };
  bridge.sessionPreview = async () => ({ lastAssistant: '隐藏区域不删除对话。' });
  Object.assign(fixture.snapshot, { sessionId: session.id, sessionPath: session.path });
}

export default async function sidebarSectionsScenarios(review) {
  const q = JSON.stringify;
  const ids = ['loaded-sessions', 'recent-projects', 'project-groups', 'ungrouped-projects', 'unassigned-sessions'];
  const labels = ['已加载会话', '最近项目', '分组', '未分组', '无归属会话'];
  const configurable = ids.slice(0, -1);
  const region = id => id === 'loaded-sessions' || id === 'recent-projects' ? `.pd-${id}` : `.pd-sidebar-region[data-region-id="${id}"]`;
  const setting = id => `[data-setting="sidebar-${id}"]`;
  const exists = selector => `Boolean(document.querySelector(${q(selector)}))`;
  const stored = "JSON.parse(localStorage.getItem('pi-desktop.sidebar-sections.v1'))";
  const menu = '.pd-sidebar-popover[role="menu"]:not(.pd-sidebar-submenu)';
  const views = `${menu} [data-action="section-views"]`;
  const submenu = '.pd-sidebar-submenu';
  const choices = `${submenu} [role="menuitemcheckbox"]`;
  const fixture = reset => `(${installSidebarSectionsFixture.toString()})(${reset})`;
  const allVisible = ids.map(id => exists(region(id))).join(' && ');
  const configurableHidden = configurable.map(id => `!${exists(region(id))}`).join(' && ');
  const checked = label => `[...document.querySelectorAll(${q(choices)})].find(item => item.textContent.includes(${q(label)}))`;
  async function openSettings() {
    await review.click('.pd-settings-entry');
    await review.waitFor(exists(setting(ids[0])));
  }
  async function closeSettings() {
    await review.click('.pd-settings-header button[aria-label="关闭设置"]');
    await review.waitFor(`!${exists('.pd-settings-dialog')}`);
  }
  async function rightHeading(id) {
    const point = await review.evaluate(`(() => { const e = document.querySelector(${q(`${region(id)} .pd-sidebar-region-heading`)}); e.scrollIntoView({block:'nearest'}); const r = e.getBoundingClientRect(); return {x:r.left + 35,y:r.top + r.height/2}; })()`);
    await review.rightClick(point.x, point.y);
    await review.waitFor(exists(views));
    await review.assert(`!${exists(`${menu} [data-action="hide-region"]`)} && document.querySelector(${q(views)}).getAttribute('aria-haspopup') === 'menu'`, 'Region menus offer one expandable View item instead of a one-way Hide action');
  }
  async function closeMenus() {
    await review.key('Escape');
    await review.waitFor(`!${exists(submenu)} && ${exists(views)}`);
    await review.assert(`document.activeElement === document.querySelector(${q(views)})`, 'Closing the flyout returns focus to its View item');
    await review.key('Escape');
    await review.waitFor(`!${exists(menu)}`);
  }

  await review.reloadWithFixture(fixture(true));
  await review.viewport(1440, 1000);
  await review.reducedMotion(true);
  await review.waitFor(allVisible);
  await review.waitFor('window.__sidebarSectionsReview.loads.length === 1');
  await openSettings();
  for (const id of ids) await review.assert(`document.querySelector(${q(setting(id))}).getAttribute('aria-checked') === 'true'`, `${id} starts enabled in Settings`);
  await review.assert(`document.querySelector(${q(setting('unassigned-sessions'))}).disabled === true`, 'Unassigned sessions are always enabled in Settings');
  await review.evaluate(`document.querySelector(${q(setting(ids[0]))}).closest('.pd-settings-group').scrollIntoView({block:'center'})`);
  await review.screenshot('sidebar-sections-settings');
  await closeSettings();

  await rightHeading('loaded-sessions');
  await review.click(views);
  await review.waitFor(`document.querySelectorAll(${q(choices)}).length === ${ids.length}`);
  for (const label of labels) await review.assert(`${checked(label)}.getAttribute('aria-checked') === 'true'`, `${label} is checked in the View submenu`);
  await review.assert(`${checked('无归属会话')}.disabled === true`, 'The persistent unassigned section cannot be hidden from the View submenu');
  await review.screenshot('sidebar-section-views-submenu');
  for (const [index, id] of configurable.entries()) {
    await review.clickText(choices, labels[index]);
    await review.waitFor(`!${exists(region(id))}`);
    await review.assert(`${exists(views)} && ${exists(submenu)} && ${checked(labels[index])}.getAttribute('aria-checked') === 'false'`, 'The View menu stays open when its original region is hidden and supports further changes');
    await review.assert(`${stored}.hidden.includes(${q(id)})`, `${id} hidden state is saved`);
  }
  await review.waitFor('window.__sidebarSectionsReview.unloads.length === 1');
  await review.assert("JSON.parse(localStorage.getItem('pi-desktop:loaded-sessions')).length === 1", 'Hiding loaded sessions keeps the saved conversation list');
  await review.assert(`${configurableHidden} && ${exists(region('unassigned-sessions'))}`, 'Unassigned sessions remain available when every configurable view is hidden');
  await review.screenshot('sidebar-sections-unassigned-remains');
  await closeMenus();
  await review.key('Tab', { ctrl: true });
  await review.assert("!document.querySelector('[data-loaded-switcher]')", 'Ctrl+Tab remains disabled when the loaded-session view is hidden');
  await review.reloadWithFixture(fixture(false));
  await review.waitFor(`${configurableHidden} && ${exists(region('unassigned-sessions'))}`);
  await review.assert('window.__sidebarSectionsReview.loads.length === 0', 'A hidden loaded-session view does not preload on startup');

  // The always-visible section provides a recovery entry without visiting Settings.
  await rightHeading('unassigned-sessions');
  const viewPoint = await review.evaluate(`(() => { const r = document.querySelector(${q(views)}).getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
  await review.mouseMove(viewPoint.x, viewPoint.y);
  await review.waitFor(exists(submenu));
  for (const [index, id] of configurable.entries()) {
    await review.clickText(choices, labels[index]);
    await review.waitFor(exists(region(id)));
  }
  await review.waitFor('window.__sidebarSectionsReview.loads.length === 1');
  await review.assert(`${stored}.hidden.length === 0`, 'Restoring views clears their saved hidden flags');
  await review.assert("JSON.parse(localStorage.getItem('pi-desktop.project-groups.v1'))[0].name === '保留的项目分组'", 'View visibility never deletes project groups');
  await closeMenus();

  await openSettings();
  for (const [index, id] of configurable.entries()) {
    await review.fill('.pd-settings-search input', labels[index]);
    await review.clickText('.pd-settings-search-result span', labels[index]);
    await review.assert(`document.activeElement === document.querySelector(${q(setting(id))})`, `Settings search locates the ${id} switch`);
    await review.click(setting(id));
    await review.waitFor(`!${exists(region(id))}`);
    await review.click(setting(id));
    await review.waitFor(exists(region(id)));
  }
  await review.assert(`document.querySelector(${q(setting('unassigned-sessions'))}).disabled === true && document.querySelector(${q(setting('unassigned-sessions'))}).getAttribute('aria-checked') === 'true'`, 'Settings cannot disable unassigned sessions');
  await closeSettings();

  await review.click(`${region('project-groups')} [aria-label="新建分组"]`);
  await review.waitFor(exists('.pd-sidebar-inline-group-form'));
  await openSettings();
  await review.click(setting('project-groups'));
  await review.assert(`!${exists('.pd-sidebar-inline-group-form')}`, 'Hiding groups through Settings also hides an open new-group form');
  await review.click(setting('project-groups'));
  await closeSettings();
  if (await review.evaluate(exists('.pd-sidebar-inline-group-form'))) await review.click('.pd-sidebar-inline-group-form [aria-label="取消"]');

  // Keyboard users can enter and leave the submenu without closing its parent.
  await review.evaluate(`document.querySelector(${q(`${region('project-groups')} .pd-sidebar-region-heading`)}).focus()`);
  await review.key('F10', { shift: true });
  await review.waitFor(exists(views));
  await review.key('ArrowRight');
  await review.waitFor(exists(submenu));
  await review.assert(`document.activeElement === document.querySelector(${q(choices + ':not(:disabled)')})`, 'ArrowRight enters the View submenu');
  await review.key('End');
  await review.assert(`document.activeElement === ${checked('未分组')}`, 'Keyboard traversal skips the locked unassigned view');
  await review.key('Escape');
  await review.assert(`!${exists(submenu)} && document.activeElement === document.querySelector(${q(views)})`, 'Escape closes only the flyout and restores parent focus');
  await review.key('Enter');
  await review.waitFor(exists(submenu));
  await closeMenus();

  // Old saved preferences are tolerated, including users who previously hid every section.
  await review.evaluate(`localStorage.setItem('pi-desktop.sidebar-sections.v1', JSON.stringify({collapsed:[],heights:{},hidden:['unassigned-sessions']}))`);
  await review.reloadWithFixture(fixture(false));
  await review.waitFor(allVisible);
  await review.assert(exists(`${region('unassigned-sessions')} [data-session-path]`), 'A legacy hidden flag does not suppress unassigned conversations after restart');
  await rightHeading('unassigned-sessions');
  await review.click(views);
  await review.waitFor(exists(submenu));
  await review.assert(`${checked('无归属会话')}.disabled && ${checked('无归属会话')}.getAttribute('aria-checked') === 'true'`, 'Legacy hidden preferences still produce a checked, locked View entry');
  await review.screenshot('sidebar-sections-restored');
  await closeMenus();
}
