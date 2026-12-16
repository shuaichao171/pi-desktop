// Real renderer, isolated profile and in-memory projects.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../sidebar-projects/recent.mjs
function installRecentProjects(active) {
  const fixture = window.__modelReview, bridge = window.piDesktop, home = fixture.snapshot.cwd;
  const paths = ['studio', '官网/组件库', '后台/组件库', '跨平台数据分析与图表可视化工作台', '设计文档', '新实验']
    .map(name => 'C:/projects/' + name);
  const state = window.__recentReview = { paths, switches: [], pinned: [paths[4]], newChats: [] };
  const row = (cwd, id, name, minutes) => ({
    id, path: `${cwd}/${id}.jsonl`, name, firstMessage: name, messageCount: 2,
    modified: new Date(Date.now() - minutes * 60000).toISOString(),
  });
  const titles = ['调整搜索栏布局', '导航菜单', '配色预览', '优化图表导出', '整理设计规范'];
  const sessions = Object.fromEntries(titles.map((name, i) =>
    [paths[i], [row(paths[i], 'task-' + i, name, [90, 5, 20, 12, 45][i])]]));
  sessions[paths[4]].push({ ...row(paths[4], 'archived', '已归档的草稿', 1), archived: true });
  sessions[home] = [row(home, 'loose', '整理今日计划', 2)];
  bridge.getDefaultWorkspace = async () => home;
  bridge.listWorkspaces = async () => [...paths, home];
  let failOnce = active === 0;
  bridge.listSessions = async cwd => {
    if (cwd === paths[1] && failOnce) {
      failOnce = false;
      throw new Error('暂时无法读取历史会话');
    }
    return structuredClone(sessions[cwd] ?? []);
  };
  bridge.listPinnedWorkspaces = async () => state.pinned;
  bridge.setPinnedWorkspaces = async paths => state.pinned = paths;
  bridge.getProjectNickname = async cwd => ({ nickname: cwd === paths[0] ? '创作工作室' : null, hasWorkspaceFile: false });
  localStorage.setItem('pi-desktop.focused-chats', 'false');
  localStorage.setItem('pi-desktop.project-groups.v1', JSON.stringify([{ id: 'work', name: '开发', projects: paths.slice(0, 2) }]));
  state.ready = cwd => {
    const session = sessions[cwd]?.[0];
    Object.assign(fixture.snapshot, { cwd, sessionId: session?.id ?? 'draft', sessionPath: session?.path ?? null,
      status: 'idle', messages: [], activities: [], runs: [], historyTotal: 0, error: null });
    fixture.emitAgent({ ...structuredClone(fixture.snapshot), type: 'ready' });
  };
  bridge.switchWorkspace = async cwd => { state.switches.push(cwd); state.ready(cwd); };
  bridge.newSession = async ({ cwd }) => { state.newChats.push(cwd); state.ready(cwd); };
  state.ready(paths[active]);
}

export default async function recentProjectScenarios(review) {
  const q = JSON.stringify, state = 'window.__recentReview';
  const load = active => review.reloadWithFixture(`(${installRecentProjects.toString()})(${active})`);
  const heading = '.pd-recent-projects .pd-sidebar-region-heading';
  const shortcuts = `[...document.querySelectorAll('.pd-recent-projects button[data-recent-project]')]`;
  const order = `${shortcuts}.map(b => ${state}.paths.indexOf(b.dataset.recentProject)).join(',')`;
  const projects = `[...document.querySelectorAll('.pd-sidebar-group[data-section-key^="project:"]')].map(e => e.dataset.sectionKey)`;
  await review.viewport(1360, 940);
  await review.reducedMotion(true);
  await load(0);
  const paths = await review.evaluate(`${state}.paths`);
  const button = i => `button[data-recent-project=${q(paths[i])}]`;
  await review.waitFor(`document.querySelector('.pd-workspace-list-error button') && ${order} === '0,3,2,4'`);
  await review.click('.pd-workspace-list-error button');
  await review.waitFor(`${projects}.length === 6 && ${shortcuts}.length === 5 && ${shortcuts}[0].textContent.includes('创作工作室')`);
  await review.assert(`!document.body.textContent.includes('暂时无法读取历史会话')`, 'The recovered workspace leaves no stale error in the sidebar or active conversation');
  await review.assert(`${order} === '0,1,3,2,4' && ${state}.switches.length === 0`, 'Retry ranks recovered history after the active project without opening it, ignoring pins, archives and unassigned work');
  await review.assert(`${shortcuts}[1].textContent.includes('官网') && ${shortcuts}[3].textContent.includes('后台')`, 'Matching project names display their respective parent directories');
  const before = await review.evaluate(projects);
  await review.screenshot('recent-projects');

  const point = await review.evaluate(`(() => { const e = document.querySelector(${q(button(4))}); e.scrollIntoView({block:'nearest'});
    const r = e.getBoundingClientRect(); return { x:r.left+r.width/2, y:r.top+r.height/2 }; })()`);
  await review.rightClick(point.x, point.y);
  await review.waitFor(`Boolean(document.querySelector('.pd-sidebar-popover [data-action="unpin-project"]'))`);
  await review.key('Escape');
  await review.click(button(2));
  await review.waitFor(`${order} === '2,0,1,3,4'`);
  await review.assert(`${state}.switches.length === 1 && ${state}.switches[0] === ${q(paths[2])} && ${shortcuts}[0].getAttribute('aria-current') === 'true'`, 'Only the selected same-name workspace opens, once');
  await review.evaluate(`${state}.ready(${q(paths[5])})`);
  await review.waitFor(`${order} === '5,2,0,1,3'`);
  await review.assert(`JSON.stringify(${projects}) === ${q(q(before))}`, 'Visiting an empty project evicts one shortcut without moving or duplicating any main project');

  await review.click(heading);
  await load(5);
  await review.waitFor(`document.querySelector(${q(heading)})?.getAttribute('aria-expanded') === 'false'`);
  await review.click(heading);
  await review.waitFor(`${shortcuts}.length === 5`);
  await review.assert(`${order} === '5,2,0,1,3'`, 'Reload preserves both the collapsed section and visit order');
  await review.viewport(900, 520);
  await review.assert(`${shortcuts}.every(b => b.getBoundingClientRect().right <= document.querySelector('.pd-sidebar').getBoundingClientRect().right + 1)`, 'Long names stay inside the sidebar');
  await review.screenshot('recent-projects-short');
  await review.click(button(3));
  await review.waitFor(`${order} === '3,5,2,0,1'`);
  await review.assert(`document.querySelector('.pd-recent-projects .pd-sidebar-region-content').scrollTop === 0`, 'Switching from the last shortcut reveals the new top row in a short window');
  await review.evaluate(`document.querySelector(${q(button(3))}).focus()`);
  await review.key('F10', { shift: true });
  await review.click('.pd-sidebar-popover [data-action="pin-project"]');
  await review.waitFor(`${state}.pinned.includes(${q(paths[3])}) && document.activeElement === document.querySelector(${q(button(3))})`);
  await review.click(`${button(5)} + .pd-icon-button`);
  await review.waitFor(`${order} === '5,3,2,0,1'`);
  await review.assert(`${state}.newChats.length === 1 && ${state}.newChats[0] === ${q(paths[5])} && !${state}.switches.includes(${q(paths[5])})`, 'The plus action starts a chat directly in the chosen project');
}
