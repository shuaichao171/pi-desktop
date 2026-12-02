// Activity bar regression scenario (VS Code style icon rail left of the sidebar).
// node tests/fixtures/model-settings/run.mjs --run --scenario=../activity-bar/scenarios.mjs
// Verifies: rail renders leftmost with expected width; new-session opens a
// conversation; Home returns to the preserved conversation; view icons select
// pages idempotently; each page owns its sidebar state; top-bar toggle and Ctrl+B only
// toggle the current pane; buttons keep their positions across pages, including
// Remote; narrow plugin/automation panes behave as drawers.
export default async function activityBarScenarios(review) {
  const check = async (value, message) => { if (value !== true) throw new Error(`Scenario check failed: ${message} (got ${JSON.stringify(value)})`); };

  await review.waitFor('window.__modelReview?.ready === true && Boolean(document.querySelector(".pd-activity-bar, .pd-app-shell.is-pai"))');
  await review.viewport(1440, 900);
  await review.reducedMotion(true);
  await review.evaluate(`(() => {
    const task = { id: 'daily-review', name: '每日项目审查', prompt: '检查项目变更。', cwd: window.__modelReview.snapshot.cwd, model: null, thinkingLevel: null, schedule: { kind: 'interval', minutes: 60 }, timeZone: 'Asia/Shanghai', enabled: true, createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-30T00:00:00Z', nextRunAt: '2026-12-02T01:00:00Z', lastRunAt: null, scheduledRunCount: 0, dispatchRetryLimit: 2 };
    const snapshot = { revision: 1, automations: [task, { ...task, id: 'weekly-summary', name: '每周摘要' }], runs: [] };
    window.piDesktop.getAutomationSnapshot = async () => structuredClone(snapshot);
  })()`);

  const rail = 'document.querySelector(".pd-activity-bar")';
  const sidebar = 'document.querySelector(".pd-sidebar")';
  const topBar = 'document.querySelector(".pd-top-bar")';
  const toggle = `${topBar}.querySelector('.pd-top-bar-sidebar-toggle')`;
  const railLayout = `JSON.stringify([...document.querySelectorAll('.pd-activity-bar-top .pd-activity-item, .pd-settings-entry')].map(button => { const { x, y, width, height } = button.getBoundingClientRect(); return { id: [...button.classList].filter(name => name !== 'is-active').join(' '), x, y, width, height }; }))`;
  let expectedRailLayout = await review.evaluate(railLayout);
  const assertStableRail = label => review.assert(`${railLayout} === ${JSON.stringify(expectedRailLayout)}`, `Rail buttons retain their order and positions ${label}`);

  // The window-wide top bar spans everything, including the rail.
  await review.waitFor(`Boolean(${topBar})`);
  const barGeometry = await review.evaluate(`(() => { const t = ${topBar}.getBoundingClientRect(); const r = ${rail}.getBoundingClientRect(); const b = ${toggle}.getBoundingClientRect(); return { topWidth: t.width, topLeft: t.left, topBottom: t.bottom, railTop: r.top, toggleLeft: b.left, toggleCenter: b.left + b.width / 2, railCenter: r.left + r.width / 2 }; })()`);
  await check(barGeometry.topWidth >= 1400 && barGeometry.topLeft <= 4, 'Top bar spans the window above all panels');
  await check(Math.abs(barGeometry.railTop - barGeometry.topBottom) < 1, 'Activity bar starts directly below the top bar');
  await check(barGeometry.toggleLeft >= 0 && barGeometry.toggleLeft <= 16 && Math.abs(barGeometry.toggleCenter - barGeometry.railCenter) < 1, 'The sidebar toggle sits at the far left of the top bar, aligned with the activity rail');
  await review.assert(`${topBar}.querySelector('button') === ${toggle} && document.querySelectorAll('.pd-activity-sessions').length === 1 && !${rail}.querySelector('.pd-activity-sessions')`, 'The sidebar toggle is the first top-bar button and has no duplicate on the rail');
  await check(await review.evaluate('document.querySelectorAll(".pd-brand-mark").length === 0'), 'The app logo is removed from the top bar');
  await review.assert(`getComputedStyle(${toggle}).getPropertyValue('-webkit-app-region') === 'no-drag'`, 'The title-bar sidebar toggle remains clickable in the frameless window');
  await check(await review.evaluate('document.querySelectorAll(".pd-window-controls").length <= 1'), 'Window controls are mounted once');
  await check(await review.evaluate('document.querySelectorAll(".pd-chat-header").length === 0'), 'The app uses one global top bar instead of per-panel title bars');
  await check(await review.evaluate('!document.querySelector(".pd-window-controls") || document.querySelector(".pd-window-controls").closest(".pd-top-bar") !== null'), 'Window controls live inside the global top bar when available');

  // Home is the stable destination; the separate panel button only controls layout.
  await check(await review.evaluate(`(() => { const home = ${rail}.querySelector(".pd-activity-home"); const first = ${rail}.querySelector(".pd-activity-bar-top button"); return home === first; })()`), 'Home is the topmost rail button');
  const activeView = view => `${rail}.querySelectorAll('[aria-current="page"]').length === 1 && ${rail}.querySelectorAll('.is-active').length === 1 && ${rail}.querySelector('.pd-activity-${view}').getAttribute('aria-current') === 'page'`;
  await review.assert(activeView('home'), 'Only Home is active while the conversation is visible');
  await review.assert(`${toggle}.getAttribute('aria-expanded') === 'true' && !${toggle}.hasAttribute('aria-current')`, 'The sidebar control exposes expansion rather than a second current page');

  // The rail exists and sits left of the sidebar.
  await review.waitFor(`Boolean(${rail})`);
  const geometry = await review.evaluate(`(() => { const r = ${rail}.getBoundingClientRect(); const s = document.querySelector(".pd-sidebar").getBoundingClientRect(); return { railWidth: r.width, railLeft: r.left, sidebarLeft: s.left }; })()`);
  await check(geometry.railWidth >= 44 && geometry.railWidth <= 56, 'Activity bar is a narrow rail (48px nominal)');
  await check(geometry.sidebarLeft >= geometry.railLeft + geometry.railWidth - 1 && geometry.railLeft <= 4, 'Activity bar sits left of the sidebar');

  // The sidebar's first row holds the project title and view options without a duplicate new-conversation button.
  await check(await review.evaluate(`(() => { const toolbar = ${sidebar}.querySelector(".pd-sidebar-organize-toolbar"); const title = toolbar?.querySelector(".pd-sidebar-archive-title"); const focus = toolbar?.querySelector(".pd-sidebar-focus-toggle"); const more = toolbar?.querySelector(".pd-sidebar-organize-actions button[aria-haspopup], .pd-sidebar-organize-actions button:last-child"); if (!title || !focus || !more || toolbar.querySelector(".pd-sidebar-new-session")) return false; const tl = title.getBoundingClientRect(), f = focus.getBoundingClientRect(), m = more.getBoundingClientRect(), pane = ${sidebar}.getBoundingClientRect(); const center = r => r.top + r.height / 2; return toolbar.getBoundingClientRect().top - pane.top < 1 && title.textContent === "项目" && tl.right < f.left && f.right <= m.left && Math.abs(center(f) - center(tl)) <= 2 && Math.abs(center(m) - center(tl)) <= 2; })()`), 'Project title, focus toggle and view options share the first sidebar row without a new-conversation button');
  // New conversation sits before search in the top bar; settings remains at the bottom of the rail.
  await check(await review.evaluate(`(() => { const button = ${topBar}.querySelector(".pd-top-bar-new-session"); const search = ${topBar}.querySelector(".pd-sidebar-search-trigger"); return Boolean(button && search) && !${rail}.querySelector('.pd-activity-new-session') && document.querySelectorAll('.pd-activity-new-session').length === 1 && button.nextElementSibling === search && button.getBoundingClientRect().right <= search.getBoundingClientRect().left; })()`), 'New conversation is the unique top-bar action immediately before search');
  await check(await review.evaluate(`${rail}.querySelector(".pd-settings-entry") !== null`), 'Settings entry lives in the rail');
  const settingsPinned = await review.evaluate(`(() => { const bar = ${rail}; const settings = bar.querySelector(".pd-settings-entry").getBoundingClientRect(); const first = bar.querySelector(".pd-activity-bar-top button:last-child").getBoundingClientRect(); return settings.bottom <= bar.getBoundingClientRect().bottom + 1 && settings.top > first.bottom; })()`);
  await check(settingsPinned, 'Settings is pinned at the bottom of the rail');

  // Old sidebar chrome is gone: no nav rows, no footer settings entry inside the sidebar.
  await check(await review.evaluate(`!${sidebar}.querySelector(".pd-nav-row") && !${sidebar}.querySelector(".pd-settings-entry") && !${sidebar}.querySelector(".pd-sidebar-brand")`), 'Sidebar no longer carries nav rows, brand row, or its own settings entry');
  await review.screenshot('activity-bar-default');

  // Switching pages must retain both the loaded conversation and its unsent draft.
  const composer = '.pd-composer-shell > textarea';
  const draft = '回到主页后继续编辑这段草稿';
  await review.fill(composer, draft);
  await review.evaluate(`void (window.__activityComposer = document.querySelector(${JSON.stringify(composer)}))`);
  await review.click('.pd-activity-home');
  await review.assert(`document.querySelector(${JSON.stringify(composer)}).value === ${JSON.stringify(draft)}`, 'Clicking Home while already home leaves the draft unchanged');

  // Independent desktop states: closing chat cannot hide a feature's navigation.
  const plugins = 'document.querySelector(".pd-plugins-nav")';
  const automations = 'document.querySelector(".pd-automation-sidebar")';
  const remote = 'document.querySelector(".pd-remote-sidebar")';
  await review.click('.pd-activity-sessions');
  await review.waitFor(`${sidebar}.classList.contains('is-collapsed')`);
  await review.click('.pd-activity-plugins');
  await review.waitFor(`Boolean(${plugins}) && !${plugins}.hidden`);
  await review.assert(activeView('plugins'), 'Only Plugins is active while its navigation is open');
  await assertStableRail('on Plugins');
  await review.assert(`${toggle}.getAttribute('aria-expanded') === 'true'`, 'Plugins starts with its own open sidebar despite a collapsed conversation sidebar');
  await review.assert(`Boolean(${topBar}.querySelector('.pd-activity-new-session'))`, 'New conversation remains available while plugin navigation replaces the conversation list');
  await review.click('.pd-activity-plugins');
  await review.assert('document.querySelector(".pd-chat-view-host").hidden', 'Clicking Plugins again keeps its page open');
  await review.click('.pd-activity-sessions');
  await review.waitFor(`${plugins}.hidden`);
  await review.assert(`${activeView('plugins')} && ${toggle}.getAttribute('aria-expanded') === 'false'`, 'The top-bar toggle only collapses plugin navigation and keeps Plugins selected');
  await review.screenshot('activity-bar-plugins-collapsed');

  await review.click('.pd-activity-automations');
  await review.waitFor(`Boolean(${automations}) && !${automations}.hidden && Boolean(document.querySelector('[data-automation-id="daily-review"]'))`);
  await review.assert(`${activeView('automations')} && ${toggle}.getAttribute('aria-expanded') === 'true'`, 'Automations starts with its own open task list despite the other collapsed panes');
  await assertStableRail('on Automations');
  await review.click('.pd-activity-automations');
  await review.assert(activeView('automations'), 'Clicking Automations again keeps its page selected');
  await review.click('[data-automation-id="daily-review"]');
  await review.click('.pd-automation-search-toggle');
  await review.fill('.pd-automation-search input', '每日');
  await review.key('b', { ctrl: true });
  await review.waitFor(`${automations}.hidden`);
  await review.assert(`${activeView('automations')} && ${toggle}.getAttribute('aria-expanded') === 'false' && document.querySelector('.pd-automation-card h2').textContent === '每日项目审查'`, 'Ctrl+B collapses the task list without leaving Automations or clearing its selected task');
  await review.assert(`(() => { const content=document.querySelector('.pd-automation-scroll').getBoundingClientRect(), bar=${rail}.getBoundingClientRect(); return Math.abs(content.left-bar.right)<2 && content.width>innerWidth-60; })()`, 'The automation detail expands into the space released by its sidebar');
  await review.screenshot('activity-bar-automations-collapsed');
  await review.click('.pd-activity-home');
  await review.waitFor('!document.querySelector(".pd-chat-view-host").hidden');
  await review.assert(`${sidebar}.classList.contains('is-collapsed') && ${activeView('home')}`, 'Returning Home restores only the conversation sidebar preference');
  await review.assert(`document.querySelector(${JSON.stringify(composer)}) === window.__activityComposer && window.__activityComposer.value === ${JSON.stringify(draft)}`, 'Returning Home preserves the mounted composer and unsent draft');
  await review.click('.pd-activity-sessions');
  await review.waitFor(`${sidebar}.classList.contains('is-open')`);

  await review.click('.pd-activity-plugins');
  await review.waitFor(`${plugins}.hidden`);
  await review.assert(activeView('plugins'), 'Returning to Plugins restores its collapsed navigation rather than the open chat preference');
  await review.key('b', { ctrl: true });
  await review.waitFor(`!${plugins}.hidden`);
  await review.assert(activeView('plugins'), 'Ctrl+B reopens plugin navigation without navigating away');
  await review.click('.pd-activity-automations');
  await review.waitFor(`${automations}.hidden`);
  await review.assert(activeView('automations'), 'Reopening Plugins does not reopen the remembered collapsed task list');
  await review.click('.pd-activity-sessions');
  await review.waitFor(`!${automations}.hidden`);
  await review.assert(`document.querySelector('.pd-automation-search input').value === '每日' && document.querySelector('.pd-automation-card h2').textContent === '每日项目审查'`, 'Reopening the task list preserves both the filter query and task selection');
  await review.fill('.pd-automation-search input', '');
  await review.screenshot('activity-bar-automations-open');
  await review.click('.pd-activity-home');
  await review.waitFor('!document.querySelector(".pd-chat-view-host").hidden');
  await review.assert(`${sidebar}.classList.contains('is-open') && window.__activityComposer.value === ${JSON.stringify(draft)}`, 'Home keeps the explicitly reopened conversation sidebar and its draft');

  await review.click('.pd-activity-remote');
  await review.waitFor("Boolean(document.querySelector('.pd-remote-page .pd-remote-status-card'))");
  await review.assert(`${activeView('remote')} && !${toggle}.disabled && ${toggle}.getAttribute('aria-controls') === 'pd-remote-navigation' && ${toggle}.getAttribute('aria-expanded') === 'true' && !${remote}.hidden`, 'Remote opens its independent paired-device sidebar');
  await review.assert(`getComputedStyle(${toggle}).getPropertyValue('-webkit-app-region') === 'no-drag'`, 'The remote sidebar toggle keeps its non-draggable title-bar region');
  await assertStableRail('on Remote');
  await review.screenshot('activity-bar-remote-stable');
  await review.key('b', { ctrl: true });
  await review.waitFor(`${remote}.hidden`);
  await review.assert(`${activeView('remote')} && ${toggle}.getAttribute('aria-expanded') === 'false'`, 'Ctrl+B hides Remote’s device list without leaving its page');
  await review.click('.pd-activity-remote');
  await review.assert(activeView('remote'), 'Clicking Remote again keeps its page selected');
  await review.click('.pd-activity-home');
  await review.assert(`${sidebar}.classList.contains('is-open')`, 'Visiting Remote leaves the conversation sidebar preference unchanged');
  await review.assert(`!${toggle}.disabled`, 'Returning Home restores the sidebar toggle');
  await assertStableRail('after returning Home');

  // Settings entry opens the settings dialog.
  await review.click('.pd-settings-entry');
  await review.waitFor('Boolean(document.querySelector(".pd-settings-dialog"))');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-settings-dialog")');

  // Ctrl+B hides the sidebar pane; the rail stays visible.
  await review.key('b', { ctrl: true });
  await review.waitFor(`${sidebar}.classList.contains("is-collapsed")`);
  await check(await review.evaluate(`(() => { const r = ${rail}.getBoundingClientRect(); const s = document.querySelector(".pd-sidebar").getBoundingClientRect(); return r.width > 0 && s.width === 0; })()`), 'Ctrl+B hides the sidebar but keeps the activity bar');
  await check(await review.evaluate(`Boolean(${topBar}.querySelector(".pd-activity-new-session"))`), 'With the sidebar hidden, new conversation stays available in the top bar');
  await review.screenshot('activity-bar-sidebar-hidden');
  await review.key('b', { ctrl: true });
  await review.waitFor(`!${sidebar}.classList.contains("is-collapsed")`);
  await check(await review.evaluate(`document.querySelector(".pd-sidebar").getBoundingClientRect().width > 100`), 'Ctrl+B restores the sidebar pane');
  await check(await review.evaluate(`Boolean(${topBar}.querySelector(".pd-activity-new-session")) && !${sidebar}.querySelector(".pd-sidebar-new-session")`), 'Reopening the sidebar keeps new conversation in the top bar');

  // Keep different desktop preferences before exercising temporary drawers.
  for (const [view, pane] of [['plugins', plugins], ['automations', automations]]) {
    await review.click(`.pd-activity-${view}`);
    await review.waitFor(`!${pane}.hidden`);
    await review.click('.pd-activity-sessions');
    await review.waitFor(`${pane}.hidden`);
  }
  await review.click('.pd-activity-home');
  await review.assert(`${sidebar}.classList.contains('is-open')`, 'The desktop baseline keeps chat open and both feature sidebars collapsed');

  await review.viewport(540, 820);
  await review.assert(`(() => { const b=${toggle}.getBoundingClientRect(),r=${rail}.getBoundingClientRect(); return Math.abs(b.left+b.width/2-r.left-r.width/2)<1 && b.bottom<=${topBar}.getBoundingClientRect().bottom; })()`, 'The narrow title bar keeps the sidebar toggle aligned over the rail');
  if (!await review.evaluate(`${sidebar}.classList.contains("is-open")`)) await review.click('.pd-activity-sessions');
  await review.assert(`(() => { const bar=${topBar}.getBoundingClientRect(); const pane=${sidebar}.getBoundingClientRect(); const toolbar=document.querySelector('.pd-sidebar-organize-toolbar'); const heading=toolbar.getBoundingClientRect(); const actions=toolbar.querySelector('.pd-sidebar-organize-actions').getBoundingClientRect(); return Math.abs(pane.top-bar.bottom)<1 && Math.abs(heading.top-pane.top)<1 && Math.abs(heading.height-36)<1 && !toolbar.querySelector('.pd-sidebar-new-session') && actions.right <= pane.right - 8 && Boolean(${topBar}.querySelector('.pd-activity-new-session')); })()`, 'The narrow sidebar begins directly below the top bar with its one-row heading while new conversation stays in the top bar');
  await review.screenshot('activity-bar-compact-narrow');
  await review.key('Escape');
  await review.waitFor(`!${sidebar}.classList.contains("is-open")`);
  expectedRailLayout = await review.evaluate(railLayout);
  await review.click('.pd-activity-remote');
  await review.assert(`${activeView('remote')} && !${toggle}.disabled && ${remote}.hidden`, 'Narrow Remote starts with a closed, available device drawer');
  await assertStableRail('on narrow Remote');
  await review.click('.pd-activity-sessions');
  await review.waitFor(`!${remote}.hidden && document.querySelector('.pd-sidebar-scrim').classList.contains('is-open')`);
  await review.assert(`(() => { const pane=${remote}.getBoundingClientRect(), bar=${topBar}.getBoundingClientRect(); return Math.abs(pane.top-bar.bottom)<2 && pane.left>=48 && pane.height>600 && document.documentElement.scrollWidth<=innerWidth; })()`, 'The remote device drawer fills the body below the title bar');
  await review.screenshot('activity-bar-remote-stable-narrow');
  await review.key('Escape');
  await review.waitFor(`${remote}.hidden && !document.querySelector('.pd-sidebar-scrim').classList.contains('is-open')`);
  await review.click('.pd-activity-home');
  await review.assert(`!${toggle}.disabled`, 'Returning Home on narrow windows restores the sidebar toggle');
  await assertStableRail('on narrow Home');
  const scrim = 'document.querySelector(".pd-sidebar-scrim")';
  for (const [view, pane, selection] of [
    ['plugins', plugins, '.pd-plugins-nav-skills'],
    ['automations', automations, '[data-automation-id="weekly-summary"]'],
  ]) {
    await review.click(`.pd-activity-${view}`);
    await review.waitFor(`${pane}.hidden`);
    await review.assert(`${activeView(view)} && !${scrim}.classList.contains('is-open')`, `The narrow ${view} page starts without a drawer covering its content`);
    await assertStableRail(`on narrow ${view}`);
    await review.click('.pd-activity-sessions');
    await review.waitFor(`!${pane}.hidden && ${scrim}.classList.contains('is-open')`);
    await review.assert(`(() => { const panel=${pane}.getBoundingClientRect(), bar=${topBar}.getBoundingClientRect(); return Math.abs(panel.top-bar.bottom)<2 && panel.bottom<=innerHeight+1 && panel.height>600 && panel.right<innerWidth && document.documentElement.scrollWidth<=innerWidth; })()`, `The ${view} drawer fills the body height instead of becoming a stacked page section`);
    await review.screenshot(`activity-bar-${view}-drawer`);
    await review.assert(`(() => { const button=${toggle},box=button.getBoundingClientRect(),hit=document.elementFromPoint(box.left+box.width/2,box.top+box.height/2); return hit===button || button.contains(hit); })()`, `The open ${view} drawer and scrim leave the top-bar toggle reachable`);
    await review.click('.pd-activity-sessions');
    await review.waitFor(`${pane}.hidden && !${scrim}.classList.contains('is-open')`);
    await review.assert(activeView(view), `A second top-bar toggle click closes the ${view} drawer without leaving its page`);
    await review.click('.pd-activity-sessions');
    await review.waitFor(`!${pane}.hidden && ${scrim}.classList.contains('is-open')`);
    if (view === 'automations') {
      await review.viewport(800, 820);
      await review.assert(`!${pane}.hidden && ${scrim}.classList.contains('is-open') && ${pane}.getBoundingClientRect().height>600 && document.documentElement.scrollWidth<=innerWidth`, 'The automation drawer also fills an 800px window without overflow');
      await review.screenshot('activity-bar-automations-drawer-medium');
      await review.viewport(540, 820);
    }
    const dismiss = await review.evaluate(`(() => { const panel=${pane}.getBoundingClientRect(); const x=(panel.right+innerWidth)/2,y=innerHeight/2; return {x,y,onScrim:document.elementFromPoint(x,y)===${scrim}}; })()`);
    await check(dismiss.onScrim, `The ${view} drawer leaves a clickable outside scrim`);
    await review.mouseDown(dismiss.x, dismiss.y);
    await review.mouseUp();
    await review.waitFor(`${pane}.hidden && !${scrim}.classList.contains('is-open')`);
    await review.assert(activeView(view), `Dismissing the ${view} drawer does not change pages`);
    await review.key('b', { ctrl: true });
    await review.waitFor(`!${pane}.hidden`);
    await review.key('Escape');
    await review.waitFor(`${pane}.hidden && !${scrim}.classList.contains('is-open')`);
    await review.assert(activeView(view), `Escape closes only the ${view} drawer`);
    await review.click('.pd-activity-sessions');
    await review.waitFor(`!${pane}.hidden`);
    await review.click(selection);
    await review.waitFor(`${pane}.hidden && !${scrim}.classList.contains('is-open')`);
    await review.assert(activeView(view), `Choosing ${view} navigation closes its drawer and retains the page`);
    if (view === 'automations') await review.assert(`document.querySelector('.pd-automation-card h2').textContent === '每周摘要'`, 'A task selected in the drawer is immediately visible in the automation detail');
  }
  await review.click('.pd-activity-home');
  await review.waitFor('!document.querySelector(".pd-chat-view-host").hidden');
  await review.assert(`${sidebar}.classList.contains('is-open') === false && !document.querySelector('.pd-sidebar-scrim').classList.contains('is-open')`, 'Returning Home in a narrow window exposes the conversation without an open drawer');
  await review.assert(`${activeView('home')} && window.__activityComposer.value === ${JSON.stringify(draft)}`, 'Narrow Home navigation retains the draft and sole active page');
  await review.screenshot('activity-bar-home-narrow');
  await review.viewport(800, 820);
  await review.assert(`!${sidebar}.classList.contains('is-open') && !${scrim}.classList.contains('is-open')`, 'Resizing within the narrow breakpoint keeps the dismissed chat drawer closed');
  await review.viewport(1440, 900);
  await review.waitFor(`${sidebar}.classList.contains('is-open')`);
  await review.assert(`${activeView('home')} && window.__activityComposer.value === ${JSON.stringify(draft)}`, 'Returning to desktop restores the open chat preference and keeps its draft');
  for (const [view, pane] of [['plugins', plugins], ['automations', automations], ['remote', remote]]) {
    await review.click(`.pd-activity-${view}`);
    await review.waitFor(`${pane}.hidden`);
    await review.assert(`${activeView(view)} && ${toggle}.getAttribute('aria-expanded') === 'false'`, `Narrow drawer interactions do not overwrite the desktop ${view} collapsed preference`);
  }
  await review.click('.pd-activity-home');
  await review.assert(`${sidebar}.classList.contains('is-open')`, 'The final desktop state restores chat open with all three feature sidebars independently collapsed');
}
