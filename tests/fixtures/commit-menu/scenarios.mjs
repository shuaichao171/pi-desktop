// Run after building with the isolated renderer; all model and Git actions are mocks.
// node tests/fixtures/model-settings/run.mjs --run --theme=dark --scenario=../commit-menu/scenarios.mjs
// node tests/fixtures/model-settings/run.mjs --run --theme=light --scenario=../commit-menu/scenarios.mjs
function installCommitFixture() {
  const fixture = window.__modelReview, cwd = fixture.snapshot.cwd;
  localStorage.setItem('pi-desktop.workbench-open', 'false');
  const state = window.__commitReview = {
    branch: 'main', head: 'a'.repeat(40), clean: false, scopes: [], generated: [], commits: [], pushes: [], pushedTargets: [], checkouts: [],
    generationMode: 'success', failPush: false,
    longPath: 'src/features/commit-menu/' + 'long-preview-filename-'.repeat(9) + 'new-component.tsx',
  };
  state.allFiles = [{ path: 'src/view.tsx', status: 'M' }, { path: 'src/obsolete.ts', status: 'D' }, { path: 'assets/new-template.png', status: 'A', binary: true }, { path: state.longPath, status: 'A' }];
  state.stagedFiles = [{ path: 'src/staged.ts', status: 'M' }];
  Object.assign(fixture.snapshot, {
    status: 'idle', runs: [], activities: [], fileChanges: [], historyTotal: 1,
    messages: [{ id: 'commit-review', order: 0, role: 'assistant', status: 'done', text: '提交菜单预览。' }],
  });
  const mock = (name, fn) => window.piDesktop[name] = async (...args) => {
    fixture.calls.push({ name, args: structuredClone(args) }); return fn(...args);
  };
  mock('getWorkspaceGitStatus', () => ({ isRepository: true, branch: state.branch, entries: state.clean ? [] : [{ path: 'src/view.tsx', status: 'MM' }], truncated: false }));
  mock('getWorkspaceBranches', () => ({ isRepository: true, current: state.branch, detached: false, branches: ['main', 'feature/commit-menu'] }));
  mock('checkoutWorkspaceBranch', branch => {
    const previous = state.branch; state.branch = branch; state.checkouts.push(branch);
    return { ok: true, branch, previous, didChange: branch !== previous };
  });
  mock('getWorkspaceCommitPreview', ({ scope }) => {
    state.scopes.push(scope);
    return {
      id: `${state.branch}:${scope}`, cwd, scope, branch: state.branch, head: state.head,
      files: state.clean ? [] : structuredClone(scope === 'all' ? state.allFiles : state.stagedFiles),
      additions: state.clean ? 0 : scope === 'all' ? 51 : 12,
      deletions: state.clean ? 0 : scope === 'all' ? 14 : 3,
      context: `DIFF:${state.branch}:${scope}`, truncated: false, createdAt: new Date().toISOString(),
    };
  });
  mock('generateCommitMessage', context => {
    state.generated.push(context);
    if (state.generationMode === 'fail') throw new Error('Fixture model unavailable');
    if (state.generationMode === 'empty') return ' \n ';
    if (state.generationMode === 'pending') return new Promise(resolve => { state.finishGeneration = resolve; });
    return 'refactor: simplify commit menu';
  });
  mock('commitWorkspacePreview', request => { state.commits.push(request); state.head = 'd'.repeat(39) + state.commits.length; return state.head; });
  mock('syncWorkspaceGit', (action, target) => {
    state.pushes.push({ action, target: structuredClone(target) });
    if (!target || target.cwd !== cwd || target.branch !== state.branch || target.head !== state.head) throw new Error('Fixture push target changed; refresh preview');
    if (state.failPush) { state.failPush = false; throw new Error('Fixture push unavailable'); }
    state.pushedTargets.push(structuredClone(target));
  });
}

