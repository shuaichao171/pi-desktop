// Run against the built renderer: node tests/fixtures/model-settings/run.mjs --run --scenario=../sidebar-projects/switch-cost.mjs
function install(size) {
  const model = window.__modelReview, bridge = window.piDesktop, home = model.snapshot.cwd;
  const projects = Array.from({ length: size }, (_, index) => 'C:/review/project-' + index);
  const state = window.__projectReads = { nicknames: [], appearances: [], loaded: 0, switches: [] };
  const delayed = new Promise(resolve => { state.release = resolve; });
  const row = (cwd, index) => ({ id: cwd + '-' + index, path: cwd + '/' + index + '.jsonl',
    name: 'Review session ' + index, firstMessage: 'local', messageCount: 2,
    modified: new Date(Date.now() - (projects.indexOf(cwd) * 30 + index) * 60000).toISOString() });
  bridge.getDefaultWorkspace = async () => home;
  bridge.listWorkspaces = async () => [...projects, home];
  bridge.listSessions = async cwd => {
    if (!projects.includes(cwd)) return [];
    if (cwd === projects[size - 1]) await delayed;
    state.loaded++;
    return Array.from({ length: 30 }, (_, index) => row(cwd, index));
  };
  bridge.getProjectNickname = async cwd => {
    state.nicknames.push(cwd);
    return { nickname: null, hasWorkspaceFile: false };
  };
  bridge.getProjectAppearance = async cwd => {
    state.appearances.push(cwd);
    return { bar: null, anim: null };
  };
  localStorage.removeItem('pi-desktop.recent-projects.v1');
  localStorage.removeItem('pi-desktop.recent-projects.v2');
  localStorage.setItem('pi-desktop.focused-chats', 'false');
  const ready = cwd => {
    const session = row(cwd, 0);
    Object.assign(model.snapshot, { cwd, sessionId: session.id, sessionPath: session.path,
      status: 'idle', messages: [], activities: [], runs: [], historyTotal: 0, error: null });
    model.emitAgent({ ...structuredClone(model.snapshot), type: 'ready' });
  };
  bridge.switchWorkspace = async cwd => { state.switches.push(cwd); ready(cwd); };
  state.addProject = () => projects.push('C:/review/new-project');
  ready(projects[0]);
}

export default async function projectReads(review) {
  const state = 'window.__projectReads';
  const shortcuts = 'document.querySelectorAll("button[data-recent-project]").length';
  for (const size of [5, 30, 75]) {
    await review.reloadWithFixture(`(${install.toString()})(${size});`);
    await review.waitFor(`${state}.loaded >= ${size - 1}`);
    await review.settle();
    const shownBeforeLast = await review.evaluate(shortcuts);
    await review.evaluate(`${state}.release()`);
    await review.waitFor(`${shortcuts} === 5`);
    await review.settle();
    await review.assert(`${state}.nicknames.length === ${size} && ${state}.appearances.length === ${size}`, 'Initial metadata reads are limited to one per registered project and field');
    await review.evaluate(`${state}.nicknames.length = ${state}.appearances.length = 0`);
    const switchTo = async index => {
      const path = 'C:/review/project-' + index;
      await review.click(`button[data-recent-project="${path}"]`);
      await review.waitFor(`document.querySelector("button[data-recent-project]").dataset.recentProject === "${path}"`);
      await review.settle();
    };
    for (const index of [1, 2, 0]) await switchTo(index);
    const counts = await review.evaluate(`({ switches: ${state}.switches.length, nicknames: ${state}.nicknames.length, appearances: ${state}.appearances.length })`);
    console.log({ size, shownBeforeLast, ...counts });
    await review.assert(`${shownBeforeLast} === ${Math.min(5, size - 1)}`, 'One slow workspace does not hold up recent projects');
    await review.assert(`${counts.switches} === 3 && ${counts.nicknames + counts.appearances} === 0`, 'Switching through known projects reuses their metadata');
    await review.evaluate(`${state}.addProject()`);
    await switchTo(1);
    await review.waitFor(`${state}.nicknames.includes('C:/review/new-project') && ${state}.appearances.includes('C:/review/new-project')`);
    await review.assert(`${state}.nicknames.length === 1 && ${state}.appearances.length === 1`, 'Adding a project only reads that project');
  }
}
