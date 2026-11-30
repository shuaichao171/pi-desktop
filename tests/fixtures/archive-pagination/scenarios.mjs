// Built renderer, trusted pointer input, and entirely in-memory archive data.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../archive-pagination/scenarios.mjs
function installArchivePaginationFixture() {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const clone = value => structuredClone(value);
  const workspaces = [fixture.snapshot.cwd, `${fixture.snapshot.cwd}-other`];
  const now = new Date();
  const groups = [
    { id: 'today', count: 2, daysAgo: 0 },
    { id: 'yesterday', count: 5, daysAgo: 1 },
    { id: 'week', count: 12, daysAgo: 3 },
    { id: 'older', count: 141, daysAgo: 30 },
  ];
  const entries = groups.flatMap(group => Array.from({ length: group.count }, (_, index) => {
    const id = `${group.id}-${String(index + 1).padStart(3, '0')}`;
    const workspace = workspaces[index % workspaces.length];
    return {
      id, path: `${workspace}\\${id}.jsonl`, name: `归档 ${id}`, firstMessage: `归档分页检查 ${id}`,
      modified: new Date(now.getFullYear(), now.getMonth(), now.getDate() - group.daysAgo, 0, 0, 0, group.count - index).toISOString(),
      messageCount: 2, archived: true, pinned: index === 0,
    };
  }));
  const active = { id: fixture.snapshot.sessionId, path: fixture.snapshot.sessionPath, name: '未归档对话', firstMessage: '未归档对话', modified: now.toISOString(), messageCount: 2, archived: false };
  const state = { entries, groups, active, navigation: [], writes: [] };
  bridge.getDefaultWorkspace = async () => workspaces[0];
  bridge.listConversationWorkspaces = async () => [];
  bridge.listWorkspaces = async () => clone(workspaces);
  bridge.listSessions = async cwd => clone([
    ...(cwd === workspaces[0] ? [active] : []),
    ...entries.filter(entry => entry.path.slice(0, entry.path.lastIndexOf('\\')) === cwd),
  ]);
  bridge.listSessionGroups = async () => [];
  bridge.listPinnedWorkspaces = async () => [];
  bridge.switchSession = async path => { state.navigation.push(path); };
  bridge.deleteSession = async path => { state.writes.push(['delete', path]); throw new Error('Archive pagination must not delete sessions'); };
  bridge.updateSessionMeta = async (...args) => { state.writes.push(['meta', ...args]); throw new Error('Archive pagination must not modify sessions'); };
  localStorage.setItem('pi-desktop.sidebar-organization.v1', JSON.stringify({ mode: 'grouped', projectView: 'project', filter: 'all', sort: 'newest', collapsed: [], projectOrder: [] }));
  window.__archivePaginationReview = state;
}

