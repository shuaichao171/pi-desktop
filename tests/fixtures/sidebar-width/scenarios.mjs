// Real renderer and trusted input; projects, conversations and writes stay in memory.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../sidebar-width/scenarios.mjs
function installSidebarWidthFixture(reset = false) {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const clone = value => structuredClone(value);
  const home = fixture.snapshot.cwd;
  const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel'];
  const paths = Object.fromEntries(names.map(name => [name, `C:/sidebar-width/${name}`]));
  const row = (cwd, id, name, index) => ({ id, path: `${cwd}/${id}.jsonl`, name, firstMessage: name,
    modified: new Date(Date.UTC(2026, 9, 1, 12, 0, -index)).toISOString(), messageCount: 2 });
  const rows = Object.fromEntries(names.map(name => [paths[name], Array.from({ length: name === 'Alpha' ? 4 : 2 }, (_, index) =>
    row(paths[name], `${name}-${index}`, `${name} 项目内对话 ${index + 1}：检查长标题与操作按钮`, index))]));
  rows[home] = Array.from({ length: 9 }, (_, index) => row(home, `unassigned-${index}`, `无归属对话 ${index + 1}：继续检查侧栏宽度`, index));
  if (reset) {
    localStorage.removeItem('pi-desktop.sidebar-width');
    localStorage.setItem('pi-desktop.focused-chats', 'false');
    localStorage.setItem('pi-desktop.sidebar-organization.v1', JSON.stringify({ collapsed: [], projectOrder: names.map(name => paths[name]) }));
    localStorage.setItem('pi-desktop.sidebar-sections.v1', JSON.stringify({ collapsed: [], hidden: [], heights: {} }));
    localStorage.setItem('pi-desktop.project-groups.v1', JSON.stringify([
      { id: 'width-group', name: '双列项目测试分组', projects: [paths.Alpha, paths.Bravo, paths.Charlie, paths.Delta] },
    ]));
  }
  const state = window.__sidebarWidthReview = { paths, rows, pointers: [] };
  bridge.getDefaultWorkspace = async () => home;
  bridge.listConversationWorkspaces = async () => [home];
  bridge.listWorkspaces = async () => names.map(name => paths[name]);
  bridge.listSessions = async cwd => clone(rows[cwd] ?? []);
  bridge.listSessionsPage = async (cwd, offset, limit) => {
    const entries = rows[cwd] ?? [];
    return { sessions: clone(entries.slice(offset, offset + limit)), total: entries.length, hasMore: offset + limit < entries.length, revision: 1 };
  };
  bridge.listSessionGroups = async () => [];
  bridge.listPinnedWorkspaces = async () => [];
  bridge.sessionPreview = async (_cwd, path) => ({ lastAssistant: `检查完成：${path.split('/').pop()}` });
  for (const type of ['pointerdown', 'pointermove', 'pointerup']) document.addEventListener(type, event => {
    if (!(event.target instanceof Element) || (!event.target.closest('.pd-sidebar, .pd-sidebar-resize') && event.buttons !== 1)) return;
    state.pointers.push({ type, trusted: event.isTrusted, buttons: event.buttons });
  }, true);
  Object.assign(fixture.snapshot, { cwd: home, sessionId: rows[home][0].id, sessionPath: rows[home][0].path,
    status: 'idle', messages: [], activities: [], runs: [], historyTotal: 0, error: null });
  fixture.emitAgent({ ...clone(fixture.snapshot), type: 'ready' });
  fixture.emitAgent({ type: 'status', status: 'idle' });
}

