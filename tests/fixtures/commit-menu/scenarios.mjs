// Run after building with the isolated renderer; all model and Git actions are mocks.
// node tests/fixtures/model-settings/run.mjs --run --theme=dark --scenario=../commit-menu/scenarios.mjs
// node tests/fixtures/model-settings/run.mjs --run --theme=light --scenario=../commit-menu/scenarios.mjs
function installCommitFixture() {
  const fixture = window.__modelReview, cwd = fixture.snapshot.cwd;
  localStorage.setItem('pi-desktop.workbench-open', 'false');
  const state = window.__commitReview = {
    branch: 'main', head: 'a'.repeat(40), clean: false, scopes: [], generated: [], commits: [], pushes: [], pushedTargets: [], checkouts: [],
    generationMode: 'success', failPush: false, upstreamWarning: null,
    remote: 'origin', url: 'https://example.invalid/project.git', ref: null,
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
  const pushTarget = () => {
    const target = { remote: state.remote, url: state.url, ref: state.ref ?? `refs/heads/${state.branch}` };
    // Deterministic fixture fingerprint; production computes it from the actual destination.
    let hash = 2166136261;
    for (const char of JSON.stringify(target)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    return { ...target, fingerprint: (hash >>> 0).toString(16).padStart(8, '0').repeat(8) };
  };
  state.currentPushTarget = pushTarget;
  mock('getWorkspaceGitPushTarget', (requestedCwd, branch) => {
    if (requestedCwd !== cwd || branch !== state.branch) throw new Error('Fixture push target changed; refresh preview');
    return pushTarget();
  });
  mock('getWorkspaceGitStatus', () => ({ isRepository: true, branch: state.branch, entries: state.clean ? [] : [{ path: 'src/view.tsx', status: 'MM' }], truncated: false }));
  mock('getWorkspaceBranches', () => ({ isRepository: true, current: state.branch, detached: false, branches: ['main', 'feature/commit-menu'] }));
  mock('checkoutWorkspaceBranch', async branch => {
    await new Promise(resolve => { state.finishCheckout = resolve; });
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
    if (!target || target.cwd !== cwd || target.branch !== state.branch || target.head !== state.head
      || JSON.stringify(target.target) !== JSON.stringify(pushTarget())) throw new Error('推送预览无效：Fixture push target changed; refresh preview');
    if (state.failPush) { state.failPush = false; throw new Error('Fixture push unavailable'); }
    state.pushedTargets.push(structuredClone(target));
    return { pushed: true, ...(state.upstreamWarning ? { upstreamWarning: state.upstreamWarning } : {}) };
  });
}

export default async function commitMenuScenarios(review) {
  const openCommit = async () => {
    await review.click('.pd-chat-header-more');
    await review.evaluate(`[...document.querySelectorAll('[role=menuitem]')].find(button => /提交|Commit/.test(button.textContent)).click()`);
    await review.waitFor('Boolean(document.querySelector(".pd-commit-include-unstaged input:not(:disabled)"))');
    await review.waitFor('Boolean(document.querySelector(".pd-commit-push-target-url"))');
  };
  const closed = () => review.waitFor('!document.querySelector(".pd-commit-dialog")');
  const notice = '.pd-operation-notice[data-operation-id^="git-"]:not([inert])';
  const retry = notice + '.is-error .pd-operation-notice-retry';
  const result = async (kind, message) => {
    await closed();
    await review.waitFor(`document.querySelector(${JSON.stringify(notice + '.is-' + kind)})?.textContent.includes(${JSON.stringify(message)})`);
  };
  const assertPushTarget = label => review.assert(`(() => {
    const target=window.__commitReview.currentPushTarget();
    return document.querySelector('.pd-commit-push-target')?.textContent.includes(target.remote)
      && document.querySelector('.pd-commit-push-target-url')?.textContent.includes(target.url)
      && document.querySelector('.pd-commit-push-target-ref')?.textContent.includes(target.ref);
  })()`, label);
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
    await assertPushTarget('The remote, repository address and destination branch are visible before pushing');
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
  // This controlled select only reflects a checkout once the host confirms it.
  await review.evaluate(`(() => {
    const select = document.querySelector('.pd-commit-branch:not(:disabled)');
    select.focus();
    select.value = 'feature/commit-menu';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await review.waitFor('typeof window.__commitReview.finishCheckout === "function" && document.activeElement === document.querySelector(".pd-commit-dialog")');
  await review.assert('document.querySelector("#pd-commit-message").disabled && document.querySelector(".pd-commit-include-unstaged input").disabled && [...document.querySelectorAll(".pd-commit-actions button")].every(button => button.disabled)', 'In-dialog branch changes lock the message, scope, and actions');
  for (const shift of [false, true]) {
    await review.key('Tab', { shift });
    await review.assert('Boolean(document.activeElement?.closest(".pd-commit-dialog"))', 'Tab and Shift+Tab cannot leave the busy dialog');
  }
  await review.evaluate('window.__commitReview.finishCheckout()');
  await review.waitFor('window.__commitReview.checkouts.length === 1 && document.querySelector(".pd-commit-branch").value === "feature/commit-menu" && Boolean(document.querySelector("[data-action=commit]:not(:disabled)"))');
  await review.click('.pd-commit-include-unstaged input');
  await review.waitFor('document.querySelector(".pd-commit-diff-additions")?.textContent === "+12"');
  await review.click('.pd-commit-files > summary');
  await review.assert('document.querySelectorAll(".pd-commit-files > ul > li").length===1 && document.querySelector(".pd-commit-files").textContent.includes("src/staged.ts") && !document.querySelector(".pd-commit-files").textContent.includes("assets/new-template.png") && !document.querySelector(".pd-commit-files").textContent.includes(window.__commitReview.longPath)', 'Changing scope replaces the file list and excludes unstaged new binary files');
  await review.screenshot('commit-menu-staged-only');

  await review.evaluate('window.__commitReview.generationMode = "fail"');
  await review.click('[data-action=commit]');
  await result('error', 'Fixture model unavailable');
  await review.assert(`window.__commitReview.commits.length === 0 && window.__commitReview.pushes.length === 0 && document.querySelector('${retry}')?.textContent === '重试'`, 'A failed model call offers retry without a Git write');
  await review.screenshot('commit-menu-generation-error');
  await review.evaluate('window.__commitReview.generationMode = "empty"');
  await review.click(retry);
  await result('error', '模型未返回提交消息');
  await review.assert('window.__commitReview.generated.length === 2 && window.__commitReview.commits.length === 0', 'Whitespace-only model output cannot create a commit');

  await review.evaluate('window.__commitReview.generationMode = "pending"');
  await review.click(retry);
  await review.waitFor('typeof window.__commitReview.finishGeneration === "function"');
  await result('pending', '正在生成提交信息');
  await review.assert(`document.querySelector('${notice}').getAttribute('aria-busy') === 'true' && !document.querySelector('${retry}')`, 'Background generation has a busy notice and cannot be retried while running');
  await review.screenshot('commit-menu-generating');
  await openCommit();
  await review.assert('document.querySelector("[data-action=commit]").disabled && document.querySelector("[data-action=commit-and-push]").disabled && document.querySelector(".pd-commit-dialog").textContent.includes("正在后台提交更改")', 'Reopening during background generation cannot start a duplicate commit');
  await review.key('Enter', { ctrl: true });
  await review.assert('window.__commitReview.generated.length === 3 && window.__commitReview.commits.length === 0', 'Ctrl+Enter also respects the background lock');
  await review.key('Escape');
  await closed();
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
  await result('error', 'Fixture push unavailable');
  await review.assert(`window.__commitReview.commits.length === 3 && window.__commitReview.pushes.length === 1 && document.querySelectorAll('${retry}').length === 1 && document.querySelector('${retry}').textContent === '重试推送' && document.querySelector('${notice}').textContent.includes(window.__commitReview.head)`, 'A failed push preserves the successful commit and exposes only push retry');
  await review.assert('window.__commitReview.pushes[0].target.cwd===window.__modelReview.snapshot.cwd && window.__commitReview.pushes[0].target.branch==="feature/commit-menu" && window.__commitReview.pushes[0].target.head===window.__commitReview.head', 'Commit-and-push binds the push to its preview branch and newly returned commit hash');
  await review.screenshot('commit-menu-push-retry');
  await review.click(retry);
  await result('success', '并推送');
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

  for (const changedTarget of ['branch', 'head', 'remote', 'url', 'ref']) {
    await review.reloadWithFixture(`(${installCommitFixture.toString()})()`);
    await openCommit();
    await review.evaluate('window.__commitReview.failPush=true');
    await review.fill('#pd-commit-message', 'fix: keep push target stable');
    await review.click('[data-action=commit-and-push]');
    await result('error', 'Fixture push unavailable');
    await review.evaluate({
      branch: 'window.__commitReview.branch="feature/commit-menu"',
      head: 'window.__commitReview.head="b".repeat(40)',
      remote: 'window.__commitReview.remote="fork"',
      url: 'window.__commitReview.url="https://example.invalid/another-repository.git"',
      ref: 'window.__commitReview.ref="refs/heads/release"',
    }[changedTarget]);
    await review.click(retry);
    await result('error', 'Fixture push target changed');
    await review.assert(`window.__commitReview.commits.length===1 && window.__commitReview.pushes.length===2 && window.__commitReview.pushedTargets.length===0 && JSON.stringify(window.__commitReview.pushes[0])===JSON.stringify(window.__commitReview.pushes[1]) && !document.querySelector('${notice}.is-success') && !document.querySelector('${retry}')`, 'External ' + changedTarget + ' changes reject the original-target retry without success, duplicate commit, or another stale retry');
    await review.assert(`document.querySelector('${notice}').textContent.includes(window.__commitReview.pushes[0].target.head) && window.__commitReview.scopes.length === 1`, 'Rejected retry identifies the original commit and does not implicitly refresh the destination');
    await review.screenshot('commit-menu-stale-' + changedTarget);
    await review.evaluate('window.__commitReview.clean=true');
    await review.click(notice + ' .pd-operation-notice-close');
    await openCommit();
    await review.waitFor('!document.querySelector(".pd-commit-warning") && !document.querySelector(".pd-commit-include-unstaged input").disabled && !document.querySelector("[data-action=push]").disabled');
    await review.assert('document.querySelector(".pd-commit-branch").value===window.__commitReview.branch && !document.querySelector("#pd-commit-message").disabled && document.querySelector("[data-action=commit]").disabled && document.querySelector("[data-action=commit-and-push]").disabled', 'Refreshing loads the current repository target and clears the consumed commit state');
    await assertPushTarget('Explicit refresh displays the changed destination for a new user-confirmed push');
    await review.click('[data-action=push]');
    await review.waitFor('window.__commitReview.pushedTargets.length===1');
    await result('success', '已推送当前分支');
    await review.assert('window.__commitReview.commits.length===1 && window.__commitReview.pushes.length===3 && window.__commitReview.pushes[2].target.branch===window.__commitReview.branch && window.__commitReview.pushes[2].target.head===window.__commitReview.head && JSON.stringify(window.__commitReview.pushes[2].target.target)===JSON.stringify(window.__commitReview.currentPushTarget())', 'Pushing after explicit refresh uses the new target and does not repeat the earlier commit');
    await review.record('commit-menu-refreshed-' + changedTarget, '({ branch: window.__commitReview.branch, head: window.__commitReview.head, commits: window.__commitReview.commits, pushes: window.__commitReview.pushes, pushedTargets: window.__commitReview.pushedTargets })');
    await closed();
  }

  for (const action of ['commit-and-push', 'push']) {
    await review.reloadWithFixture(`(${installCommitFixture.toString()})()`);
    await review.evaluate(`window.__commitReview.upstreamWarning='Fixture upstream config unavailable'; window.__commitReview.clean=${action === 'push'}`);
    await openCommit();
    if (action === 'commit-and-push') await review.fill('#pd-commit-message', 'fix: separate push and tracking outcomes');
    await review.click(`[data-action=${action}]`);
    await result('warning', 'Fixture upstream config unavailable');
    await review.assert(`window.__commitReview.pushedTargets.length===1 && window.__commitReview.commits.length===${action === 'push' ? 0 : 1}
      && document.querySelector('${notice}').textContent.includes('已推送')
      && !document.querySelector('${notice}').textContent.includes('推送失败')
      && !document.querySelector('${notice} .pd-operation-notice-retry, .pd-commit-actions, .pd-commit-refresh')`, 'A completed push with a tracking warning is successful and cannot be retried or committed twice');
    await review.evaluate('new Promise(resolve=>setTimeout(resolve, 1600))');
    await review.assert(`document.querySelector('${notice}.is-warning')?.getAttribute('aria-busy') === 'false' && !document.querySelector('.pd-commit-dialog')`, 'The completed warning stays readable without a busy dialog');
    await review.screenshot('commit-menu-upstream-warning-' + action);
    await review.click(notice + ' .pd-operation-notice-close');
    await review.waitFor(`!document.querySelector('${notice}')`);
  }
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; return true; };
  const noop = async () => {};
  await commitMenuScenarios({ evaluate: compile, reloadWithFixture: compile, waitFor: compile, assert: compile, record: async (_name, expression) => compile(expression), click: noop, viewport: noop, reducedMotion: noop, screenshot: noop, fill: noop, key: noop });
  console.log(`Prepared ${count} commit menu expressions; no browser launched.`);
}