export default async function archivePaginationScenarios(review) {
  const q = JSON.stringify, state = 'window.__archivePaginationReview';
  const list = '.pd-organized-list';
  const rows = `${list} .pd-session-item[data-session-path]`;
  const section = id => `${list} [data-section-key="archive:${id}"]`;
  const count = id => `document.querySelectorAll(${q(`${section(id)} .pd-session-item[data-session-path]`)}).length`;
  const more = id => `${section(id)} .pd-session-more`;
  const toggle = id => `${section(id)} .pd-sidebar-group-toggle`;
  const all = '.pd-archive-selection-toolbar input[aria-label="全选归档会话"]';
  const selectedStatus = 'document.querySelector(".pd-archive-selection-toolbar [role=status]").textContent';
  const visibleSelected = 'document.querySelectorAll("input.pd-archive-session-checkbox:checked").length';
  async function openArchive() {
    await review.click('.pd-sidebar-organize-actions button[aria-label="视图选项"]');
    await review.clickText('.pd-sidebar-popover [role="menuitem"]', '查看已归档');
    await review.waitFor('document.querySelector(".pd-sidebar-archive-count")?.textContent === "160"');
  }
  await review.waitFor('window.__modelReview?.ready === true && Boolean(document.querySelector(".pd-activity-bar"))');
  await review.viewport(1440, 1000);
  await review.reducedMotion(true);
  await review.reloadWithFixture(`(${installArchivePaginationFixture.toString()})();`);
  await openArchive();
  await review.assert(`${count('today')} === 2 && ${count('yesterday')} === 5 && ${count('week')} === 5 && ${count('older')} === 5 && document.querySelectorAll(${q(rows)}).length === 17`, 'All four archive date groups start at at most five rows while the total includes all 160 sessions');
  await review.assert(`!document.querySelector(${q(more('today'))}) && !document.querySelector(${q(more('yesterday'))}) && document.querySelector(${q(more('week'))})?.textContent.includes('7') && document.querySelector(${q(more('older'))})?.textContent.includes('136')`, 'Only date groups with hidden sessions expose a show-more button and remaining count');
  await review.assert(`![...document.querySelectorAll(${q(rows)})].some(row => row.dataset.sessionPath === ${state}.active.path)`, 'The non-archived conversation stays out of the archive');
  await review.screenshot('archive-pagination-initial-buttons');

  await review.click(all);
  await review.assert(`${selectedStatus} === '已选 160' && document.querySelector(${q(all)}).checked && ${visibleSelected} === 17`, 'Select all includes archive sessions that have not yet been expanded');
  await review.click(more('week'));
  await review.assert(`${count('week')} === 10 && ${count('older')} === 5 && ${visibleSelected} === 22 && document.querySelector(${q(more('week'))})?.textContent.includes('2')`, 'Expanding one date adds five selected rows without expanding another date');
  await review.click(more('week'));
  await review.assert(`${count('week')} === 12 && !document.querySelector(${q(more('week'))}) && ${visibleSelected} === 24`, 'A partial final page exposes every remaining session and removes its show-more button');

  await review.click(toggle('week'));
  await review.assert(`${count('week')} === 0 && !document.querySelector(${q(more('week'))}) && ${selectedStatus} === '已选 160'`, 'Collapsing a date hides its rows and pagination without changing the archive selection');
  await review.click(toggle('week'));
  await review.assert(`${count('week')} === 5 && Boolean(document.querySelector(${q(more('week'))})) && ${visibleSelected} === 17`, 'Reopening a collapsed date restores the five-row preview and a usable show-more button');

  // Walk every page through the actual controls, including the large older group.
  for (const [id, total] of [['week', 12], ['older', 141]]) {
    let shown = 5;
    while (shown < total) {
      await review.click(more(id));
      shown = Math.min(shown + 5, total);
      await review.assert(`${count(id)} === ${shown} && [...document.querySelectorAll(${q(`${section(id)} input.pd-archive-session-checkbox`)})].every(input => input.checked)`, `${id}: pagination reaches ${shown} selected sessions`);
    }
    await review.assert(`!document.querySelector(${q(more(id))})`, `${id}: the show-more button disappears after its last page`);
  }
  await review.assert(`(() => { const paths = [...document.querySelectorAll(${q(rows)})].map(row => row.dataset.sessionPath); return paths.length === 160 && new Set(paths).size === 160 && ${state}.entries.every(entry => paths.includes(entry.path)); })() && ${visibleSelected} === 160 && !document.querySelector(${q(`${list} .pd-session-more`)})`, 'All 160 archive sessions across both workspaces are reachable exactly once and remain selected');
  await review.screenshot('archive-pagination-last-page');

  await review.click('.pd-sidebar-organize-actions button[aria-label="视图选项"]');
  await review.clickText('.pd-sidebar-popover [role="menuitemradio"]', '仅置顶');
  await review.key('Escape');
  await review.assert(`document.querySelectorAll(${q(rows)}).length === 4 && document.querySelector('.pd-sidebar-archive-count').textContent === '4' && !document.querySelector(${q(`${list} .pd-session-more`)})`, 'Filtering computes each date group and its pagination from matching archive sessions');
  await review.click('.pd-sidebar-filter-chip');
  await review.waitFor(`document.querySelectorAll(${q(rows)}).length === 160`);
  await review.click('.pd-sidebar-organize-toolbar button[aria-label="返回对话列表"]');
  await openArchive();
  await review.assert(`${selectedStatus} === '已选 0' && ${visibleSelected} === 0 && ${state}.navigation.length === 0 && ${state}.writes.length === 0`, 'Leaving and reopening the archive clears selection; pagination never navigates or mutates sessions');
}