export default async function commitMenuScenarios(review) {
  const openCommit = async () => {
    await review.click('.pd-chat-header-more');
    await review.evaluate(`[...document.querySelectorAll('[role=menuitem]')].find(button => /提交|Commit/.test(button.textContent)).click()`);
    await review.waitFor('Boolean(document.querySelector(".pd-commit-include-unstaged input:not(:disabled)"))');
  };
  const closed = () => review.waitFor('!document.querySelector(".pd-commit-dialog")');
  for (const width of [1280, 680, 400]) {
    await review.viewport(width, 900);
    await review.reloadWithFixture(`(${installCommitFixture.toString()})()`);
    await review.reducedMotion(true);
    await openCommit();
    await review.assert('document.querySelector(".pd-commit-branch").value === "main" && document.querySelector(".pd-commit-include-unstaged input").checked', 'The branch and include-unstaged controls reflect the initial scope');
    await review.assert('document.querySelector(".pd-commit-branch").getBoundingClientRect().width < 100 && getComputedStyle(document.querySelector(".pd-commit-branch")).backgroundColor === "rgba(0, 0, 0, 0)"', 'The branch arrow stays beside the selected name with no field background in either theme');
    await review.assert('document.querySelector("#pd-commit-message").value === "" && document.querySelector("[data-action=commit]").disabled === false', 'Blank messages can be submitted');
    await review.assert('document.querySelector(".pd-commit-diff-additions").textContent === "+51" && document.querySelector(".pd-commit-diff-deletions").textContent === "-14"', 'Scoped addition and deletion totals are visible');
    await review.assert('document.querySelector(".pd-commit-files")?.tagName === "DETAILS" && !document.querySelector(".pd-commit-files").open && document.querySelector(".pd-commit-files > summary").textContent.includes("4 个文件") && document.querySelector(".pd-commit-files > summary").textContent.includes("2 个新文件") && document.querySelector(".pd-commit-files > summary").textContent.includes("1 个二进制文件")', 'The collapsed file summary reports total, new-file and binary counts before any write');
    await review.assert('document.querySelector(".pd-commit-include-unstaged").textContent.includes("新文件")', 'The all-files scope explicitly explains that new files are included');
    await review.assert('document.querySelectorAll(".pd-commit-actions [data-action]").length === 3 && [...document.querySelectorAll(".pd-commit-actions [data-action]")].every(button => button.getClientRects().length > 0 && !button.disabled)', 'All three commit actions are directly visible');
    await review.assert('(() => { const dialog=document.querySelector(".pd-commit-dialog"), r=dialog.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && dialog.scrollWidth <= dialog.clientWidth; })()', 'The compact menu fits the viewport without horizontal overflow');
    await review.screenshot('commit-menu-' + width);
    await review.evaluate('document.querySelector(".pd-commit-include-unstaged input").focus()');
    await review.key('Tab');
    await review.assert('document.activeElement === document.querySelector(".pd-commit-files > summary")', 'The file disclosure is reachable from the scope control with the keyboard');
    await review.key('Enter');
    await review.waitFor('document.querySelector(".pd-commit-files").open');
    await review.assert('(() => { const rows=[...document.querySelectorAll(".pd-commit-files > ul > li")]; return rows.length===4 && rows.some(row=>row.textContent.includes("src/view.tsx") && row.textContent.includes("修改")) && rows.some(row=>row.textContent.includes("src/obsolete.ts") && row.textContent.includes("删除")) && rows.some(row=>row.textContent.includes("assets/new-template.png") && row.textContent.includes("新文件") && row.textContent.includes("二进制")) && rows.some(row=>row.textContent.includes(window.__commitReview.longPath)); })()', 'The expanded scope lists every exact path, status, binary badge and long new filename');
    await review.assert('(() => { const dialog=document.querySelector(".pd-commit-dialog"), list=document.querySelector(".pd-commit-files > ul"), r=dialog.getBoundingClientRect(); return r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight && dialog.scrollWidth<=dialog.clientWidth && list.scrollWidth<=list.clientWidth; })()', 'Expanded file paths fit narrow screens without horizontal overflow');
    await review.screenshot('commit-menu-files-' + width);
    await review.key('Tab');
    await review.assert('Boolean(document.activeElement?.closest(".pd-commit-dialog"))', 'Tab from the file list remains inside the commit dialog');
    await review.key('Tab', { shift: true });
    await review.assert('document.activeElement === document.querySelector(".pd-commit-files > summary")', 'Shift+Tab returns focus to the file disclosure');
    await review.key('Enter');
    await review.assert('!document.querySelector(".pd-commit-files").open && document.activeElement === document.querySelector(".pd-commit-files > summary")', 'Keyboard collapse preserves focus on the file disclosure');
    await review.key('Escape'); await closed();
    await review.assert('window.__commitReview.generated.length === 0 && window.__commitReview.commits.length === 0 && window.__commitReview.pushes.length === 0', 'Inspecting the menu does not generate, commit, or push');
  }

  await review.viewport(1280, 900);
  await openCommit();
  await review.fill('.pd-commit-branch', 'feature/commit-menu');
  await review.waitFor('window.__commitReview.checkouts.length === 1 && Boolean(document.querySelector("[data-action=commit]:not(:disabled)"))');
  await review.click('.pd-commit-include-unstaged input');
  await review.waitFor('document.querySelector(".pd-commit-diff-additions")?.textContent === "+12"');
  await review.click('.pd-commit-files > summary');
  await review.assert('document.querySelectorAll(".pd-commit-files > ul > li").length===1 && document.querySelector(".pd-commit-files").textContent.includes("src/staged.ts") && !document.querySelector(".pd-commit-files").textContent.includes("assets/new-template.png") && !document.querySelector(".pd-commit-files").textContent.includes(window.__commitReview.longPath)', 'Changing scope replaces the file list and excludes unstaged new binary files');
  await review.screenshot('commit-menu-staged-only');

  await review.evaluate('window.__commitReview.generationMode = "fail"');
  await review.click('[data-action=commit]');
  await review.waitFor('document.querySelector(".pd-commit-warning")?.textContent.includes("Fixture model unavailable")');
  await review.assert('window.__commitReview.commits.length === 0 && window.__commitReview.pushes.length === 0 && !document.querySelector("[data-action=commit]").disabled', 'A failed model call leaves the menu available without a Git write');
  await review.screenshot('commit-menu-generation-error');
  await review.evaluate('window.__commitReview.generationMode = "empty"');
  await review.click('[data-action=commit]');
  await review.waitFor('window.__commitReview.generated.length === 2 && Boolean(document.querySelector(".pd-commit-warning")) && !document.querySelector("[data-action=commit]").disabled');
  await review.assert('window.__commitReview.commits.length === 0', 'Whitespace-only model output cannot create a commit');

  await review.evaluate('window.__commitReview.generationMode = "pending"');
  await review.click('[data-action=commit]');
  await review.waitFor('typeof window.__commitReview.finishGeneration === "function"');
  await review.assert('document.querySelector("#pd-commit-message").disabled && document.querySelector(".pd-commit-include-unstaged input").disabled && [...document.querySelectorAll(".pd-commit-actions button")].every(button => button.disabled)', 'Generation locks the message, scope, and actions');
  await review.assert('document.activeElement === document.querySelector(".pd-commit-dialog")', 'The dialog retains focus while all its controls are disabled');
  for (const shift of [false, true]) {
    await review.key('Tab', { shift });
    await review.assert('Boolean(document.activeElement?.closest(".pd-commit-dialog"))', 'Tab and Shift+Tab cannot leave the busy dialog');
  }
  await review.screenshot('commit-menu-generating');
  await review.evaluate('window.__commitReview.finishGeneration("refactor: staged commit menu")');
  await review.waitFor('window.__commitReview.commits.length === 1');
  await review.assert('window.__commitReview.generated.every(context => context === "DIFF:feature/commit-menu:stagedOnly") && window.__commitReview.commits[0].id === "feature/commit-menu:stagedOnly" && window.__commitReview.commits[0].message === "refactor: staged commit menu" && window.__commitReview.pushes.length === 0', 'Automatic generation and commit use the same staged preview');
  await closed();

  await openCommit();
  await review.fill('#pd-commit-message', 'fix: preserve handwritten message');
  await review.key('Enter', { ctrl: true });
  await review.waitFor('window.__commitReview.commits.length === 2');
  await review.assert('window.__commitReview.generated.length === 3 && window.__commitReview.commits[1].message === "fix: preserve handwritten message" && window.__commitReview.pushes.length === 0', 'Ctrl+Enter commits handwritten text without generation or pushing');
  await closed();

  await review.evaluate('window.__commitReview.generationMode = "success"; window.__commitReview.failPush = true');
  await openCommit();
  await review.click('[data-action=commit-and-push]');
  await review.waitFor('document.querySelector(".pd-commit-warning")?.textContent.includes("Fixture push unavailable")');
  await review.assert('window.__commitReview.commits.length === 3 && window.__commitReview.pushes.length === 1 && document.querySelector("[data-action=commit]").disabled && document.querySelector("[data-action=commit-and-push]").disabled && !document.querySelector("[data-action=push]").disabled', 'A failed push preserves the successful commit and exposes only push retry');
  await review.assert('window.__commitReview.pushes[0].target.cwd===window.__modelReview.snapshot.cwd && window.__commitReview.pushes[0].target.branch==="feature/commit-menu" && window.__commitReview.pushes[0].target.head===window.__commitReview.head', 'Commit-and-push binds the push to its preview branch and newly returned commit hash');
  await review.screenshot('commit-menu-push-retry');
  await review.click('[data-action=push]');
  await review.waitFor('window.__commitReview.pushes.length === 2');
  await review.assert('window.__commitReview.commits.length === 3 && JSON.stringify(window.__commitReview.pushes[0])===JSON.stringify(window.__commitReview.pushes[1])', 'Retrying push never duplicates the commit or changes its target');
  await closed();

  await review.evaluate('window.__commitReview.clean = true');
  await openCommit();
  await review.assert('document.querySelector("[data-action=commit]").disabled && document.querySelector("[data-action=commit-and-push]").disabled && !document.querySelector("[data-action=push]").disabled', 'A clean repository still allows pushing existing commits');
  await review.screenshot('commit-menu-clean');
  await review.click('[data-action=push]');
  await review.waitFor('window.__commitReview.pushes.length === 3');
  await review.assert('window.__commitReview.pushes[2].target.head===window.__commitReview.head && window.__commitReview.pushes[2].target.branch===window.__commitReview.branch', 'Push-only uses the branch and HEAD from the inspected clean preview');
  await closed();
  await review.record('commit-menu-actions', '({ scopes: window.__commitReview.scopes, generated: window.__commitReview.generated, commits: window.__commitReview.commits, pushes: window.__commitReview.pushes, checkouts: window.__commitReview.checkouts })');

  for (const changedTarget of ['branch', 'head']) {
    await review.reloadWithFixture(`(${installCommitFixture.toString()})()`);
    await openCommit();
    await review.evaluate('window.__commitReview.failPush=true');
    await review.fill('#pd-commit-message', 'fix: keep push target stable');
    await review.click('[data-action=commit-and-push]');
    await review.waitFor('document.querySelector(".pd-commit-warning")?.textContent.includes("Fixture push unavailable")');
    await review.evaluate(changedTarget === 'branch'
      ? 'window.__commitReview.branch="feature/commit-menu"'
      : 'window.__commitReview.head="b".repeat(40)');
    await review.click('[data-action=push]');
    await review.waitFor('document.querySelector(".pd-commit-warning")?.textContent.includes("Fixture push target changed")');
    await review.assert('window.__commitReview.commits.length===1 && window.__commitReview.pushes.length===2 && window.__commitReview.pushedTargets.length===0 && JSON.stringify(window.__commitReview.pushes[0])===JSON.stringify(window.__commitReview.pushes[1]) && !document.querySelector(".pd-commit-ok") && document.querySelector("[data-action=commit]").disabled && document.querySelector("[data-action=commit-and-push]").disabled', 'External ' + changedTarget + ' changes reject the original-target retry without a success message or duplicate commit');
    await review.assert('Boolean(document.querySelector(".pd-commit-refresh:not(:disabled)"))', 'A failed push after commit still offers an explicit target refresh');
    await review.screenshot('commit-menu-stale-' + changedTarget);
    await review.evaluate('window.__commitReview.clean=true');
    await review.click('.pd-commit-refresh');
    await review.waitFor('!document.querySelector(".pd-commit-warning") && !document.querySelector(".pd-commit-include-unstaged input").disabled && !document.querySelector("[data-action=push]").disabled');
    await review.assert('document.querySelector(".pd-commit-branch").value===window.__commitReview.branch && !document.querySelector("#pd-commit-message").disabled && document.querySelector("[data-action=commit]").disabled && document.querySelector("[data-action=commit-and-push]").disabled', 'Refreshing loads the current repository target and clears the consumed commit state');
    await review.click('[data-action=push]');
    await review.waitFor('window.__commitReview.pushedTargets.length===1');
    await review.assert('window.__commitReview.commits.length===1 && window.__commitReview.pushes.length===3 && window.__commitReview.pushes[2].target.branch===window.__commitReview.branch && window.__commitReview.pushes[2].target.head===window.__commitReview.head && Boolean(document.querySelector(".pd-commit-ok"))', 'Pushing after explicit refresh uses the new target and does not repeat the earlier commit');
    await review.record('commit-menu-refreshed-' + changedTarget, '({ branch: window.__commitReview.branch, head: window.__commitReview.head, commits: window.__commitReview.commits, pushes: window.__commitReview.pushes, pushedTargets: window.__commitReview.pushedTargets })');
    await closed();
  }
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; return true; };
  const noop = async () => {};
  await commitMenuScenarios({ evaluate: compile, reloadWithFixture: compile, waitFor: compile, assert: compile, record: async (_name, expression) => compile(expression), click: noop, viewport: noop, reducedMotion: noop, screenshot: noop, fill: noop, key: noop });
  console.log(`Prepared ${count} commit menu expressions; no browser launched.`);
}
