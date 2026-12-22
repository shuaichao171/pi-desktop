// Build first, then run in the dedicated headless renderer:
// node tests/fixtures/model-settings/run.mjs --run --scenario=../chat-summary/scenarios.mjs
function installSummaryFixture() {
  const f = window.__modelReview, cwd = f.snapshot.cwd;
  Object.assign(f.snapshot, {
    sessionId: 'summary-review', sessionPath: `${cwd}/summary.jsonl`, historyTotal: 2,
    messages: [
      { id: 'summary-user', order: 0, role: 'user', text: '检查摘要中的项目操作。', status: 'done' },
      { id: 'summary-answer', order: 1, role: 'assistant', text: '项目操作可以从右上角摘要打开。', status: 'done' },
    ], activities: [], runs: [],
  });
  const state = window.__summaryReview = { writes: [], checkout: [], branch: 'main', dirty: true };
  const mock = (name, fn) => window.piDesktop[name] = async (...args) => {
    f.calls.push({ name, args: structuredClone(args) });
    return fn(...args);
  };
  mock('listConversationWorkspaces', () => []);
  mock('listSessions', () => [{ path: f.snapshot.sessionPath, id: f.snapshot.sessionId, name: '摘要菜单检查', firstMessage: f.snapshot.messages[0].text, modified: '2026-12-01T00:00:00Z', messageCount: 2 }]);
  mock('getWorkspaceGitStatus', () => ({ isRepository: true, branch: state.branch, upstream: 'origin/main', ahead: 1, behind: 0, hasRemote: true, entries: state.dirty ? [{ path: 'README.md', status: ' M' }] : [] }));
  mock('getWorkspaceBranches', () => ({ isRepository: true, current: state.branch, detached: false, branches: ['main', 'feature/summary'] }));
  mock('checkoutWorkspaceBranch', branch => {
    state.checkout.push(branch);
    if (state.dirty) return { ok: false, branch, issue: { code: 'dirty', message: 'Uncommitted changes', paths: ['README.md'] } };
    const previous = state.branch; state.branch = branch;
    return { ok: true, branch, previous, didChange: previous !== branch };
  });
  mock('getWorkspaceCommitPreview', ({ scope }) => ({ id: 'summary-commit', cwd, scope, branch: state.branch, head: 'a'.repeat(40), files: [{ path: 'README.md', status: ' M' }], context: '', truncated: false, createdAt: '2026-12-01T00:00:00Z' }));
  mock('getGitDeliveryPreview', () => ({ id: 'summary-delivery', cwd, branch: state.branch, head: 'a'.repeat(40), upstream: 'origin/main', remotes: [{ name: 'origin', url: 'https://example.invalid/review/project.git', github: false }], ghAvailable: false }));
  mock('listTaskWorktrees', () => []);
  mock('getMcpSnapshot', () => ({ cwd, sessionId: f.snapshot.sessionId, projectTrusted: true, servers: [{ id: 'github', name: 'GitHub', enabled: true, transport: 'http', url: 'https://example.invalid/mcp', scope: 'user', status: 'connected', tools: [] }], cliServers: [] }));
  mock('listWorkspaceOpeners', () => [{ id: 'review-terminal', name: 'Review Terminal', kind: 'terminal' }]);
  for (const name of ['commitWorkspace', 'commitWorkspacePreview', 'pushWorkspaceBranch', 'syncWorkspaceGit', 'createTaskWorktree', 'bindTaskWorktree', 'openWorkspaceFolder', 'openWorkspaceWith']) {
    mock(name, (...args) => { state.writes.push({ name, args }); });
  }
}

