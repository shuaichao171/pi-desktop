// Immediate archive + Undo against the built renderer with trusted input.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../sidebar-titles/archive-confirm.mjs
function installArchiveFixture() {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const clone = value => structuredClone(value);
  const cwd = 'C:\\archive-review\\project';
  const rows = [
    { id: 'keep', name: '保留的对话' },
    { id: 'target', name: '要归档的对话' },
    { id: 'other', name: '相邻的对话' },
  ].map((row, order) => ({ ...row, path: cwd + '\\' + row.id + '.jsonl', firstMessage: row.name, order,
    modified: '2026-09-27T00:00:00Z', messageCount: 2 }));
  const state = { cwd, rows, writes: [], navigation: [], failNext: false, holdNext: false, pending: [] };
  bridge.getDefaultWorkspace = async () => 'C:\\archive-review\\home';
  bridge.listWorkspaces = async () => [cwd];
  bridge.listSessions = async workspace => workspace === cwd ? clone(rows) : [];
  bridge.listSessionGroups = async () => [];
  bridge.updateSessionMeta = async (path, patch) => {
    const fail = state.failNext; state.failNext = false;
    state.writes.push({ path, patch: clone(patch) });
    if (state.holdNext) { state.holdNext = false; await new Promise(resolve => state.pending.push(resolve)); }
    if (fail) throw new Error('模拟归档写入失败');
    const row = rows.find(item => item.path === path);
    if (!row) throw new Error('Unexpected session metadata target');
    Object.assign(row, patch);
  };
  bridge.switchSession = async path => { state.navigation.push(path); };
  Object.assign(fixture.snapshot, { cwd, sessionId: rows[0].id, sessionPath: rows[0].path,
    status: 'idle', messages: [], activities: [], runs: [], error: null });
  localStorage.setItem('pi-desktop.sidebar-width', '274');
  localStorage.setItem('pi-desktop.sidebar-organization.v1', JSON.stringify({ mode: 'grouped' }));
  localStorage.setItem('pi-desktop.theme', 'dark');
  localStorage.setItem('pi-desktop:operation-notice-timeout', '0');
  window.__archiveReview = state;
}

export default async function archiveScenarios(review) {
  const q = JSON.stringify, state = 'window.__archiveReview';
  const row = id => `.pd-session-item[data-session-path$="${id}.jsonl"]`;
  const archiveButton = id => `${row(id)} [data-session-action="archive"]`;
  const present = id => `Boolean(document.querySelector(${q(row(id))}))`;
  const undo = '.pd-operation-notice .pd-operation-notice-retry';
  const moveTo = async id => {
    const point = await review.evaluate(`(() => { const node = document.querySelector(${q(row(id))}); node.scrollIntoView({ block: 'nearest' }); const rect = node.getBoundingClientRect(); return { x: rect.left + 48, y: rect.top + rect.height / 2 }; })()`);
    await review.mouseMove(point.x, point.y);
    await review.waitFor(`document.querySelector(${q(row(id))}).matches(':hover')`);
  };
  await review.viewport(1440, 900);
  await review.reloadWithFixture(`(${installArchiveFixture.toString()})()`);
  await review.waitFor('document.querySelectorAll(".pd-session-title-text").length === 3');

  await review.evaluate(`${state}.holdNext = true`);
  await moveTo('target'); await review.click(archiveButton('target'));
  await review.waitFor(`!${present('target')} && ${state}.pending.length === 1`);
  await review.assert(`${state}.writes.length === 1 && ${state}.writes[0].patch.archived === true && document.querySelector(${q(undo)}).textContent === '撤销'`, 'One click removes the row and exposes Undo while persistence is pending');
  await review.screenshot('archive-pending-with-undo');
  await review.click(undo);
  await review.waitFor(present('target'));
  await review.assert(`${state}.writes.length === 1 && ${state}.navigation.length === 0 && [...document.querySelectorAll('.pd-session-item[data-session-path]')].map(item => item.dataset.sessionPath).join('|') === ${state}.rows.map(item => item.path).join('|')`, 'Undo restores the original position and waits for the first write without switching conversations');
  await review.evaluate(`${state}.pending.shift()()`);
  await review.waitFor(`${state}.writes.length === 2 && ${state}.rows[1].archived === false && document.querySelector('.pd-operation-notice strong').textContent === '已撤销'`);
  await review.screenshot('archive-undone');

  await moveTo('target'); await review.click(archiveButton('target'));
  await review.waitFor(`!${present('target')} && ${state}.rows[1].archived === true`);
  await review.click('.pd-sidebar-organize-actions button[aria-label="视图选项"]');
  await review.clickText('.pd-sidebar-popover [role="menuitem"]', '查看已归档');
  await review.waitFor(present('target'));
  await moveTo('target'); await review.click(archiveButton('target'));
  await review.waitFor(`!${present('target')} && ${state}.rows[1].archived === false`);
  await review.click(undo);
  await review.waitFor(`${present('target')} && ${state}.rows[1].archived === true`);
  await review.assert(`${state}.navigation.length === 0`, 'Unarchive is also reversible without navigation');
  await moveTo('target'); await review.click(archiveButton('target'));
  await review.waitFor(`!${present('target')}`);
  await review.click('.pd-sidebar-organize-toolbar button[aria-label="返回对话列表"]');
  await review.waitFor(present('target'));

  await review.evaluate(`${state}.failNext = true; ${state}.holdNext = true`);
  await moveTo('target'); await review.click(archiveButton('target'));
  await review.waitFor(`!${present('target')} && ${state}.pending.length === 1`);
  await review.evaluate(`${state}.pending.shift()()`);
  await review.waitFor(`${present('target')} && Boolean(document.querySelector('.pd-operation-notice.is-error'))`);
  await review.assert(`${state}.rows[1].archived === false && document.querySelector('.pd-operation-notice.is-error').textContent.includes('模拟归档写入失败')`, 'A failed write rolls back the row and explains the failure');
  await review.screenshot('archive-failed-and-restored');
}
