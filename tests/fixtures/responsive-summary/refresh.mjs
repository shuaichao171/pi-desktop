// Built-renderer regression: no real Git, files, credentials or model calls.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../responsive-summary/refresh.mjs
function installSummaryRefreshFixture(mode) {
  const f = window.__modelReview, bridge = window.piDesktop;
  localStorage.setItem('pi-desktop.workbench-open', 'false');
  const appInfo = bridge.getAppInfo.bind(bridge);
  bridge.getAppInfo = async () => ({ ...await appInfo(), windowMode: mode });
  f.snapshot.messages = [{ id: 'summary-refresh', order: 0, role: 'user', text: '保持摘要与项目状态同步。', status: 'done' }];
  f.snapshot.historyTotal = 1;
  const state = window.__summaryRefresh = { branch: 'main', entries: [], requests: 0, deferred: false, pending: [], watched: [] };
  bridge.watchWorkspace = async cwd => { state.watched.push(cwd); };
  bridge.getWorkspaceGitStatus = async () => {
    state.requests++;
    const status = { isRepository: true, branch: state.branch, entries: structuredClone(state.entries), ahead: 0, behind: 0, truncated: false };
    return state.deferred ? new Promise(resolve => state.pending.push(() => resolve(status))) : status;
  };
  state.emit = (cwd = f.snapshot.cwd, git = true) => f.emit('onWorkspaceChanged', { cwd, git, files: true });
}

export default async function summaryRefresh(review) {
  const repository = '.pd-summary-dock .pd-summary-repository-trigger';
  const branchIs = value => `document.querySelector(${JSON.stringify(repository)})?.textContent.endsWith(${JSON.stringify(' · ' + value)})`;
  await review.reloadWithFixture(`(${installSummaryRefreshFixture.toString()})('full')`);
  await review.reducedMotion(true);
  await review.viewport(1800, 1000);
  await review.waitFor(branchIs('main'));
  await review.assert('window.__summaryRefresh.watched.at(-1) === window.__modelReview.snapshot.cwd', 'The main conversation watches its workspace with the workbench folded');
  await review.evaluate(`(() => { const s = window.__summaryRefresh; s.branch = 'feature/updated'; s.entries = [{ path: 'README.md', status: ' M' }]; s.emit(); })()`);
  await review.waitFor(branchIs('feature/updated'));
  await review.assert('document.querySelector(".pd-summary-dock .pd-summary-badge")?.textContent.includes("1")', 'Workspace events refresh the docked branch and change count');

  await review.evaluate(`(() => { const s = window.__summaryRefresh; s.before = s.requests; s.emit('different-workspace'); s.emit(undefined, false); })()`);
  await review.settle();
  await review.assert('window.__summaryRefresh.requests === window.__summaryRefresh.before', 'Unrelated workspace events and non-Git events do not fetch status');
  await review.evaluate(`(() => { const s = window.__summaryRefresh; s.deferred = true; s.branch = 'stale-branch'; s.emit(); s.branch = 'latest-branch'; s.entries = []; s.emit(); })()`);
  await review.waitFor('window.__summaryRefresh.pending.length === 2');
  await review.evaluate('window.__summaryRefresh.pending.pop()()');
  await review.waitFor(branchIs('latest-branch'));
  await review.evaluate('window.__summaryRefresh.pending.shift()()');
  await review.settle();
  await review.assert(branchIs('latest-branch'), 'A slower earlier status response cannot overwrite the latest branch');
  await review.screenshot('summary-workspace-refreshed');
  await review.evaluate(`window.__modelReview.emitAgent({ type: 'file-changes', items: [{ path: 'a.ts', kind: 'modified' }], turns: [], activeRunId: null })`);
  await review.waitFor('window.__summaryRefresh.pending.length === 1');
  await review.assert(branchIs('latest-branch'), 'The branch stays on screen while an edited file triggers another status read');
  await review.evaluate('window.__summaryRefresh.pending.shift()()');
  await review.settle();

  await review.evaluate(`(() => { const s = window.__summaryRefresh; s.branch = 'hidden-stale'; s.emit(); })()`);
  await review.waitFor('window.__summaryRefresh.pending.length === 1');
  await review.click('.pd-conversation-summary-btn');
  await review.evaluate('window.__summaryRefresh.pending.shift()(); window.__summaryRefresh.deferred = false; window.__summaryRefresh.branch = "reopened-branch"');
  await review.click('.pd-conversation-summary-btn');
  await review.waitFor(branchIs('reopened-branch'));

  await review.click('.pd-conversation-tabs-btn');
  await review.click('.pd-workbench-close');
  await review.assert('window.__summaryRefresh.watched.at(-1) === window.__modelReview.snapshot.cwd', 'Closing the workbench keeps the summary workspace watcher alive');
  await review.click('.pd-activity-plugins');
  await review.assert('window.__summaryRefresh.watched.at(-1) === null', 'Leaving chat releases its workspace watcher');
  await review.click('.pd-activity-home');
  await review.assert('window.__summaryRefresh.watched.at(-1) === window.__modelReview.snapshot.cwd', 'Returning to chat resumes watching the current workspace');
  await review.evaluate(`(() => { const f = window.__modelReview; f.snapshot.cwd += '/next-project'; f.snapshot.sessionId = 'next-project'; f.emitAgent({ ...structuredClone(f.snapshot), type: 'ready' }); })()`);
  await review.waitFor('window.__summaryRefresh.watched.at(-1) === window.__modelReview.snapshot.cwd');
  await review.assert('window.__summaryRefresh.watched.at(-2) === null', 'Changing workspace releases the old watcher before starting the new one');

  for (const mode of ['pane', 'pai']) {
    await review.reloadWithFixture(`(${installSummaryRefreshFixture.toString()})(${JSON.stringify(mode)})`);
    await review.assert('window.__summaryRefresh.watched.length === 0', `${mode} windows never replace or stop the main conversation watcher`);
  }
}
