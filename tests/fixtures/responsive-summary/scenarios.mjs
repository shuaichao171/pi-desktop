// Owned renderer-only browser: no model calls, credentials or real projects.
export default async function responsiveSummary(review) {
  await review.reloadWithFixture(`(() => {
    const f = window.__modelReview, now = Date.now();
    f.snapshot.messages = [
      { id: 'summary-user', order: 0, role: 'user', text: '检查摘要布局和子智能体任务。', status: 'done', timestamp: now - 60000 },
      { id: 'summary-answer', order: 1, role: 'assistant', text: '已完成 13 项任务。你可以从摘要查看子智能体的历史记录。', status: 'done', timestamp: now },
    ];
    f.snapshot.historyTotal = 2;
    f.snapshot.subagentFleet = { source: 'codex', generatedAt: now, omittedRuns: 0, omittedChildren: 0,
      runs: Array.from({length:13}, (_, i) => ({ id: 'summary-agent-' + i, kind: 'subagent', label: 'Review task ' + (i + 1), state: 'complete', startedAt: now - 90000000, endedAt: now - 86400000 })) };
    window.piDesktop.getWorkspaceGitStatus = async () => ({ isRepository: true, branch: 'main', entries: [], ahead: 0, behind: 0, truncated: false });
    window.piDesktop.listSlashCommands = async () => [{ name: 'subagents-inspect-rpc', description: 'Inspect', source: 'builtin' }];
  })()`);
  await review.reducedMotion(true);
  await review.viewport(1800, 1000);
  await review.waitFor('Boolean(document.querySelector(".pd-summary-dock:not([hidden]) .pd-summary-card"))');
  await review.assert('document.querySelector(".pd-summary-dock").textContent.includes("13 完成")', 'Completed agents remain in the embedded summary');
  await review.assert('!document.querySelector(".pd-summary-popover")', 'Wide layout mounts only the embedded summary');
  await review.assert(`(() => { const body=document.querySelector('.pd-conversation-body').getBoundingClientRect(), dock=document.querySelector('.pd-summary-dock').getBoundingClientRect(); return body.right<=dock.left+1; })()`, 'The summary reserves space beside the conversation');
  await review.screenshot('summary-wide');
  await review.click('.pd-summary-disclosure');
  await review.assert('!document.querySelector(".pd-summary-subagents-trigger")', 'The subagent summary collapses independently');
  await review.click('.pd-summary-disclosure');
  await review.click('.pd-summary-subagents-trigger');
  await review.waitFor('Boolean(document.querySelector(".pd-fleet-sidepanel:not([aria-hidden=true])"))');
  await review.assert('document.querySelector("[data-fleet-group=active]").textContent.includes("0")', 'The active group retains its empty state');
  await review.assert('document.querySelectorAll("[data-fleet-group=finished] .pd-fleet-node-row").length === 10', 'History initially shows ten agents');
  await review.screenshot('summary-subagents');
  await review.click('.pd-fleet-show-more');
  await review.assert('document.querySelectorAll("[data-fleet-group=finished] .pd-fleet-node-row").length === 13', 'Show more reveals the remaining history');
  await review.evaluate('document.querySelector(".pd-fleet-sidepanel").focus()');
  await review.key('Escape');
  await review.viewport(1000, 800);
  await review.waitFor('document.querySelector(".pd-summary-dock").hidden && !document.querySelector(".pd-summary-popover")');
  await review.click('.pd-conversation-summary-btn');
  await review.waitFor('Boolean(document.querySelector(".pd-summary-popover"))');
  await review.assert('!document.querySelector(".pd-summary-dock .pd-summary-card")', 'Narrow layout mounts only the requested popover');
  await review.screenshot('summary-narrow');
  await review.key('Escape');
  await review.viewport(1800, 1000);
  await review.waitFor('Boolean(document.querySelector(".pd-summary-dock:not([hidden]) .pd-summary-card"))');
  const rect = await review.evaluate(`(() => { const r=document.querySelector('[data-message-id="summary-answer"]').getBoundingClientRect(); return {x:r.left+40,y:r.top+20}; })()`);
  await review.mouseMove(rect.x, rect.y);
  await review.assert('Boolean(document.querySelector("[data-message-id=summary-answer] time[datetime]"))', 'The message exposes its actual timestamp');
  await review.screenshot('message-hover-time');
  await review.assert('document.documentElement.scrollWidth <= innerWidth', 'Resizing produces no horizontal page overflow');
}