export default async function summaryScenarios(review) {
  const summary = '.pd-summary-popover';
  const row = '.pd-summary-repository-trigger';
  const menu = '.pd-summary-actions-menu';
  const action = name => `${menu} [data-summary-action="${name}"]`;
  const delay = ms => review.evaluate(`new Promise(resolve => setTimeout(resolve, ${ms}))`);
  const moveTo = async selector => {
    const point = await review.evaluate(`(() => { const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x:r.x+r.width/2, y:r.y+r.height/2 }; })()`);
    await review.mouseMove(point.x, point.y);
  };
  const openSummary = async () => {
    await review.click('.pd-conversation-summary-btn');
    await review.waitFor(`document.querySelector('${row}')?.textContent.includes('main')`);
  };
  const openActions = async () => {
    await openSummary();
    await moveTo(row);
    await review.waitFor(`Boolean(document.querySelector('${menu}'))`);
  };

  await review.reducedMotion(true);
  await review.reloadWithFixture(`(${installSummaryFixture.toString()})()`);
  await review.viewport(1200, 1000);
  await review.waitFor('Boolean(document.querySelector(".pd-turn-answer"))');
  await openSummary();
  await review.assert(`!document.querySelector('${menu}')`, 'Opening Summary does not open repository actions through automatic focus');
  await moveTo(row);
  await review.waitFor(`Boolean(document.querySelector('${menu}'))`);
  await review.assert(`(() => { const m=document.querySelector('${menu}').getBoundingClientRect(), p=document.querySelector('${summary}').getBoundingClientRect(); return m.right <= p.left && m.left >= 8; })()`, 'Repository actions open to the left of the summary card');
  await review.assert(`document.querySelectorAll('${menu} [data-summary-action]').length >= 5`, 'Repository actions expose the supported workflow entries');
  const gap = await review.evaluate(`(() => { const m=document.querySelector('${menu}').getBoundingClientRect(), p=document.querySelector('${summary}').getBoundingClientRect(), r=document.querySelector('${row}').getBoundingClientRect(); return {x:(m.right+p.left)/2,y:r.y+r.height/2}; })()`);
  await review.mouseMove(gap.x, gap.y);
  await moveTo(action('commit'));
  await delay(300);
  await review.assert(`Boolean(document.querySelector('${menu}'))`, 'Moving across the gap into the actions cancels delayed dismissal');
  await review.screenshot('summary-left-hover-actions');
  await review.mouseMove(700, 700);
  await delay(300);
  await review.waitFor(`!document.querySelector('${menu}')`);
  await review.assert(`Boolean(document.querySelector('${summary}'))`, 'Leaving the hover region closes only the actions');

  await review.evaluate(`document.querySelector('${row}').focus()`);
  await review.key('ArrowLeft');
  await review.waitFor(`Boolean(document.querySelector('${menu}'))`);
  await review.assert(`Boolean(document.activeElement?.closest('${menu}'))`, 'Keyboard opening moves focus to the action menu');
  await review.key('ArrowRight');
  await review.waitFor(`!document.querySelector('${menu}')`);
  await review.assert(`document.activeElement === document.querySelector('${row}') && Boolean(document.querySelector('${summary}'))`, 'ArrowRight returns focus from the left menu to its repository row');
  await review.key('ArrowLeft');
  await review.key('Escape');
  await review.assert(`!document.querySelector('${menu}') && Boolean(document.querySelector('${summary}'))`, 'Escape closes only the nested menu');
  await review.key('Escape');
  await review.waitFor(`!document.querySelector('${summary}')`);

  await openActions();
  await review.click(action('commit'));
  await review.waitFor('Boolean(document.querySelector(".pd-commit-dialog #pd-commit-message"))');
  await review.assert(`!document.querySelector('${summary}') && window.__summaryReview.writes.length === 0`, 'Commit opens the scoped preview without writing to Git');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-commit-dialog")');

  for (const [name, heading] of [['push', '交付当前分支'], ['worktree', '独立工作树任务']]) {
    await openActions();
    await review.click(action(name));
    await review.waitFor(`document.querySelector('.pd-feature-dialog[open] h2')?.textContent === ${JSON.stringify(heading)}`);
    await review.waitFor(`!document.querySelector('.pd-feature-dialog[open] [role="status"]')`);
    await review.assert(`!document.querySelector('${summary}') && window.__summaryReview.writes.length === 0`, `${name} opens the existing workflow without executing it`);
    await review.click('.pd-feature-dialog[open] header button');
    await review.waitFor('!document.querySelector(".pd-feature-dialog[open]")');
  }

  await openActions();
  await review.click(action('branch'));
  await review.waitFor('Boolean(document.querySelector(".pd-context-branch-search"))');
  await review.waitFor('document.querySelector(".pd-context-branch-list")?.textContent.includes("feature/summary")');
  await review.assert('window.__summaryReview.checkout.length === 0', 'Opening the branch picker does not check out a branch');
  await review.clickText('.pd-context-branch-list button', 'feature/summary');
  await review.waitFor('Boolean(document.querySelector(".pd-branch-switch-dialog[open]"))');
  await review.assert('document.querySelector(".pd-branch-switch-dialog").textContent.includes("README.md") && window.__summaryReview.writes.length === 0', 'Switching a dirty workspace preserves the existing recovery dialog');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-branch-switch-dialog[open]")');

  await openActions();
  await review.click(action('environment'));
  await review.assert(`document.querySelector('${menu}').textContent.includes(window.__modelReview.snapshot.cwd) && window.__summaryReview.writes.length === 0`, 'Environment shows the current project without launching tools');
  await review.screenshot('summary-environment');
  await review.click(action('back'));
  await review.waitFor(`Boolean(document.querySelector('${action('push')}'))`);
  await review.assert(`document.activeElement?.dataset.summaryAction === 'environment'`, 'Returning from Environment restores focus to its action');
  await review.key('Enter');
  await review.assert(`document.activeElement?.dataset.summaryAction === 'back'`, 'Keyboard entry into Environment moves focus into the new view');
  await review.key('Escape');
  await review.assert(`!document.querySelector('${menu}') && document.activeElement === document.querySelector('${row}')`, 'Escape still returns from Environment to the repository row');
  await moveTo(row);
  await review.waitFor(`Boolean(document.querySelector('${menu}'))`);
  await review.mouseDown(700, 700);
  await review.mouseUp();
  await review.waitFor(`!document.querySelector('${menu}') && !document.querySelector('${summary}')`);

  await openActions();
  await review.viewport(480, 800);
  await review.assert(`(() => { const m=document.querySelector('${menu}').getBoundingClientRect(); return m.left >= 0 && m.right <= innerWidth && m.top >= 0 && m.bottom <= innerHeight; })()`, 'An open action menu stays inside the viewport after resizing');
  await review.assert('document.querySelector(".pd-summary-popover button.pd-summary-badge").getBoundingClientRect().width < 80 && document.querySelector(".pd-summary-popover").scrollWidth <= document.querySelector(".pd-summary-popover").clientWidth', 'The change count stays a compact button inside the narrow popover');
  await review.screenshot('summary-narrow-actions');
  await review.key('Escape');
  await review.key('Escape');
  await review.assert('window.__summaryReview.writes.length === 0', 'Reviewing every workflow performs no commit, push, worktree creation, or external launch');
}
