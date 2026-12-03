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
  bridge.listSessions = async cwd => cwd === home ? [structuredClone(session)] : [];
  bridge.listSessionsPage = async cwd => ({ sessions: await bridge.listSessions(cwd), total: cwd === home ? 1 : 0, hasMore: false, revision: 1 });
  bridge.listSessionGroups = async () => [];
  bridge.listPinnedWorkspaces = async () => [];
  bridge.loadSession = async (_cwd, path) => { state.loads.push(path); };
  bridge.unloadSession = async path => { state.unloads.push(path); };
  bridge.sessionPreview = async () => ({ lastAssistant: '隐藏区域不删除对话。' });
  Object.assign(fixture.snapshot, { sessionId: session.id, sessionPath: session.path });
}

export default async function sidebarSectionsScenarios(review) {
  const q = JSON.stringify;
  const ids = ['loaded-sessions', 'project-groups', 'ungrouped-projects', 'unassigned-sessions'];
  const labels = ['已加载会话', '分组', '未分组', '无归属会话'];
  const region = id => id === 'loaded-sessions' ? '.pd-loaded-sessions' : `.pd-sidebar-region[data-region-id="${id}"]`;
  const setting = id => `[data-setting="sidebar-${id}"]`;
  const exists = selector => `Boolean(document.querySelector(${q(selector)}))`;
  const stored = "JSON.parse(localStorage.getItem('pi-desktop.sidebar-sections.v1'))";
  const menu = '.pd-sidebar-popover[role="menu"]';
  const hide = `${menu} [data-action="hide-region"]`;
  const fixture = reset => `(${installSidebarSectionsFixture.toString()})(${reset})`;
  const allVisible = ids.map(id => exists(region(id))).join(' && ');
  const allHidden = ids.map(id => `!${exists(region(id))}`).join(' && ');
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
    await review.waitFor(exists(hide));
  }

  await review.reloadWithFixture(fixture(true));
  await review.viewport(1440, 1000);
  await review.reducedMotion(true);
  await review.waitFor(allVisible);
  await review.waitFor('window.__sidebarSectionsReview.loads.length === 1');
  await review.assert(allVisible, 'All four sidebar sections are enabled by default');
  await openSettings();
  for (const id of ids) await review.assert(`document.querySelector(${q(setting(id))}).getAttribute('aria-checked') === 'true'`, `${id} starts enabled in Settings`);
  await review.evaluate(`document.querySelector(${q(setting(ids[0]))}).closest('.pd-settings-group').scrollIntoView({block:'center'})`);
  await review.screenshot('sidebar-sections-settings');
  await closeSettings();

  for (const [index, id] of ids.entries()) {
    await rightHeading(id);
    await review.assert(`document.querySelector(${q(hide)}).textContent.includes(${q(labels[index])})`, 'The region menu names its own section');
    if (index === 0) await review.screenshot('sidebar-section-context-menu');
    await review.click(hide);
    await review.waitFor(`!${exists(region(id))}`);
    await review.assert(`${stored}.hidden.includes(${q(id)})`, `${id} hidden state is saved`);
  }
  await review.assert('window.__sidebarSectionsReview.unloads.length === 1', 'Disabling loaded sessions unpins its background context');
  await review.assert("JSON.parse(localStorage.getItem('pi-desktop:loaded-sessions')).length === 1", 'Disabling keeps the saved loaded-session list');
  await review.assert(`${allHidden} && document.querySelector('.pd-sidebar-regions').textContent.includes('所有区域均已隐藏')`, 'Hiding all sections shows a recovery hint');
  await review.key('Tab', { ctrl: true });
  await review.assert("!document.querySelector('[data-loaded-switcher]')", 'Ctrl+Tab does not open the switcher when loaded sessions are disabled');
  await review.assert(`(() => { const element = document.querySelector('.pd-sidebar-regions > .pd-session-empty'); const range = document.createRange(); range.selectNodeContents(element); const text = range.getBoundingClientRect(), box = element.getBoundingClientRect(); return text.right <= box.right + 1 && text.bottom <= box.bottom + 1; })()`, 'The full recovery hint fits within the default-width sidebar');
  await review.screenshot('sidebar-sections-all-hidden');
  await review.reloadWithFixture(fixture(false));
  await review.assert(allHidden, 'Disabled sections stay hidden after a renderer restart');
  await review.assert('window.__sidebarSectionsReview.loads.length === 0', 'A disabled loaded section does not preload on startup');
  await openSettings();
  for (const id of ids) {
    await review.assert(`document.querySelector(${q(setting(id))}).getAttribute('aria-checked') === 'false'`, `${id} remains disabled in Settings after restart`);
    await review.click(setting(id));
    await review.waitFor(exists(region(id)));
  }
  await review.assert('window.__sidebarSectionsReview.loads.length === 1', 'Re-enabling restores the saved loaded conversation');
  await review.assert(`${stored}.hidden.length === 0`, 'Restoring all sections clears saved hidden state');
  await review.assert("JSON.parse(localStorage.getItem('pi-desktop.project-groups.v1'))[0].name === '保留的项目分组'", 'Hiding and restoring leaves project groups intact');

  for (const [index, id] of ids.entries()) {
    await review.fill('.pd-settings-search input', labels[index]);
    await review.clickText('.pd-settings-search-result span', labels[index]);
    await review.assert(`document.activeElement === document.querySelector(${q(setting(id))})`, `Settings search locates the ${id} switch`);
    await review.click(setting(id));
    await review.waitFor(`!${exists(region(id))}`);
    await review.click(setting(id));
    await review.waitFor(exists(region(id)));
  }
  await closeSettings();
  await review.assert(allVisible, 'Settings switches independently hide and restore every section');

  await review.click(`${region('project-groups')} [aria-label="新建分组"]`);
  await review.waitFor(exists('.pd-sidebar-inline-group-form'));
  await openSettings();
  await review.click(setting('project-groups'));
  await review.assert(`!${exists('.pd-sidebar-inline-group-form')}`, 'Hiding groups through Settings also hides an open new-group form');
  await review.click(setting('project-groups'));
  await closeSettings();
  if (await review.evaluate(exists('.pd-sidebar-inline-group-form'))) await review.click('.pd-sidebar-inline-group-form [aria-label="取消"]');

  // A keyboard menu must target the region rather than a child project/session.
  await review.evaluate(`document.querySelector(${q(`${region('project-groups')} .pd-sidebar-region-heading`)}).focus()`);
  await review.key('F10', { shift: true });
  await review.waitFor(exists(hide));
  await review.key('Enter');
  await review.waitFor(`!${exists(region('project-groups'))}`);
  await review.click('.pd-sidebar-organize-actions [aria-label="视图选项"]');
  await review.waitFor(exists('[role="menuitemcheckbox"]'));
  await review.clickText('[role="menuitemcheckbox"]', '分组');
  await review.key('Escape');
  await review.waitFor(allVisible);
  await review.reloadWithFixture(fixture(false));
  await review.assert(allVisible, 'Restoring through View options persists across restart');
  await review.screenshot('sidebar-sections-restored');
}