export default async function sidebarWidthScenarios(review) {
  const q = JSON.stringify;
  const sidebar = '.pd-sidebar';
  const resize = '.pd-sidebar-resize';
  const group = '.pd-sidebar-project-subgroup[data-project-group-container="width-group"]';
  const ungrouped = '.pd-sidebar-region[data-region-id="ungrouped-projects"] > .pd-sidebar-region-content';
  const unassigned = '.pd-sidebar-region[data-region-id="unassigned-sessions"] > .pd-sidebar-region-content';
  const lists = [`${group} > [data-project-path]`, `${ungrouped} > [data-project-path]`, `${unassigned} > .pd-session-item`];
  const currentWidth = `Number(document.querySelector(${q(resize)}).getAttribute('aria-valuenow'))`;
  const fixture = reset => `(${installSidebarWidthFixture.toString()})(${reset});`;
  const ready = `document.querySelectorAll('.pd-sidebar-group[data-section-key^="project:"]').length === 8 && document.querySelectorAll(${q(`${unassigned} > .pd-session-item`)}).length === 5`;

  async function assertColumns(columns, label) {
    for (const selector of lists) await review.assert(`(() => {
      const rows = [...document.querySelectorAll(${q(selector)})].map(e => e.getBoundingClientRect());
      if (rows.length < 3) return false;
      return ${columns === 2
        ? 'Math.abs(rows[0].top - rows[1].top) < 1 && rows[1].left > rows[0].right && Math.abs(rows[0].left - rows[2].left) < 1 && rows[2].top >= rows[0].bottom - 1'
        : 'Math.abs(rows[0].left - rows[1].left) < 1 && rows[1].top >= rows[0].bottom - 1'};
    })()`, `${label}: ${selector} uses ${columns} column(s)`);
    await review.assert(`(() => {
      const projects = [...document.querySelectorAll('.pd-sidebar-group[data-section-key^="project:"]')];
      return projects.length === 8 && projects.every(project => {
        const rows = [...project.querySelectorAll('.pd-sidebar-group-content > .pd-session-item')].map(e => e.getBoundingClientRect());
        return rows.length >= 2 && rows.every((rect, index) => !index || Math.abs(rect.left - rows[0].left) < 1 && rect.top >= rows[index - 1].bottom - 1);
      });
    })()`, `${label}: conversations stay in one column beneath their project`);
  }

  async function assertDivider(visible, label) {
    for (const selector of [group, ungrouped]) await review.assert(`(() => {
      const style = getComputedStyle(document.querySelector(${q(selector)}));
      return ${visible ? "style.backgroundImage !== 'none' && style.backgroundSize.startsWith('1px ')" : "style.backgroundImage === 'none'"};
    })()`, `${label}: project column divider is ${visible ? 'visible' : 'hidden'}`);
  }

  async function assertIndependentColumns(container, names, label) {
    await review.evaluate(`(() => {
      const host = document.querySelector(${q(container)});
      const nodes = [...host.querySelectorAll(':scope > [data-project-path]')];
      const state = window.__sidebarWidthReview;
      state.columnNodes = nodes;
      state.columnSnapshot = () => {
        const origin = host.getBoundingClientRect();
        return nodes.map(node => { const rect = node.getBoundingClientRect(); return { x: rect.left-origin.left, y: rect.top-origin.top+host.scrollTop, height: rect.height }; });
      };
      state.columnsBefore = state.columnSnapshot();
    })()`);
    for (const [sourceIndex, followingIndex, otherFirst, otherFollowing] of [[0, 2, 1, 3], [1, 3, 0, 2]]) {
      const toggle = `${container} > [data-project-path="C:/sidebar-width/${names[sourceIndex]}"] .pd-sidebar-group-toggle`;
      await review.click(toggle);
      await review.waitFor(`document.querySelector(${q(toggle)}).getAttribute('aria-expanded') === 'false'`);
      await review.waitFor(`(() => { const now = window.__sidebarWidthReview.columnSnapshot(), before = window.__sidebarWidthReview.columnsBefore; return now[${followingIndex}].y < before[${followingIndex}].y - 20; })()`);
      await review.assert(`(() => {
        const state = window.__sidebarWidthReview, now = state.columnSnapshot(), before = state.columnsBefore;
        const nodes = [...document.querySelector(${q(container)}).querySelectorAll(':scope > [data-project-path]')];
        return [${otherFirst},${otherFollowing}].every(index => Math.abs(now[index].y-before[index].y) <= 1)
          && now.every((rect,index) => Math.abs(rect.x-before[index].x) <= 1 && nodes[index] === state.columnNodes[index])
          && now[${followingIndex}].y-now[${sourceIndex}].y-now[${sourceIndex}].height <= 3;
      })()`, `${label}: collapsing ${names[sourceIndex]} compacts its own column without moving or remounting the other column`);
      await review.click(toggle);
      await review.waitFor(`document.querySelector(${q(toggle)}).getAttribute('aria-expanded') === 'true'`);
      await review.waitFor(`(() => { const state = window.__sidebarWidthReview, now = state.columnSnapshot(); return now.every((rect,index) => Math.abs(rect.y-state.columnsBefore[index].y) <= 1); })()`);
      await review.assert(`(() => { const state = window.__sidebarWidthReview, now = state.columnSnapshot(); return [${otherFirst},${otherFollowing}].every(index => Math.abs(now[index].y-state.columnsBefore[index].y) <= 1); })()`, `${label}: expanding ${names[sourceIndex]} leaves the other column at the same content position`);
    }
  }

  async function assertFits(label) {
    await review.assert(`(() => {
      const side = document.querySelector(${q(sidebar)}).getBoundingClientRect();
      const selectors = '.pd-sidebar-region-content, .pd-sidebar-project-subgroup, .pd-sidebar-group, .pd-session-item, .pd-session-row';
      return [...document.querySelectorAll('.pd-sidebar ' + selectors.split(', ').join(', .pd-sidebar '))].every(node => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.left >= side.left - 1 && rect.right <= side.right + 1 && node.scrollWidth <= node.clientWidth + 1;
      });
    })()`, `${label}: project and conversation rows have no horizontal overflow`);
  }

  async function resizeTo(width) {
    const start = await review.evaluate(`(() => { const e = document.querySelector(${q(resize)}), r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 120, width: Number(e.getAttribute('aria-valuenow')) }; })()`);
    await review.mouseDown(start.x, start.y);
    await review.mouseMove(start.x + width - start.width, start.y, 3);
    await review.mouseUp();
    await review.waitFor(`${currentWidth} === ${Math.max(232, Math.min(548, width))}`);
  }

  await review.waitFor('window.__modelReview?.ready === true && Boolean(document.querySelector(".pd-activity-bar"))');
  await review.viewport(1440, 1200);
  await review.reducedMotion(true);
  await review.reloadWithFixture(fixture(true));
  await review.waitFor(ready);
  await review.assert(`${currentWidth} === 274 && document.querySelector(${q(resize)}).getAttribute('aria-valuemax') === '548'`, 'Default sidebar is 274 px and its accessible maximum is twice that width');
  await assertColumns(1, 'Default width');
  await assertDivider(false, 'Default width');
  await assertFits('Default width');
  await review.mouseMove(1100, 800);
  await review.screenshot('sidebar-width-default');

  // The sidebar has a 1 px border: 480 px outer width is below the 480 px content query.
  await resizeTo(480);
  await assertColumns(1, 'Just below the content breakpoint');
  await resizeTo(481);
  await assertColumns(2, 'At the content breakpoint');
  await assertDivider(true, 'At the content breakpoint');
  await assertFits('At the content breakpoint');
  await resizeTo(900);
  await review.assert(`${currentWidth} === 548`, 'Pointer resizing clamps to the maximum 548 px');
  await review.evaluate(`document.querySelector(${q(resize)}).focus()`);
  await review.key('ArrowRight');
  await review.assert(`${currentWidth} === 548`, 'Keyboard resizing cannot exceed the maximum');
  await review.key('ArrowLeft');
  await review.assert(`${currentWidth} === 532`, 'Keyboard resizing reduces the sidebar by one 16 px step');
  await review.key('ArrowRight');
  await assertColumns(2, 'Maximum width');
  await assertFits('Maximum width');
  await assertIndependentColumns(group, ['Alpha', 'Bravo', 'Charlie', 'Delta'], 'Grouped projects');
  await assertIndependentColumns(ungrouped, ['Echo', 'Foxtrot', 'Golf', 'Hotel'], 'Ungrouped projects');
  await review.assert(`(() => {
    const rows = [...document.querySelector(${q(group)}).querySelectorAll(':scope > [data-project-path]')].map(node=>node.getBoundingClientRect());
    return rows[3].top < rows[2].top - 20 && rows[3].top-rows[1].bottom <= 3;
  })()`, 'The shorter right column places Delta directly after Bravo instead of matching the left row height');
  await review.assert(`(() => {
    const list = document.querySelector(${q(unassigned)}), button = list.querySelector(':scope > .pd-session-more');
    const rect = button.getBoundingClientRect(), rows = [...list.querySelectorAll(':scope > .pd-session-item')].map(e => e.getBoundingClientRect());
    return rect.left <= rows[0].left + 1 && rect.right >= rows[1].right - 1 && rect.top >= rows.at(-1).bottom - 1 && getComputedStyle(button).position === 'sticky';
  })()`, 'Unassigned Show more spans both columns and retains its sticky positioning');
  await review.mouseMove(1100, 800);
  await review.screenshot('sidebar-width-max');

  await review.click('.pd-settings-entry');
  await review.clickText('.pd-settings-nav button', '外观');
  await review.clickText('.pd-appearance-choice', '浅色');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-settings-dialog") && document.documentElement.dataset.theme === "light"');
  await assertDivider(true, 'Light theme');
  await review.screenshot('sidebar-columns-light');
  await review.click('.pd-settings-entry');
  await review.clickText('.pd-settings-nav button', '外观');
  await review.clickText('.pd-appearance-choice', '深色');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-settings-dialog") && document.documentElement.dataset.theme === "dark"');
  await assertDivider(true, 'Dark theme');

  // A gap under the shorter right project must resolve to that column, not the left heading.
  const project = name => `${group} > [data-project-path="C:/sidebar-width/${name}"]`;
  const start = await review.evaluate(`(() => { const r = document.querySelector(${q(`${project('Charlie')} .pd-sidebar-group-toggle`)}).getBoundingClientRect(); return { x: r.left + 60, y: r.top + r.height / 2 }; })()`);
  await review.mouseDown(start.x, start.y);
  await review.mouseMove(start.x + 12, start.y);
  await review.waitFor(`Boolean(document.querySelector('.pd-sidebar-drag-ghost'))`);
  const gap = await review.evaluate(`(() => {
    const r = document.querySelector(${q(project('Delta'))}).getBoundingClientRect(), x = r.left + r.width / 2, y = r.bottom + 4;
    const hit = document.elementFromPoint(x, y);
    if (!hit?.closest(${q(group)}) || hit.closest('[data-project-path]')) throw new Error('Expected right-column group gap');
    return { x, y };
  })()`);
  await review.mouseMove(gap.x, gap.y, 3);
  await review.waitFor(`document.querySelector(${q(`${project('Delta')} > .pd-sidebar-group`)}).dataset.projectDrop === 'after'`);
  await review.assert(`!document.querySelector(${q(`${project('Alpha')} > .pd-sidebar-group`)}).dataset.projectDrop`, 'Dragging over right-column whitespace chooses the right project');
  await review.assert(`(() => { const r = document.querySelector('.pd-sidebar-drag-ghost').getBoundingClientRect(); return Math.abs(r.left - ${gap.x + 6}) < 1 && Math.abs(r.top + r.height / 2 - ${gap.y}) < 1; })()`, 'Container sizing leaves the drag ghost aligned with the viewport pointer');
  await review.key('Escape');
  await review.mouseUp();
  await review.assert(`window.__sidebarWidthReview.pointers.some(event => event.type === 'pointermove' && event.buttons === 1) && window.__sidebarWidthReview.pointers.every(event => event.trusted)`, 'Resize and drag checks use trusted pointer events');

  await review.reloadWithFixture(fixture(false));
  await review.waitFor(ready);
  await review.assert(`${currentWidth} === 548 && localStorage.getItem('pi-desktop.sidebar-width') === '548'`, 'Reload preserves the maximum sidebar width');
  await assertColumns(2, 'Restored width');
  await resizeTo(100);
  await review.assert(`${currentWidth} === 232`, 'Pointer resizing clamps to the existing minimum 232 px');
  await review.evaluate(`document.querySelector(${q(resize)}).focus()`);
  await review.key('ArrowLeft');
  await review.assert(`${currentWidth} === 232`, 'Keyboard resizing cannot go below the minimum');
  await review.key('ArrowRight');
  await review.assert(`${currentWidth} === 248`, 'Keyboard resizing grows from the minimum by 16 px');
  await resizeTo(548);

  // Both side panels occupy the same desktop row. A wide sidebar must not
  // squeeze the conversation away when the workbench grows or expands.
  await review.viewport(1280, 1000);
  if (!(await review.evaluate("Boolean(document.querySelector('.pd-workbench.is-open'))"))) await review.click('.pd-conversation-tabs-btn');
  await review.waitFor("Boolean(document.querySelector('.pd-workbench.is-open .pd-workbench-resize'))");
  await review.evaluate("document.querySelector('.pd-workbench-resize').focus()");
  await review.key('End');
  await review.assert("document.querySelector('.pd-workbench-resize').getAttribute('aria-valuenow') === '362'", 'Workbench resizing accounts for the 548 px sidebar and window borders and leaves 320 px for chat');
  await review.click('.pd-workbench-tabbar-actions button[aria-pressed]');
  await review.assert("document.querySelector('.pd-workbench').classList.contains('is-expanded')", 'Workbench expansion is active');
  async function assertChatSpace(minimum, label) {
    await review.assert(`(() => {
      const chat = document.querySelector('.pd-chat-view-host').getBoundingClientRect();
      const pane = document.querySelector('.pd-workbench').getBoundingClientRect();
      if (!(chat.width >= ${minimum} - 1 && chat.right <= pane.left + 1 && pane.right <= innerWidth + 1)) {
        throw new Error(JSON.stringify({ chat: chat.toJSON(), pane: pane.toJSON(), viewport: innerWidth }));
      }
      return true;
    })()`, label);
  }
  await assertChatSpace(320, 'Expanded workbench preserves chat and remains within the window');
  await review.screenshot('sidebar-width-workbench-expanded');
  await review.click('.pd-top-bar-sidebar-toggle');
  await review.waitFor("document.querySelector('.pd-sidebar').classList.contains('is-collapsed')");
  await review.assert("document.querySelector('.pd-workbench-resize').getAttribute('aria-valuenow') === '717'", 'Collapsed sidebar releases width to the expanded workbench');
  await assertChatSpace(320, 'Chat remains usable with the sidebar collapsed');
  await review.click('.pd-top-bar-sidebar-toggle');
  await review.waitFor("document.querySelector('.pd-workbench-resize').getAttribute('aria-valuenow') === '362'");
  await assertChatSpace(320, 'Restoring the wide sidebar reapplies the workbench constraint');
  async function assertOverlay(label) {
    await review.assert(`(() => {
      const pane = document.querySelector('.pd-workbench'), rect = pane.getBoundingClientRect();
      const chat = document.querySelector('.pd-chat-view-host').getBoundingClientRect();
      const scrim = document.querySelector('.pd-workbench-scrim');
      return pane.getAttribute('aria-modal') === 'true' && pane.getAttribute('role') === 'dialog'
        && getComputedStyle(pane).position === 'absolute' && rect.width >= 320
        && rect.left >= 0 && rect.right <= innerWidth && chat.width >= 320
        && chat.right >= innerWidth - 2 && rect.left < chat.right
        && scrim.classList.contains('is-open') && !scrim.inert
        && scrim.getAttribute('aria-hidden') === 'false' && getComputedStyle(scrim).display !== 'none'
        && document.elementFromPoint(80, 100) === scrim
        && document.documentElement.scrollWidth <= innerWidth;
    })()`, label);
  }
  async function assertDocked(label) {
    await assertChatSpace(320, label);
    await review.assert(`(() => {
      const pane = document.querySelector('.pd-workbench'), scrim = document.querySelector('.pd-workbench-scrim');
      return pane.getAttribute('role') === 'complementary' && !pane.hasAttribute('aria-modal')
        && getComputedStyle(pane).position === 'relative' && pane.getBoundingClientRect().width >= 320
        && !scrim.classList.contains('is-open') && scrim.inert
        && scrim.getAttribute('aria-hidden') === 'true' && getComputedStyle(scrim).display === 'none';
    })()`, `${label}: nonmodal layout has no active scrim`);
    await review.evaluate("document.querySelector('.pd-composer-shell textarea').focus()");
    await review.assert("document.activeElement.matches('.pd-composer-shell textarea')", `${label}: chat focus is released`);
  }

  for (const width of [1238, 1237, 1238, 1239]) {
    await review.viewport(width, 1000);
    if (width < 1238) await assertOverlay(`${width}px uses an overlay when two 320px panels no longer fit`);
    else await assertDocked(`${width}px keeps both panels at least 320px beside the 548px sidebar`);
  }
  for (const width of [1101, 1100, 1099, 1101]) {
    await review.viewport(width, 1000);
    await assertOverlay(`${width}px keeps the wide-sidebar chat usable on either side of the legacy breakpoint`);
  }
  await review.evaluate("document.querySelector('.pd-composer-shell textarea').focus()");
  await review.assert("document.querySelector('.pd-workbench').contains(document.activeElement)", 'Dynamic overlay captures focus from the underlying chat');
  await review.evaluate(`(() => {
    window.__sidebarWidthReview.workbenchFocusables = () => [...document.querySelector('.pd-workbench').querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"], summary')]
      .filter(element => element.tabIndex >= 0 && element.getClientRects().length > 0);
    window.__sidebarWidthReview.workbenchFocusables().at(-1).focus();
  })()`);
  await review.key('Tab');
  await review.assert("document.activeElement === window.__sidebarWidthReview.workbenchFocusables()[0]", 'Dynamic overlay wraps Tab to its first control');
  await review.key('Tab', { shift: true });
  await review.assert("document.activeElement === window.__sidebarWidthReview.workbenchFocusables().at(-1)", 'Dynamic overlay wraps Shift+Tab to its last control');
  await review.screenshot('sidebar-width-workbench-overlay-1101');
  await review.key('Escape');
  await review.assert("!document.querySelector('.pd-workbench').classList.contains('is-open') && document.activeElement.matches('.pd-conversation-tabs-btn') && document.querySelector('.pd-workbench-scrim').inert", 'Escape closes the dynamic overlay, disables its scrim and restores the trigger');
  await review.click('.pd-conversation-tabs-btn');
  await assertOverlay('Reopening at 1101px restores the overlay');
  await review.click('.pd-top-bar-sidebar-toggle');
  await assertDocked('Collapsing the sidebar at 1101px restores the docked workbench');
  await review.click('.pd-top-bar-sidebar-toggle');
  await assertOverlay('Restoring the 548px sidebar at 1101px restores the overlay');
  // The center of the full scrim may be covered by the workbench; click its exposed left edge.
  await review.mouseDown(80, 100);
  await review.mouseUp();
  await review.assert("!document.querySelector('.pd-workbench').classList.contains('is-open') && document.activeElement.matches('.pd-conversation-tabs-btn')", 'Clicking the dynamic scrim closes the workbench and restores focus');
  await resizeTo(274);
  await review.click('.pd-conversation-tabs-btn');
  await assertDocked('The default 274px sidebar still allows docking at 1101px');
  await resizeTo(548);
  await assertOverlay('Dragging the sidebar wider switches to an overlay without a window resize');
  await review.assert("!document.querySelector('.pd-app-shell').classList.contains('is-sidebar-resizing') && localStorage.getItem('pi-desktop.sidebar-width') === '548' && localStorage.getItem('pi-desktop.workbench-width') === '362'", 'Crossing into overlay mode ends pointer resizing and preserves both width preferences');
  await review.viewport(1000, 1000);
  await review.assert("document.querySelector('.pd-workbench').getAttribute('aria-modal') === 'true' && Number(document.querySelector('.pd-workbench-resize').getAttribute('aria-valuenow')) > 364", 'Overlay workbench does not reserve width for the underlying sidebar');
  await review.click('.pd-workbench-close');

  await review.viewport(500, 1000);
  if (!(await review.evaluate(`document.querySelector(${q(sidebar)}).classList.contains('is-open')`))) await review.click('.pd-top-bar-sidebar-toggle');
  await review.waitFor(`document.querySelector(${q(sidebar)}).classList.contains('is-open')`);
  await review.assert(`document.querySelector(${q(sidebar)}).getBoundingClientRect().width < 481 && localStorage.getItem('pi-desktop.sidebar-width') === '548'`, 'Narrow drawer uses its actual width without overwriting the saved desktop width');
  await assertColumns(1, 'Narrow window with a saved maximum width');
  await assertDivider(false, 'Narrow window');
  await review.assert(`(() => {
    return [${q(group)}, ${q(ungrouped)}].every(selector => {
      const nodes = [...document.querySelector(selector).querySelectorAll(':scope > [data-project-path]')];
      return nodes.every((node,index) => !index || node.getBoundingClientRect().top >= nodes[index-1].getBoundingClientRect().bottom-1);
    });
  })()`, 'Returning to one column keeps the original DOM order from top to bottom');
  await assertFits('Narrow window');
  await review.mouseMove(490, 900);
  await review.screenshot('sidebar-width-narrow');
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; };
  const noop = async () => {};
  await sidebarWidthScenarios({
    evaluate: async expression => { compile(expression); return { x: 100, y: 100, width: 274 }; },
    waitFor: async expression => compile(expression), assert: async expression => compile(expression),
    reloadWithFixture: async expression => compile(expression),
    click: noop, clickText: noop, key: noop, mouseDown: noop, mouseMove: noop, mouseUp: noop,
    reducedMotion: noop, viewport: noop, screenshot: noop,
  });
  console.log(`Prepared ${count} sidebar-width expressions; no browser launched.`);
}
