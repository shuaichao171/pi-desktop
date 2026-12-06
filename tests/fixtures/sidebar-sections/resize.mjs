// Real renderer geometry and trusted pointer events; isolated profile, no user data.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../sidebar-sections/resize.mjs
function installResizeFixture(options = {}) {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const home = fixture.snapshot.cwd;
  const projects = ['Alpha', 'Bravo', 'Charlie'].map(name => `C:/sidebar-resize/${name}`);
  localStorage.setItem('pi-desktop.sidebar-sections.v1', JSON.stringify({ collapsed: options.collapsed ?? [], heights: options.heights ?? { 'project-groups': 646, 'ungrouped-projects': 148, 'unassigned-sessions': 114 }, hidden: options.hidden ?? [] }));
  localStorage.setItem('pi-desktop.project-groups.v1', JSON.stringify(options.empty ? [] : [{ id: 'resize-group', name: '测试分组', projects: [projects[0]] }]));
  localStorage.setItem('pi-desktop.focused-chats', 'false');
  const rows = cwd => options.empty ? [] : Array.from({ length: 8 }, (_, index) => ({ id: `${cwd}-${index}`, path: `${cwd}/s${index}.jsonl`, name: `测试会话 ${index}`, modified: '2026-12-01T12:00:00Z', messageCount: 2 }));
  bridge.getDefaultWorkspace = async () => home;
  bridge.listConversationWorkspaces = async () => [home];
  bridge.listWorkspaces = async () => options.empty ? [] : projects;
  bridge.listSessions = async cwd => rows(cwd);
  bridge.listSessionsPage = async (cwd, offset, limit) => ({ sessions: rows(cwd).slice(offset, offset + limit), total: rows(cwd).length, hasMore: false, revision: 1 });
  bridge.listSessionGroups = async () => [];
  bridge.listPinnedWorkspaces = async () => [];
  Object.assign(fixture.snapshot, { cwd: home, sessionId: 'resize', sessionPath: `${home}/s0.jsonl`, status: 'idle', messages: [], activities: [], runs: [], historyTotal: 0, error: null });
}

export default async function sidebarResizeScenarios(review) {
  const q = JSON.stringify;
  const ids = ['project-groups', 'ungrouped-projects', 'unassigned-sessions'];
  const region = id => `.pd-sidebar-regions > [data-region-id="${id}"]`;
  const toggle = id => `${region(id)} .pd-sidebar-region-heading`;
  const box = id => `document.querySelector(${q(region(id))}).getBoundingClientRect()`;
  const measurements = `Object.fromEntries(${q(ids)}.filter(id => document.querySelector('[data-region-id="' + id + '"]')).map(id => { const r = document.querySelector('[data-region-id="' + id + '"]').getBoundingClientRect(); return [id, { top:r.top, bottom:r.bottom, height:r.height }]; }))`;
  const storage = `JSON.parse(localStorage.getItem('pi-desktop.sidebar-sections.v1'))`;
  async function reset(options = {}) {
    await review.reloadWithFixture(`(${installResizeFixture.toString()})(${q(options)});`);
    await review.waitFor(`Boolean(document.querySelector(${q(region('unassigned-sessions'))})) && !document.querySelector('.pd-session-loading-hint')`);
  }
  async function start(upper) {
    const p = await review.evaluate(`(() => { const e = document.querySelector(${q(region(upper) + ' + .pd-sidebar-region-resizer')}); e.scrollIntoView({block:'nearest'}); const r = e.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
    await review.mouseDown(p.x, p.y);
    return p;
  }
  async function bottom(message) {
    await review.assert(`Math.abs(${box('unassigned-sessions')}.bottom - document.querySelector('.pd-sidebar-regions').getBoundingClientRect().bottom) < 1`, message);
  }
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  await reset();
  await review.click(toggle('unassigned-sessions'));
  await bottom('Collapsed bottom section sits flush with the sidebar bottom instead of floating above unused space');
  await review.click(toggle('unassigned-sessions'));
  await bottom('Expanded regions fill the available sidebar height');

  const before = await review.evaluate(measurements);
  const p = await start('ungrouped-projects');
  for (const delta of [-8, -16, -24]) {
    await review.mouseMove(p.x, p.y + delta, 3);
    await review.assert(`Math.abs(${box('project-groups')}.height - ${before['project-groups'].height}) < 1 && Math.abs(${box('ungrouped-projects')}.top - ${before['ungrouped-projects'].top}) < 1`, 'Dragging the lower separator never moves the unrelated upper region or the middle region top');
    await review.assert(`Math.abs(${box('ungrouped-projects')}.height - ${before['ungrouped-projects'].height + delta}) < 1 && Math.abs(${box('unassigned-sessions')}.height - ${before['unassigned-sessions'].height - delta}) < 1`, 'The separator follows pointer movement one-to-one from measured, not saved, heights');
  }
  await review.mouseUp();
  const after = await review.evaluate(measurements);
  await review.assert(`${storage}.heights['project-groups'] === ${before['project-groups'].height}`, 'Untouched region keeps its measured height when the resized pair is persisted');

  const limit = await start('ungrouped-projects');
  await review.mouseMove(limit.x, limit.y - 600, 4);
  await review.mouseUp();
  await review.assert(`Math.abs(${box('ungrouped-projects')}.height - 96) < 1 && Math.abs(${box('project-groups')}.height - ${after['project-groups'].height}) < 1`, 'Clamping at the shared minimum cannot steal height from a third region');
  await bottom('Minimum-size clamping preserves total region height');

  const cancelled = await review.evaluate(measurements);
  const cancel = await start('project-groups');
  await review.mouseMove(cancel.x, cancel.y - 25, 3);
  await review.key('Escape');
  await review.mouseUp();
  await review.assert(`${q(ids)}.every(id => Math.abs((${measurements})[id].height - ${q(cancelled)}[id].height) < 1)`, 'Escape cancels resize and restores all measured heights');

  await reset({ collapsed: ['ungrouped-projects'] });
  const folded = await review.evaluate(measurements);
  const skip = await start('ungrouped-projects');
  await review.mouseMove(skip.x, skip.y - 30, 3);
  await review.mouseUp();
  await review.assert(`Math.abs(${box('ungrouped-projects')}.height - 24) < 1 && Math.abs(${box('project-groups')}.height - ${folded['project-groups'].height - 30}) < 1`, 'Resize skips a collapsed neighbor without giving its title a phantom height');
  await bottom('Collapsed middle region does not break the bottom edge');

  await reset({ hidden: ['ungrouped-projects'] });
  const hidden = await review.evaluate(measurements);
  const direct = await start('project-groups');
  await review.mouseMove(direct.x, direct.y - 25, 3);
  await review.mouseUp();
  await review.assert(`Math.abs(${box('project-groups')}.height - ${hidden['project-groups'].height - 25}) < 1`, 'Hidden regions do not participate in separator sizing');
  await bottom('Two visible regions still fill the sidebar');

  for (const options of [{ empty:true }, { collapsed:ids }, { empty:true, collapsed:['unassigned-sessions'] }]) {
    await reset(options);
    await bottom('Empty content and all-collapsed layouts keep the last title at the bottom');
  }
  await review.viewport(900, 520);
  await reset();
  await bottom('A short window still fills to the bottom');
  await review.assert(`${q(ids)}.every(id => document.querySelector('[data-region-id="' + id + '"]').getBoundingClientRect().height >= 96)`, 'Short-window regions keep their visible minimum');
  await review.screenshot('sidebar-region-resize');
}
