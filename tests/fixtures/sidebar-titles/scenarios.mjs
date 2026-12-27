// Real renderer and trusted pointer input; all session writes stay in memory.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../sidebar-titles/scenarios.mjs
function installSidebarTitlesFixture() {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const clone = value => structuredClone(value);
  const cwd = 'C:\\sidebar-title-review\\project';
  const rows = [
    { id: 'short', name: '短标题' },
    { id: 'long', name: '检查侧栏对话标题的完整展示，鼠标悬停后查看完整标题和最后的结尾文字' },
    { id: 'border', name: '一条较早的会话，没有时间标签' },
  ].map((row, order) => ({ ...row, path: cwd + '\\' + row.id + '.jsonl', firstMessage: row.name, order,
    modified: new Date(Date.now() - (row.id === 'long' ? 17 * 60_000 : 10 * 86400_000)).toISOString(), messageCount: 2 }));
  const state = { cwd, rows, writes: [], navigation: [] };
  bridge.getDefaultWorkspace = async () => 'C:\\sidebar-title-review\\home';
  bridge.listWorkspaces = async () => [cwd];
  bridge.listSessions = async workspace => workspace === cwd ? clone(rows) : [];
  bridge.listSessionGroups = async () => [];
  bridge.updateSessionMeta = async (path, patch) => {
    const row = rows.find(item => item.path === path);
    if (!row) throw new Error('Unexpected session metadata target');
    state.writes.push({ path, patch: clone(patch) });
    Object.assign(row, patch);
  };
  bridge.switchSession = async path => { state.navigation.push(path); };
  Object.assign(fixture.snapshot, { cwd, sessionId: rows[0].id, sessionPath: rows[0].path,
    status: 'idle', messages: [], activities: [], runs: [], error: null });
  localStorage.setItem('pi-desktop.sidebar-width', '232');
  localStorage.setItem('pi-desktop.sidebar-organization.v1', JSON.stringify({ mode: 'grouped' }));
  localStorage.setItem('pi-desktop.theme', 'dark');
  window.__sidebarTitlesReview = state;
}

