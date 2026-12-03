// Built-renderer regression with an owned headless shell and mock bridge only.
// node tests/fixtures/model-settings/run.mjs --run --width=1000 --scenario=../responsive-summary/notifications.mjs
export default async function summaryNotifications(review) {
  const trigger = '.pd-conversation-summary-btn';
  const hasDot = `getComputedStyle(document.querySelector('${trigger}'), '::after').content === '""'`;
  await review.viewport(1000, 800);
  await review.reloadWithFixture(`(() => {
    const f = window.__modelReview, now = Date.now();
    localStorage.setItem('pi-desktop.workbench-open', 'false');
    f.snapshot.messages = [{ id: 'summary-notification', order: 0, role: 'user', text: '检查摘要提示点在查看后是否消失。', status: 'done' }];
    f.snapshot.historyTotal = 1;
    f.snapshot.activities = [];
    f.snapshot.subagentFleet = { generatedAt: now, omittedRuns: 0, omittedChildren: 0, runs: [
      { id: 'notification-first', kind: 'subagent', label: '正在检查的任务', state: 'running', startedAt: now, activity: { currentTool: 'read' } },
      { id: 'notification-done', kind: 'subagent', label: '已完成的任务', state: 'complete', startedAt: now - 10000, endedAt: now - 5000 },
    ] };
    window.piDesktop.getWorkspaceGitStatus = async () => ({ isRepository: true, branch: 'main', entries: [], ahead: 0, behind: 0, truncated: false });
  })()`);
  await review.reducedMotion(true);
  await review.waitFor(`Boolean(document.querySelector('${trigger}')) && document.querySelector('.pd-summary-dock').hidden`);
  await review.assert(hasDot, 'A new running task draws the summary notification dot');
  await review.screenshot('summary-notification-unread');

  await review.click(trigger);
  await review.waitFor('Boolean(document.querySelector(".pd-summary-popover"))');
  await review.assert(`!(${hasDot})`, 'Opening the summary removes the actual CSS dot');
  await review.assert('document.querySelector(".pd-summary-agent-counts").textContent.includes("1 运行中")', 'Acknowledging the dot preserves the running task count');
  await review.screenshot('summary-notification-read-open');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-summary-popover")');
  await review.assert(`!(${hasDot})`, 'Closing the summary does not restore the acknowledged dot');
  await review.screenshot('summary-notification-read-closed');

  await review.evaluate(`(() => {
    const f = window.__modelReview;
    Object.assign(f.snapshot.subagentFleet.runs[0], { updatedAt: Date.now(), activity: { currentTool: 'grep', toolCount: 2 } });
    f.emitAgent({ type: 'subagent-fleet', fleet: structuredClone(f.snapshot.subagentFleet) });
  })()`);
  await review.settle();
  await review.assert(`!(${hasDot})`, 'Streaming progress on the same task does not light the dot again');
  await review.evaluate(`(() => {
    const f = window.__modelReview;
    f.snapshot.subagentFleet.runs[0].id = 'notification-second';
    f.emitAgent({ type: 'subagent-fleet', fleet: structuredClone(f.snapshot.subagentFleet) });
  })()`);
  await review.waitFor(hasDot);
  await review.assert(hasDot, 'Replacing a running task with a new identity lights the dot at the same count');

  await review.viewport(1800, 1000);
  await review.waitFor('Boolean(document.querySelector(".pd-summary-dock:not([hidden]) .pd-summary-card"))');
  await review.assert(`!(${hasDot})`, 'The visible wide summary automatically acknowledges new work');
  await review.click(trigger);
  await review.assert(`document.querySelector('.pd-summary-dock').hidden && !(${hasDot})`, 'Dismissing the wide summary keeps its work acknowledged');
  await review.assert('document.documentElement.scrollWidth <= innerWidth', 'Notification changes cause no horizontal overflow');
}
