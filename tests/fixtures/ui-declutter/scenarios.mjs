// Renderer-only regression and screenshots for the UI declutter pass.
// All file actions and Git writes are in-memory mocks; no external app or service is used.
// node tests/fixtures/model-settings/run.mjs --run --theme=dark --scenario=../ui-declutter/scenarios.mjs
// node tests/fixtures/model-settings/run.mjs --run --theme=light --scenario=../ui-declutter/scenarios.mjs
function installDeclutterFixture() {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const cwd = 'C:/ui-declutter/project';
  const path = cwd + '/notes.md';
  const state = window.__declutterReview = { writes: [], fileActions: [], reads: [] };
  const mock = (name, run) => { bridge[name] = async (...args) => { fixture.calls.push({ name, args: structuredClone(args) }); return run(...args); }; };
  localStorage.removeItem('pi-desktop.workbench-tabs.v1');
  localStorage.setItem('pi-desktop.workbench-open', 'false');
  localStorage.setItem('pi-desktop.workbench-width', '560');
  fixture.mcpServers = []; fixture.mcpCliServers = [];
  fixture.providers[0].models[0].name = fixture.providers[0].models[0].id;
  Object.assign(fixture.snapshot, {
    cwd, status: 'idle', runs: [], activities: [], fileChanges: [], subagentFleet: null, historyTotal: 1,
    messages: [{ id: 'declutter-report', order: 0, role: 'assistant', status: 'done', text: `检查结果已保存：[查看报告](${path})` }],
  });
  mock('getWorkspaceGitStatus', () => ({ isRepository: true, branch: 'review-fixture', entries: [], truncated: false }));
  mock('getWorkspaceCommitPreview', ({ scope }) => ({
    id: 'declutter-commit', cwd, scope, branch: 'review-fixture', head: 'a'.repeat(40),
    files: [{ path: 'src/view.tsx', status: ' M' }, { path: 'src/view.css', status: ' M' }],
    context: 'Fixture diff only', truncated: false, createdAt: '2026-12-03T00:00:00Z',
  }));
  mock('generateCommitMessage', () => 'refactor: simplify interface hints');
  for (const name of ['commitWorkspacePreview', 'syncWorkspaceGit', 'pushWorkspaceBranch']) {
    mock(name, (...args) => { state.writes.push({ name, args }); return 'fixture-result'; });
  }
  mock('previewResultFile', target => {
    state.reads.push(target);
    return { path, name: 'notes.md', kind: 'text', size: 126, truncated: false, text: '# 界面审查\n\n重复提示已精简。\n\n文件操作可以从右上角更多菜单访问。' };
  });
  for (const name of ['openResultFile', 'revealResultFile', 'openWorkspacePathInEditor']) {
    mock(name, (...args) => { state.fileActions.push({ name, args }); });
  }
}

