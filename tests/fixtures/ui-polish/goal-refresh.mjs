// node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-polish/goal-refresh.mjs
function seedGoals() {
  const fixture = window.__modelReview;
  const { cwd } = fixture.snapshot;
  const other = cwd + '-second';
  const state = window.__goalReview = { cwd, other, calls: [], current: '初始目标', secondary: '检查另一项目' };
  window.piDesktop.listWorkspaces = async () => [cwd, other];
  window.piDesktop.listSlashCommands = async () => [
    { name: 'goal-status', source: 'extension' },
    { name: 'goal-focus', source: 'prompt' },
  ];
  window.piDesktop.executeSlashCommand = async request => { state.calls.push(request); };
  window.piDesktop.getGoalSnapshot = async path => {
    const snapshot = {
      cwd: path, available: true, recentEvents: [],
      goals: [{
        id: 'review', objective: path === cwd ? state.current : state.secondary,
        status: state.completed ? 'complete' : 'active', autoContinue: true,
        tasks: [], pendingTasks: 0, completedTasks: 0, skippedTasks: 0, tokensUsed: 0, activeSeconds: 0,
      }],
    };
    if (path === cwd && state.delayNext) {
      state.delayNext = false;
      await new Promise(resolve => { state.release = resolve; });
    }
    return snapshot;
  };
}

export default async function goalRefresh(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.viewport(1440, 900);
  await review.reducedMotion(true);
  await review.reloadWithFixture(`(${seedGoals.toString()})();`);
  const title = "document.querySelector('.pd-goal-strip .pd-goal-strip-objective')?.textContent";
  await review.waitFor(`${title} === '初始目标'`);
  await review.click('.pd-goal-strip');
  await review.waitFor("Boolean(document.querySelector('.pd-goal-actions button') && document.querySelector('.pd-goal-other-workspace'))");
  await review.assert("document.querySelectorAll('.pd-goal-actions button').length === 1 && document.querySelector('.pd-goal-actions button').textContent === '详情'", 'Only installed extension commands appear');
  await review.evaluate('window.__goalReview.delayNext = true');
  await review.click('.pd-goal-actions button');
  await review.assert("window.__goalReview.calls[0]?.name === 'goal-status' && window.__goalReview.calls[0].sessionId === window.__modelReview.snapshot.sessionId", 'Command targets the displayed session');
  await review.evaluate(`window.__goalReview.secondary = '另一项目有更新';
    window.__modelReview.emit('onGoalChanged', window.__goalReview.other)`);
  await review.waitFor("document.querySelector('.pd-goal-other-workspace')?.textContent.includes('另一项目有更新')");

  // Let the command's fallback read start, then deliver a newer watcher result first.
  await review.waitFor('typeof window.__goalReview.release === "function"');
  await review.evaluate(`window.__goalReview.current = '最新目标';
    window.__modelReview.emit('onGoalChanged', window.__goalReview.cwd)`);
  await review.waitFor(`${title} === '最新目标'`);
  await review.evaluate('window.__goalReview.release()');
  await review.settle();
  await review.assert(`${title} === '最新目标'`, 'A late fallback cannot overwrite a newer watcher result');
  await review.screenshot('goal-refresh');

  await review.evaluate(`(() => {
    const state = window.__goalReview;
    state.current = '新会话目标';
    state.delayNext = true;
    delete state.release;
    window.piDesktop.listSlashCommands = async () => [];
    const fixture = window.__modelReview;
    fixture.snapshot.sessionId = 'next-goal-session';
    fixture.emitAgent({ ...structuredClone(fixture.snapshot), type: 'ready' });
  })()`);
  await review.waitFor('typeof window.__goalReview.release === "function"');
  await review.assert("!document.querySelector('.pd-goal-beacon')", 'The previous panel disappears while a new session loads');
  await review.evaluate('window.__goalReview.release()');
  await review.waitFor(`${title} === '新会话目标'`);
  await review.click('.pd-goal-strip');
  await review.settle();
  await review.assert("!document.querySelector('.pd-goal-actions')", 'The new session does not inherit old commands');
  await review.evaluate(`window.__goalReview.completed = true;
    window.__modelReview.emit('onGoalChanged', window.__goalReview.cwd)`);
  await review.waitFor("!document.querySelector('.pd-goal-beacon')");
}