export default async function sidebarTitlesScenarios(review) {
  const q = JSON.stringify, state = 'window.__sidebarTitlesReview';
  const row = id => `.pd-session-item[data-session-path$="${id}.jsonl"]`;
  const title = id => `${row(id)} .pd-session-title`;
  const text = id => `${title(id)} .pd-session-title-text`;
  const actions = id => `${row(id)} .pd-session-actions`;
  const time = `${row('long')} .pd-session-time`;
  const bounds = id => `document.querySelector(${q(title(id))}).getBoundingClientRect()`;
  async function moveTo(id) {
    const point = await review.evaluate(`(() => { const node = document.querySelector(${q(row(id))}); node.scrollIntoView({ block: 'nearest' }); const rect = node.getBoundingClientRect(); return { x: rect.left + 48, y: rect.top + rect.height / 2 }; })()`);
    await review.mouseMove(point.x, point.y);
    await review.waitFor(`document.querySelector(${q(row(id))}).matches(':hover')`);
  }
  async function moveAway() { await review.mouseMove(700, 600); }
  async function assertIdle() {
    await review.assert(`Array.from(document.querySelectorAll('.pd-session-actions')).every(node => getComputedStyle(node).opacity === '0' && getComputedStyle(node).pointerEvents === 'none')`, 'Idle action buttons are invisible and do not intercept title clicks');
    await review.assert(`getComputedStyle(document.querySelector(${q(time)})).visibility === 'visible'`, 'Idle rows show a recent timestamp');
    await review.assert(`!document.querySelector(${q(row('border') + ' .pd-session-time')})`, 'Older rows have no timestamp');
  }
  async function checkHover(id) {
    const before = await review.evaluate(`(${bounds(id)}).toJSON()`);
    await moveTo(id);
    await review.waitFor(`getComputedStyle(document.querySelector(${q(actions(id))})).opacity === '1'`);
    await review.assert(`(() => {
      const action = document.querySelector(${q(actions(id))});
      const text = document.querySelector(${q(text(id))});
      const box = ${bounds(id)};
      return getComputedStyle(action).pointerEvents !== 'none' && box.right <= action.getBoundingClientRect().left
        && box.left === ${before.left} && box.width === ${before.width}
        && text.getAnimations().length === 0 && getComputedStyle(text).textOverflow === 'ellipsis';
    })()`, 'Hover reveals the actions without moving or resizing the title: ' + id);
    if (id === 'long') {
      await review.waitFor(`document.querySelector('.pd-hover-tooltip-title')?.textContent === ${state}.rows.find(row => row.id === 'long').name`);
      await review.assert(`getComputedStyle(document.querySelector(${q(time)})).visibility === 'hidden' && document.querySelector(${q(text(id))}).scrollWidth > ${bounds(id)}.width`, 'Full preview is available while the long title stays truncated and actions replace recency');
    }
  }

  await review.viewport(1440, 900);
  await review.reducedMotion(false);
  await review.reloadWithFixture(`(${installSidebarTitlesFixture.toString()})();`);
  await review.waitFor('document.querySelectorAll(".pd-session-title-text").length === 3');
  await moveAway();
  await assertIdle();
  const ungrouped = '[data-region-id="ungrouped-projects"]';
  await review.assert(`!document.querySelector('.pd-recent-projects, [data-region-id="project-groups"]') && !!document.querySelector('${ungrouped} [aria-label="新建分组"]')`, 'Single-project layout eliminates duplicate headings but retains group creation');
  await review.click(ungrouped + ' .pd-sidebar-region-heading');
  await review.waitFor('!!document.querySelector(".pd-recent-projects [data-recent-project]")');
  await review.click(ungrouped + ' .pd-sidebar-region-heading');
  await review.waitFor('!document.querySelector(".pd-recent-projects") && document.querySelectorAll(".pd-session-title-text").length === 3');
  await review.click(ungrouped + ' [aria-label="新建分组"]');
  await review.fill('.pd-sidebar-inline-group-form input', '项目组');
  await review.click('.pd-sidebar-inline-group-form [type="submit"]');
  await review.waitFor('!!document.querySelector("[data-project-group-container]")');
  await review.assert(`document.querySelectorAll('[aria-label="新建分组"]').length === 1 && !!document.querySelector('[data-region-id="project-groups"] [aria-label="新建分组"]')`, 'Group creation returns to its own section once the first group exists');
  await moveAway();
  await review.screenshot('sidebar-titles-dark-idle');
  for (const id of ['short', 'border', 'long']) await checkHover(id);
  await review.screenshot('sidebar-titles-dark-preview');
  await moveAway();
  await assertIdle();

  // Use the public setting for a second theme instead of editing CSS under test.
  await review.click('.pd-settings-entry');
  await review.clickText('.pd-settings-nav button', '外观');
  await review.clickText('.pd-appearance-choice', '浅色');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-settings-dialog") && document.documentElement.dataset.theme === "light"');
  await moveAway();
  await review.reducedMotion(true);
  await assertIdle();
  await checkHover('long');
  await review.screenshot('sidebar-titles-light-preview');

  await review.click(`${row('long')} [data-session-action="pin"]`);
  await review.waitFor(`${state}.rows.find(row => row.id === 'long').pinned === true`);
  await review.assert(`${state}.writes.length === 1 && ${state}.writes[0].patch.pinned === true && ${state}.navigation.length === 0`, 'The overlaid pin button updates exactly its conversation without opening it');
  await moveTo('border');
  await review.click(`${row('border')} [data-session-action="archive"]`);
  await review.waitFor(`!document.querySelector(${q(row('border'))}) && ${state}.writes.length === 2`);
  await review.assert(`${state}.writes[1].patch.archived === true && ${state}.rows.find(row => row.id === 'border').archived === true && ${state}.navigation.length === 0`, 'Archive removes exactly its conversation without opening it');
  await review.waitFor('document.querySelector(".pd-operation-notice-retry")?.textContent === "撤销"');
  await review.screenshot('sidebar-titles-archive-undo');
  await review.click('.pd-operation-notice-retry');
  await review.waitFor(`Boolean(document.querySelector(${q(row('border'))})) && ${state}.writes.length === 3`);
  await review.assert(`${state}.writes[2].patch.archived === false && ${state}.navigation.length === 0`, 'Undo restores the same row without navigation');
}