export default async function declutterScenarios(review) {
  const activePreview = '.pd-workbench-file-tab:not([hidden]) .pd-result-file-preview';
  const showSummary = async () => {
    if (await review.evaluate('document.querySelector(".pd-conversation-summary-btn")?.getAttribute("aria-expanded") !== "true"')) {
      await review.click('.pd-conversation-summary-btn');
    }
    await review.waitFor('document.querySelector(".pd-summary-repository-trigger")?.textContent.includes("review-fixture") && !document.querySelector(".pd-summary-empty")');
  };
  const closeSettings = async () => { await review.key('Escape'); await review.waitFor('!document.querySelector(".pd-settings-dialog")'); };
  const noOverflow = () => review.assert('document.documentElement.scrollWidth <= innerWidth', 'The page has no horizontal overflow');

  for (const width of [1440, 680]) {
    const suffix = String(width);
    await review.viewport(width, 900);
    await review.reloadWithFixture(`(${installDeclutterFixture.toString()})()`);
    await review.reducedMotion(true);
    await review.waitFor('Boolean(document.querySelector("[data-message-id=declutter-report]"))');

    await showSummary();
    await review.assert('document.querySelectorAll(".pd-summary-subagents-trigger, .pd-summary-disclosure, .pd-summary-empty").length === 0 && [...document.querySelectorAll(".pd-summary-row")].some(e => e.textContent.includes("添加 MCP 来源"))', 'Empty summary hides zero-state filler and keeps its add-source action');
    await noOverflow();
    await review.screenshot('declutter-summary-' + suffix);
    await review.click('.pd-summary-repository-trigger');
    await review.waitFor('Boolean(document.querySelector("[data-summary-action=commit]:not(:disabled)"))');
    await review.click('[data-summary-action=commit]');
    await review.waitFor('document.querySelectorAll(".pd-commit-files li").length === 2');
    await review.fill('#pd-commit-message', 'refactor: simplify interface hints');
    await review.assert('document.querySelectorAll(".pd-commit-dialog .is-primary").length === 1 && document.querySelector("[data-action=commit]")?.disabled === false && !document.querySelector(".pd-commit-push-option input").checked && !document.querySelector(".pd-commit-more").open', 'Commit starts with one primary action and opt-in push');
    await review.click('.pd-commit-push-option input');
    await review.assert('document.querySelectorAll(".pd-commit-dialog .is-primary").length === 1 && Boolean(document.querySelector("[data-action=commit-and-push]:not(:disabled)"))', 'Opting into push updates the same primary action');
    await review.screenshot('declutter-commit-' + suffix);
    await review.click('.pd-commit-more summary');
    await review.assert('document.querySelector(".pd-commit-more").open && document.querySelector(".pd-commit-more button").getClientRects().length > 0 && !document.querySelector(".pd-commit-more button").disabled', 'Push-only remains reachable in More actions');
    await review.screenshot('declutter-commit-more-' + suffix);
    await review.key('Escape');
    await review.assert('Boolean(document.querySelector(".pd-commit-dialog")) && !document.querySelector(".pd-commit-more").open', 'Escape first closes the additional commit actions');
    await review.key('Escape');
    await review.waitFor('!document.querySelector(".pd-commit-dialog")');
    await review.assert('window.__declutterReview.writes.length === 0', 'Inspecting commit and push options performs no Git write');

    await review.key('k', { ctrl: true });
    await review.waitFor('Boolean(document.querySelector(".pd-search-input"))');
    await review.click('.pd-search-scopes [data-segment-key=sessions]');
    await review.waitFor('Boolean(document.querySelector(".pd-search-filter-options"))');
    await review.assert('!document.querySelector(".pd-search-filter-options").open && !document.querySelector(".pd-search-filter-count") && document.querySelector(".pd-search-filter-toolbar > select").getClientRects().length > 0', 'Session filters begin collapsed with the main scope selector available');
    await review.screenshot('declutter-search-collapsed-' + suffix);
    await review.click('.pd-search-filter-options summary');
    await review.assert('document.querySelector(".pd-search-filter-options").open && document.querySelector(".pd-search-filters input[type=checkbox]").getClientRects().length > 0', 'The first click expands additional filters');
    await review.click('.pd-search-filters input[type=checkbox]');
    await review.waitFor('document.querySelector(".pd-search-filter-count")?.textContent === "1"');
    await review.assert('document.querySelector(".pd-search-filter-options").open', 'Changing a filter preserves the expanded state');
    await review.screenshot('declutter-search-expanded-' + suffix);
    await review.click('.pd-search-filter-options summary');
    await review.assert('!document.querySelector(".pd-search-filter-options").open && document.querySelector(".pd-search-filter-count").textContent === "1"', 'Collapsed filters retain their active count');
    await review.click('.pd-search-scopes [data-segment-key=files]');
    await review.assert('!document.querySelector(".pd-search-filter-options").open && !document.querySelector(".pd-search-filter-count")', 'Switching search scope resets disclosure and counts to that scope');
    await review.key('Escape');
    await review.waitFor('!document.querySelector(".pd-search-dialog")');

    await review.click('.pd-settings-entry');
    await review.waitFor('Boolean(document.querySelector(".pd-settings-dialog"))');
    await review.clickText('.pd-settings-nav button', '对话');
    await review.assert('document.querySelector(".pd-settings-content").textContent.includes("额外请求一次模型") && !document.querySelector(".pd-settings-content").textContent.includes("例如「")', 'Short conversation descriptions keep the extra-model-request disclosure');
    await noOverflow();
    await review.screenshot('declutter-settings-conversation-' + suffix);
    await review.clickText('.pd-settings-nav button', '引擎');
    await review.waitFor('Boolean(document.querySelector(".pd-engine-status"))');
    await review.assert('document.querySelector(".pd-engine-status-copy strong").textContent.includes("1.4.0") && !document.querySelector(".pd-engine-status-copy p") && document.querySelectorAll(".pd-engine-mode-copy small").length === 2', 'Engine state and source descriptions are presented once');
    await review.screenshot('declutter-settings-engine-' + suffix);
    await review.clickText('.pd-settings-nav button', 'Agents');
    await review.waitFor('Boolean(document.querySelector(".pd-agent-help"))');
    await review.assert('!document.querySelector(".pd-agent-help").open && !document.querySelector(".pd-agent-quota > p:last-child")?.textContent.includes("不消耗额度")', 'Agent usage details start collapsed and quota mechanics do not repeat in every card');
    await review.screenshot('declutter-settings-agents-' + suffix);
    await review.click('.pd-agent-help summary');
    await review.assert('document.querySelector(".pd-agent-help").open && document.querySelector(".pd-agent-help").textContent.includes("锁定 Agent")', 'Agent handoff guidance remains available on demand');
    await review.clickText('.pd-settings-nav button', '模型管理');
    await review.waitFor('Boolean(document.querySelector("[data-model-id=gpt-review]"))');
    await review.assert('document.querySelector("[data-model-id=gpt-review] .pd-model-settings-model-copy > strong").textContent === "gpt-review" && !document.querySelector("[data-model-id=gpt-review] .pd-model-settings-model-copy > code")', 'Matching model name and ID render only once');
    await review.screenshot('declutter-settings-models-' + suffix);
    await closeSettings();

    await review.clickText('[data-message-id=declutter-report] .pd-result-file-link', '查看报告');
    await review.waitFor(`document.querySelector('${activePreview} .pd-result-file-preview-markdown h1')?.textContent === '界面审查'`);
    await review.assert(`!document.querySelector('${activePreview} .pd-result-file-preview-more').open && document.querySelector('${activePreview} .pd-result-file-preview-refresh').getClientRects().length > 0`, 'Embedded preview keeps refresh visible and secondary actions collapsed');
    await noOverflow();
    await review.screenshot('declutter-preview-' + suffix);
    await review.evaluate(`document.querySelector('${activePreview} .pd-result-file-preview-more summary').focus()`);
    await review.key('Enter');
    await review.assert(`document.querySelector('${activePreview} .pd-result-file-preview-more').open && document.querySelectorAll('${activePreview} .pd-result-file-preview-more-content button').length === 3`, 'Keyboard opening reaches editor, open, and reveal actions');
    await review.screenshot('declutter-preview-more-' + suffix);
    await review.key('Escape');
    await review.assert(`!document.querySelector('${activePreview} .pd-result-file-preview-more').open && document.activeElement.matches('.pd-result-file-preview-more summary')`, 'Escape closes More actions and restores its trigger focus');
    for (const [selector, name] of [['.pd-result-file-preview-more-content button:first-of-type', 'openWorkspacePathInEditor'], ['.pd-result-file-preview-open', 'openResultFile'], ['.pd-result-file-preview-reveal', 'revealResultFile']]) {
      await review.click(activePreview + ' .pd-result-file-preview-more summary');
      await review.click(activePreview + ' ' + selector);
      await review.waitFor(`window.__declutterReview.fileActions.some(action => action.name === ${JSON.stringify(name)})`);
    }
    await review.assert('window.__declutterReview.fileActions.length === 3 && window.__declutterReview.writes.length === 0', 'All secondary file actions use mocks; no real app or Git operation runs');
    await review.click('.pd-workbench-close');
    await review.waitFor('!document.querySelector(".pd-workbench.is-open")');
    await review.record('declutter-' + suffix, 'window.__declutterReview');
  }
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; return true; };
  const noop = async () => {};
  await declutterScenarios({ evaluate: compile, reloadWithFixture: compile, waitFor: compile, assert: compile, record: async (_name, expression) => compile(expression), click: noop, clickText: noop, viewport: noop, reducedMotion: noop, screenshot: noop, fill: noop, key: noop });
  console.log(`Prepared ${count} UI declutter expressions; no browser launched.`);
}
