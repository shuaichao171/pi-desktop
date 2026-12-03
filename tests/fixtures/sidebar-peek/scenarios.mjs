// Renderer-only fixtures: exercise pointer interactions without real IPC or user data.
function installSidebarPeekFixture() {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const cwd = fixture.snapshot.cwd;
  const session = { id: 'peek-session', path: `${cwd}/peek-session.jsonl`, name: '悬停预览中的对话', firstMessage: '检查临时侧栏', modified: '2026-10-01T00:00:00Z', messageCount: 2 };
  bridge.listSessions = async () => [structuredClone(session)];
  Object.assign(fixture.snapshot, { sessionId: session.id, sessionPath: session.path });
  bridge.getAutomationSnapshot = async () => ({ revision: 1, automations: [{
    id: 'peek-task', name: '侧栏预览任务', prompt: '整理项目变化', cwd,
    enabled: true, model: null, thinkingLevel: null,
    schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' }, timeZone: 'Asia/Taipei',
    createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', lastRunAt: null, nextRunAt: null,
  }], runs: [] });
}

export default async function sidebarPeekScenarios(review) {
  const q = JSON.stringify;
  const toggle = '.pd-top-bar-sidebar-toggle';
  const peek = '.pd-app-body aside.is-peeking';
  const exists = selector => `Boolean(document.querySelector(${q(selector)}))`;
  const pause = () => review.evaluate('new Promise(resolve => setTimeout(resolve, 320))');
  const pointFor = selector => review.evaluate(`(() => { const e = document.querySelector(${q(selector)}); if (!e) throw new Error('Missing pointer target'); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  async function hover(selector) {
    const point = await pointFor(selector);
    await review.mouseMove(point.x, point.y);
  }
  async function hoverView(view, sidebar) {
    await hover(`.pd-activity-${view}`);
    await review.waitFor(exists(`${sidebar}.is-peeking`));
    await review.assert(`document.querySelectorAll(${q(peek)}).length === 1`, 'Only one temporary sidebar is visible');
  }
  async function leave() {
    await review.mouseMove(750, 500);
    await review.waitFor(`!${exists(peek)}`);
  }
  async function assertCollapsed(message) {
    await review.assert(`document.querySelector(${q(toggle)}).getAttribute('aria-expanded') === 'false'`, message);
  }

  await review.reloadWithFixture(`(${installSidebarPeekFixture.toString()})()`);
  await review.viewport(1440, 900);
  await review.reducedMotion(true);
  await review.waitFor(exists('.pd-session-row'));
  await hover('.pd-activity-plugins');
  await pause();
  await review.assert(`!${exists(peek)} && ${exists('.pd-activity-home.is-active')}`, 'Expanded sidebar does not open a hover preview or navigate');
  const darkDocked = await review.evaluate("getComputedStyle(document.querySelector('.pd-sidebar')).backgroundColor");
  await review.click(toggle);
  await review.mouseMove(750, 500);
  await assertCollapsed('Chat sidebar starts collapsed');
  const geometry = await review.evaluate("(() => { const r = document.querySelector('.pd-main-view').getBoundingClientRect(); return { x: r.x, width: r.width }; })()");
  await hover('.pd-activity-home');
  // Native hover starts the intent timer; simulate losing the window before it fires.
  await review.assert(`!${exists(peek)}`, 'The initial hover intent is still pending before window blur');
  await review.evaluate("window.dispatchEvent(new Event('blur'))");
  await pause();
  await review.assert(`!${exists(peek)}`, 'Window blur cancels a pending hover preview');
  await review.mouseMove(750, 500);
  await hoverView('home', '.pd-sidebar');
  await review.assert(`getComputedStyle(document.querySelector('.pd-sidebar')).backgroundColor !== ${q(darkDocked)}`, 'Dark preview has a different background from the docked sidebar');
  await review.assert(`(() => { const r = document.querySelector('.pd-main-view').getBoundingClientRect(); return r.x === ${geometry.x} && r.width === ${geometry.width}; })()`, 'Floating preview does not move or resize the main content');
  await assertCollapsed('Hover preview does not change the sidebar preference');
  await hover('.pd-sidebar.is-peeking .pd-session-row');
  await pause();
  await review.assert(exists('.pd-sidebar.is-peeking'), 'Moving from the rail into the floating sidebar keeps it open');
  await review.screenshot('sidebar-peek-dark');

  // A portaled context menu remains usable even after the pointer leaves the preview.
  const rowPoint = await pointFor('.pd-sidebar.is-peeking .pd-session-row');
  await review.rightClick(rowPoint.x, rowPoint.y);
  await review.waitFor(exists('.pd-sidebar-popover[role="menu"]'));
  await review.mouseMove(750, 500);
  await pause();
  await review.assert(exists('.pd-sidebar.is-peeking'), 'A conversation context menu holds its originating preview open');
  await review.key('Escape');
  await review.waitFor(`!${exists('.pd-sidebar-popover')}`);
  await review.waitFor(`!${exists(peek)}`);

  await hoverView('home', '.pd-sidebar');
  const renamePoint = await pointFor('.pd-sidebar.is-peeking .pd-session-row');
  await review.rightClick(renamePoint.x, renamePoint.y);
  await review.click('.pd-sidebar-popover button[data-shortcut="R"]');
  await review.waitFor("document.activeElement === document.querySelector('.pd-session-rename')");
  await review.mouseMove(750, 500);
  await pause();
  await review.assert(exists('.pd-sidebar.is-peeking'), 'Inline rename holds the preview open while the pointer is outside');
  await review.key('Escape');
  await review.waitFor(`!${exists(peek)}`);

  await hoverView('home', '.pd-sidebar');
  await hoverView('automations', '.pd-automation-sidebar');
  await review.waitFor(exists('.pd-automation-task[data-automation-id="peek-task"]'));
  await review.assert(`${exists('.pd-activity-home.is-active')} && !document.querySelector('.pd-chat-view-host').hidden`, 'Hovering another view keeps the current conversation visible');
  await review.assert("!document.querySelector('.pd-automation-sidebar.is-peeking').closest('[hidden], [inert]')", 'Lazy automation preview is outside the hidden and inert page host');
  await hoverView('plugins', '.pd-plugins-nav');
  await review.assert("!document.querySelector('.pd-plugins-nav.is-peeking').closest('[hidden], [inert]')", 'Lazy plugin preview is interactive outside its inactive page');
  await hoverView('remote', '.pd-remote-sidebar');
  await review.assert(`${exists('.pd-activity-home.is-active')} && !document.querySelector('.pd-remote-sidebar.is-peeking').closest('[hidden], [inert]')`, 'Remote preview keeps the current main view and remains visible');
  await review.screenshot('sidebar-peek-remote');
  await leave();
  await assertCollapsed('Leaving all previews retains the collapsed chat preference');

  await hoverView('automations', '.pd-automation-sidebar');
  await review.click('.pd-automation-search-toggle');
  await review.waitFor("document.activeElement === document.querySelector('.pd-automation-search input')");
  await review.fill('.pd-automation-search input', '侧栏');
  await review.mouseMove(750, 500);
  await pause();
  await review.assert(`${exists('.pd-automation-sidebar.is-peeking')} && document.activeElement === document.querySelector('.pd-automation-search input')`, 'A focused search field keeps the preview open after the pointer leaves');
  await review.click('.pd-composer-shell textarea');
  await review.waitFor(`!${exists(peek)}`);
  await review.assert("document.activeElement === document.querySelector('.pd-composer-shell textarea')", 'Clicking the chat input closes a search preview and focuses the composer');
  await hoverView('automations', '.pd-automation-sidebar');
  await review.assert("document.querySelector('.pd-automation-search input')?.value === '侧栏' && document.activeElement === document.querySelector('.pd-composer-shell textarea')", 'Reopening a preview with search visible retains its query without stealing typing focus');
  await leave();

  await hoverView('home', '.pd-sidebar');
  await review.key('Escape');
  await review.waitFor(`!${exists(peek)}`);
  await pause();
  await review.assert(`!${exists(peek)}`, 'Escape dismisses without immediately reopening under a stationary pointer');
  await review.mouseMove(750, 500);
  await hoverView('home', '.pd-sidebar');
  await review.mouseDown(900, 160);
  await review.mouseUp();
  await review.waitFor(`!${exists(peek)}`);

  await hoverView('plugins', '.pd-plugins-nav');
  await review.click('.pd-plugins-nav-skills');
  await review.waitFor(`${exists('.pd-activity-plugins.is-active')} && !${exists(peek)}`);
  await review.assert("document.querySelector('.pd-plugins-nav-skills').classList.contains('is-active') && document.querySelector('.pd-plugins-nav').classList.contains('is-open')", 'Selecting a preview item navigates and preserves the destination docked preference');
  await review.click(toggle);
  await review.click('.pd-activity-home');
  await assertCollapsed('Returning home preserves its collapsed preference');
  await hoverView('automations', '.pd-automation-sidebar');
  await review.click('.pd-automation-task[data-automation-id="peek-task"]');
  await review.waitFor(`${exists('.pd-activity-automations.is-active')} && !${exists(peek)}`);
  await review.assert("document.querySelector('.pd-automation-content').classList.contains('has-selection')", 'Selecting an automation from the preview opens its detail');
  await review.click('.pd-activity-plugins');
  await assertCollapsed('Activity navigation preserves the plugin collapsed preference');
  await pause();
  await review.assert(`!${exists(peek)}`, 'Clicking a rail button does not reopen a preview beneath the pointer');
  await review.click('.pd-activity-home');

  await review.evaluate("document.documentElement.dataset.theme = 'light'");
  await review.click(toggle);
  const lightDocked = await review.evaluate("getComputedStyle(document.querySelector('.pd-sidebar')).backgroundColor");
  await review.click(toggle);
  await hoverView('home', '.pd-sidebar');
  await review.assert(`getComputedStyle(document.querySelector('.pd-sidebar')).backgroundColor !== ${q(lightDocked)}`, 'Light preview has a different background from the docked sidebar');
  await review.screenshot('sidebar-peek-light');
  await leave();

  await review.viewport(680, 720);
  await hoverView('home', '.pd-sidebar');
  await review.assert("(() => { const r = document.querySelector('.pd-sidebar.is-peeking').getBoundingClientRect(); return r.left >= 48 && r.right < innerWidth && r.top >= 36 && r.bottom <= innerHeight; })()", 'Mouse preview fits inside a narrow window');
  await review.assert("!document.querySelector('.pd-sidebar-scrim.is-open')", 'Mouse preview does not create a modal drawer scrim');
  await review.screenshot('sidebar-peek-narrow');
  await review.mouseMove(600, 500);
  await review.waitFor(`!${exists(peek)}`);
  // The runner has mouse/key primitives; a synthetic touch pointer checks React's pointer-type guard.
  await review.evaluate("(() => { const e = document.querySelector('.pd-activity-home'); e.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' })); })()");
  await pause();
  await review.assert(`!${exists(peek)}`, 'Touch pointer entry does not trigger a hover preview');
  await review.evaluate("document.querySelector('.pd-activity-home').dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'touch' }))");
  await review.click(toggle);
  await review.assert("document.querySelector('.pd-sidebar.is-open') !== null && document.querySelector('.pd-sidebar-scrim.is-open') !== null", 'The regular narrow drawer still opens with its toggle');
  await review.click(toggle);
  await review.viewport(1440, 900);
  await assertCollapsed('Narrow preview and drawer interactions preserve the desktop preference');
}
