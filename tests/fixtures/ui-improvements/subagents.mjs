// Built-renderer checks with an owned headless shell; no model or user session is used.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-improvements/subagents.mjs
function installCompactFleet(mode) {
  const f = window.__modelReview, bridge = window.piDesktop, now = Date.now();
  const info = bridge.getAppInfo.bind(bridge);
  bridge.getAppInfo = async () => ({ ...await info(), windowMode: mode });
  bridge.listSlashCommands = async () => [];
  Object.assign(f.snapshot, {
    status: 'idle', runs: [], activities: [], historyTotal: 1,
    messages: [{ id: 'compact-prompt', order: 0, role: 'user', text: '查看此前子代理的执行记录。', status: 'done' }],
    subagentFleet: { generatedAt: now, omittedRuns: 0, omittedChildren: 0, runs: [
      { id: 'compact-history', kind: 'subagent', label: '历史检查', state: 'complete', startedAt: now - 60000, endedAt: now - 30000 },
    ] },
  });
}

export default async function subagentScenarios(review) {
  const openFleet = async () => {
    if (!await review.evaluate('Boolean(document.querySelector(".pd-summary-subagents-trigger")?.getClientRects().length)')) await review.click('.pd-conversation-summary-btn');
    await review.waitFor('Boolean(document.querySelector(".pd-summary-subagents-trigger"))');
    await review.click('.pd-summary-subagents-trigger');
    await review.waitFor('Boolean(document.querySelector(".pd-fleet-sidepanel[aria-hidden=false]"))');
  };
  await review.reloadWithFixture(`(() => {
    const f = window.__modelReview, bridge = window.piDesktop;
    const now = Date.now();
    window.__fleetCalls = [];
    window.__fleetDelayed = false;
    window.__fleetReplies = [];
    bridge.listSlashCommands = async () => ['subagents-inspect-rpc', 'subagents-steer', 'subagents-stop'].map(name => ({ name, description: name, source: 'extension' }));
    bridge.executeSlashCommand = async request => {
      window.__fleetCalls.push(structuredClone(request));
      if (request.name !== 'subagents-inspect-rpc') return;
      const [requestId, asyncId, childId] = request.args.split(' ');
      const send = () => f.emitAgent({ type: 'subagent-inspect', reply: {
        requestId, asyncId, childId: childId === '--lines' ? undefined : childId,
        label: asyncId, status: 'running', task: '检查子代理的状态与展示，保留父会话的上下文。',
        messages: [{ role: 'user', text: '请检查界面组件与实时状态。' }, { role: 'assistant', text: '已定位 **FleetCard** 和事件订阅。\\n\\n- 保持创建顺序\\n- 按需读取对话' }],
        finalOutput: asyncId === 'review' ? '审查完成：状态更新和列表顺序正常。' : undefined,
      } });
      if (window.__fleetDelayed) window.__fleetReplies.push(send); else send();
    };
    f.snapshot.messages = [
      { id: 'prompt', order: 0, role: 'user', text: '参考 Codex 的子代理展示，改进工作台。', status: 'done' },
      { id: 'reply', order: 1, role: 'assistant', text: '我会分别检查组件结构、事件流和交互状态，然后合并结果。', status: 'done' },
    ];
    f.snapshot.activities = [{ id: 'delegate', order: 2, tool: 'subagent', title: 'subagent', status: 'done', startedAt: now - 62000, endedAt: now - 61000,
      subagent: { agent: 'researcher', task: '检查代理状态与消息事件，整理展示方式', model: 'review-model', runId: 'research', async: true, turnCount: 3, toolCount: 8 } }];
    f.snapshot.subagentFleet = { generatedAt: now, omittedRuns: 0, omittedChildren: 0, runs: [
      { id: 'research', kind: 'subagent', label: 'researcher', state: 'running', startedAt: now - 62000, activity: { currentTool: 'read', turnCount: 3, toolCount: 8 } },
      { id: 'worker', kind: 'subagent', label: 'worker: 调整侧栏与紧凑列表布局', state: 'running', startedAt: now - 32000, activity: { currentTool: 'edit' } },
      { id: 'pipeline', kind: 'workflow', label: '验证工作流', state: 'queued', startedAt: now - 8000, children: [
        { id: 'step-a', kind: 'step', label: '组件审查', state: 'complete', startedAt: now - 8000, endedAt: now - 1000 },
        { id: 'step-b', kind: 'step', label: '窄屏检查', state: 'queued' },
      ] },
      // One parallel dispatch of two agents: the plugin labels the run with every agent name joined.
      { id: 'analysts', kind: 'subagent', label: 'rea-analyst, rea-analyst', state: 'running', startedAt: now - 20000, children: [
        { id: 'lane-supplement', kind: 'step', label: 'analyst-supplement-1', state: 'running', startedAt: now - 20000, activity: { currentTool: 'bash' } },
        { id: 'lane-fix', kind: 'step', label: 'analyst-fix-1', state: 'running', startedAt: now - 20000 },
      ] },
      { id: 'review', kind: 'subagent', label: 'reviewer', state: 'complete', startedAt: now - 90000, endedAt: now - 20000 },
      { id: 'failed', kind: 'subagent', label: 'tester', state: 'failed', startedAt: now - 45000, endedAt: now - 5000 },
      // A run with a single lane is that one agent.
      { id: 'solo', kind: 'subagent', label: 'rea-analyst', state: 'complete', startedAt: now - 70000, endedAt: now - 30000, children: [
        { id: 'solo-lane', kind: 'step', label: 'analyst-solo-1', state: 'complete', startedAt: now - 70000, endedAt: now - 30000 },
      ] },
    ] };
    f.snapshot.historyTotal = 2;
    f.snapshot.status = 'busy';
  })()`);
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  await review.waitFor('Boolean(document.querySelector("[data-subagent-disclosure]"))');
  await review.assert('!document.querySelector(".pd-fleet-card") && !document.querySelector(".pd-fleet-sidepanel[aria-hidden=false]")', 'Agents live in the conversation without a persistent box above the composer');
  await review.assert('document.querySelector("[data-subagent-disclosure]")?.getAttribute("aria-expanded") === "false"', 'Delegation records stay compact while running');
  await review.assert('document.querySelector("[data-subagent-run=research]")?.dataset.subagentState === "running"', 'A finished dispatch tool keeps showing the real running agent state');
  await review.screenshot('subagents-inline-collapsed');
  await review.click('[data-subagent-disclosure]');
  await review.assert('Boolean(document.querySelector(".pd-subagent-agent-link")) && !document.querySelector(".pd-fleet-sidepanel[aria-hidden=false]")', 'Expanding the status line reveals activity without opening the side pane');
  await review.screenshot('subagents-inline-expanded');
  await openFleet();
  await review.waitFor('document.querySelectorAll(".pd-fleet-node-row").length === 9');
  await review.assert('[...document.querySelectorAll(".pd-fleet-group > h4")].map(x=>x.textContent).join("|") === "进行中· 5|已结束· 4"', 'Completed lanes move to Done even while their workflow is active');
  await review.assert('document.querySelectorAll(".pd-fleet-group")[1].textContent.includes("组件审查") && !document.querySelectorAll(".pd-fleet-group")[0].textContent.includes("组件审查")', 'A completed step appears only in the completed group');
  await review.assert('document.querySelectorAll(".pd-fleet-node-row").length === 9 && document.querySelector("[data-fleet-group=active] h4").textContent === "进行中· 5"', 'The panel counts real agents, so one parallel call of two reads as two');
  await review.assert('(() => { const batch=[...document.querySelectorAll(".pd-fleet-batch")].find(x=>x.querySelector(".pd-fleet-batch-label")?.textContent === "rea-analyst"); return Boolean(batch) && !batch.querySelector(":scope > .pd-fleet-node-row") && batch.querySelector(".pd-fleet-batch-count").textContent === "2 个子代理" && [...batch.querySelectorAll(".pd-fleet-children .pd-fleet-node-label")].map(x=>x.textContent).join("|") === "analyst-supplement-1|analyst-fix-1"; })()', 'A parallel dispatch is a heading over its two agents; a repeated name is shown once beside the count');
  await review.assert('(() => { const labels=[...document.querySelectorAll(".pd-fleet-node-label")].map(x=>x.textContent); return labels.includes("analyst-solo-1") && !labels.includes("rea-analyst"); })()', 'A single-lane run shows as one agent row named after its lane');
  await review.assert('document.querySelector(".pd-fleet-node-row")?.title.includes("检查代理状态")', 'Exact run IDs connect the compact row tooltip with its delegation record');
  await review.assert('(() => { const p=document.querySelector(".pd-fleet-sidepanel").getBoundingClientRect(), c=document.querySelector(".pd-conversation-body").getBoundingClientRect(); return c.right <= p.left+1 && p.width >= 300 && p.right <= innerWidth+1; })()', 'Wide layout keeps chat and agents side by side in the shared workbench');
  await review.screenshot('subagents-overview');
  await review.click('.pd-fleet-batch-row[aria-label^="rea-analyst ·"]');
  await review.waitFor('document.querySelector(".pd-fleet-detail-heading h4")?.textContent === "rea-analyst · 2 个子代理"');
  await review.assert('window.__fleetCalls.at(-1).args.endsWith(" analysts --lines 60") && Boolean(document.querySelector(".pd-fleet-detail-actions"))', 'The batch heading opens the whole dispatch, which keeps its stop and steer controls');
  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.waitFor('document.querySelectorAll(".pd-fleet-node-row").length === 9');
  await review.evaluate(`(() => { const f=window.__modelReview; window.__fleetFirstRow=document.querySelector('.pd-fleet-node-row'); f.snapshot.subagentFleet.runs[0].updatedAt=Date.now(); f.snapshot.subagentFleet.runs[0].activity.currentTool='grep'; f.emitAgent({type:'subagent-fleet',fleet:structuredClone(f.snapshot.subagentFleet)}); })()`);
  await review.assert('window.__fleetFirstRow === document.querySelector(".pd-fleet-node-row")', 'Progress updates preserve the identity and position of an agent row');
  await review.evaluate('window.__fleetBefore = document.querySelector(".pd-fleet-node-meta time").textContent');
  await review.waitFor('document.querySelector(".pd-fleet-node-meta time").textContent !== window.__fleetBefore');
  await review.click('.pd-fleet-node-row');
  await review.waitFor('Boolean(document.querySelector(".pd-fleet-inspect-task"))');
  await review.assert('document.querySelector(".pd-fleet-detail-heading h4")?.textContent === "researcher" && document.querySelector(".pd-fleet-detail-meta").textContent.includes("review-model")', 'Detail retains identity, model and live state');
  await review.assert('window.__fleetCalls.at(-1).name === "subagents-inspect-rpc" && window.__fleetCalls.at(-1).args.includes(" research --lines 60")', 'Inspection addresses the selected run');
  await review.assert('window.__fleetCalls.every(call => call.control === true)', 'Panel commands are controls, not conversation turns');
  await review.screenshot('subagents-detail');
  await review.clickText('.pd-fleet-detail-actions button', '引导');
  await review.fill('.pd-fleet-steer textarea', '请优先检查错误与等待状态');
  await review.click('.pd-fleet-steer button[type=submit]');
  await review.waitFor('window.__fleetCalls.some(x=>x.name === "subagents-steer")');
  await review.assert('window.__fleetCalls.find(x=>x.name === "subagents-steer").args === "research 请优先检查错误与等待状态"', 'Steering sends the exact run ID and typed message');
  await review.clickText('.pd-fleet-detail-actions button', '停止');
  await review.waitFor('window.__fleetCalls.some(x=>x.name === "subagents-stop")');
  await review.assert('window.__fleetCalls.find(x=>x.name === "subagents-stop").args === "research"', 'Stop only targets the selected root run');
  await review.evaluate(`(() => { const f=window.__modelReview; Object.assign(f.snapshot.subagentFleet.runs[0],{state:'complete',endedAt:Date.now()}); f.emitAgent({type:'subagent-fleet',fleet:structuredClone(f.snapshot.subagentFleet)}); })()`);
  await review.waitFor('!document.querySelector(".pd-fleet-detail-actions")');
  await review.assert('document.querySelector(".pd-fleet-detail-status[data-fleet-state=complete]")?.textContent.includes("已完成")', 'The open preview follows live completion and removes controls for finished work');
  await review.assert('document.querySelector("[data-subagent-run=research]")?.dataset.subagentState === "complete" && document.querySelector("[data-subagent-disclosure]").getAttribute("aria-expanded") === "true"', 'Fleet completion updates the inline state without collapsing its expanded activity');
  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.clickText('.pd-fleet-node-label', '组件审查');
  await review.waitFor('window.__fleetCalls.at(-1).args.includes(" pipeline step-a --lines 60")');
  await review.assert('!document.querySelector(".pd-fleet-detail-actions")', 'Workflow children are inspected through the parent and never receive unsupported root actions');
  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.evaluate('window.__fleetDelayed = true');
  await review.clickText('.pd-fleet-node-label', 'worker: 调整侧栏与紧凑列表布局');
  await review.waitFor('document.querySelector(".pd-fleet-detail-scroll")?.getAttribute("aria-busy") === "true"');
  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.evaluate('window.__fleetDelayed = false');
  await review.clickText('.pd-fleet-node-label', 'reviewer');
  await review.waitFor('Boolean(document.querySelector(".pd-fleet-final-output"))');
  await review.evaluate('window.__fleetReplies.shift()()');
  await review.assert('document.querySelector(".pd-fleet-detail-heading h4").textContent === "reviewer" && Boolean(document.querySelector(".pd-fleet-final-output"))', 'A stale inspection never replaces another agent preview');
  await review.click('.pd-fleet-detail-nav button[aria-label="刷新对话"]');
  await review.waitFor('Boolean(document.querySelector(".pd-fleet-final-output"))');
  await review.screenshot('subagents-completed');
  await review.viewport(560, 900);
  await review.assert('(() => { const p=document.querySelector(".pd-fleet-sidepanel").getBoundingClientRect(); return p.width <= innerWidth && p.right <= innerWidth+1 && p.height > 500 && document.documentElement.scrollWidth <= innerWidth; })()', 'Narrow layout uses a bounded overlay without horizontal overflow');
  await review.screenshot('subagents-narrow');
  await review.evaluate('document.querySelector(".pd-fleet-sidepanel").focus()');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-fleet-sidepanel[aria-hidden=false]")');
  await review.viewport(1440, 1000);
  await review.click('.pd-subagent-agent-link');
  await review.waitFor('document.querySelector(".pd-fleet-detail-heading h4")?.textContent === "researcher"');
  await review.assert('window.__fleetCalls.at(-1).args.includes(" research --lines 60")', 'The expanded agent entry opens the matching agent directly');
  await review.evaluate(`(() => { const f=window.__modelReview; f.snapshot.sessionId='another-session'; f.snapshot.subagentFleet=null; f.emitAgent({ ...structuredClone(f.snapshot), type:'ready' }); })()`);
  await review.waitFor('!document.querySelector(".pd-fleet-detail-heading")');
  await review.assert('!document.querySelector(".pd-subagent-agent-link")', 'Session changes clear the preview and exact-run links');
  await review.assert('document.querySelector("[data-subagent-run=research]")?.dataset.subagentState === "dispatched" && !document.querySelector("[data-subagent-run=research] .pd-activity-label.is-active")', 'An async acknowledgement without a fleet snapshot says dispatched and does not animate as live work');

  // A real timeout must still fire while the live elapsed clock keeps rendering.
  await review.evaluate(`(() => { const f=window.__modelReview; window.__fleetDelayed=true; f.snapshot.subagentFleet={generatedAt:Date.now(),omittedRuns:0,omittedChildren:0,runs:[{id:'timeout-run',kind:'subagent',label:'等待回复的代理',state:'running',startedAt:Date.now()}]}; f.emitAgent({type:'subagent-fleet',fleet:structuredClone(f.snapshot.subagentFleet)}); })()`);
  await openFleet();
  await review.click('.pd-fleet-node-row');
  await review.waitFor('document.querySelector(".pd-fleet-inspect-error")?.textContent.includes("读取超时")', 20000);
  await review.assert('document.querySelector(".pd-fleet-detail-scroll").getAttribute("aria-busy") === "false"', 'A missing reply ends loading despite one-second elapsed updates');
  await review.evaluate('window.__fleetDelayed=false');
  await review.click('.pd-fleet-detail-nav button[aria-label="刷新对话"]');
  await review.waitFor('Boolean(document.querySelector(".pd-fleet-inspect-task")) && !document.querySelector(".pd-fleet-inspect-error")');
  await review.evaluate(`(() => { const f=window.__modelReview; window.piDesktop.listSlashCommands=async()=>[]; f.snapshot.sessionId='read-only-fleet'; f.snapshot.activities=[{id:'read-only-delegate',order:2,tool:'subagent',title:'只读任务',status:'done',detail:'离线摘要：已核对状态事件。',subagent:{agent:'等待回复的代理',runId:'timeout-run',async:true,task:'保留未提供对话接口时的任务说明'}}]; f.emitAgent({...structuredClone(f.snapshot),type:'ready'}); f.emitAgent({type:'subagent-fleet',fleet:structuredClone(f.snapshot.subagentFleet)}); window.__fleetBeforeReadOnly=window.__fleetCalls.length; })()`);
  await review.waitFor('!document.querySelector(".pd-fleet-detail-heading")');
  await review.evaluate('document.querySelector(".pd-fleet-sidepanel").focus()');
  await review.key('Escape');
  await review.click('[data-subagent-run=timeout-run] [data-subagent-disclosure]');
  await review.assert('document.querySelector("[data-subagent-run=timeout-run] .pd-subagent-task")?.textContent.includes("未提供对话接口") && document.querySelector("[data-subagent-run=timeout-run] .pd-activity-output")?.textContent.includes("离线摘要") && window.__fleetCalls.length === window.__fleetBeforeReadOnly', 'A fleet without inspect capability keeps task and local output available inline without unsupported requests');
  await openFleet();
  await review.click('.pd-fleet-node-row');
  await review.assert('document.querySelector(".pd-fleet-empty")?.textContent.includes("未提供对话查看") && !document.querySelector(".pd-fleet-detail-actions") && window.__fleetCalls.length === window.__fleetBeforeReadOnly', 'Missing plugin commands degrade to a read-only preview without dispatching unsupported actions');
  await review.evaluate('window.__modelReview.emitAgent({type:"subagent-fleet",fleet:null})');
  await review.waitFor('!document.querySelector(".pd-fleet-detail-heading") && !document.querySelector(".pd-fleet-node-row")');
  await review.evaluate('window.__modelReview.emitAgent({type:"subagent-fleet",fleet:structuredClone(window.__modelReview.snapshot.subagentFleet)})');
  await review.waitFor('Boolean(document.querySelector(".pd-fleet-node-row"))');
  await review.assert('!document.querySelector(".pd-fleet-detail-heading")', 'Clearing a fleet resets its preview even when the parent session stays the same');

  // Finished agents stay reachable from the summary and the Done list.
  await openFleet();
  await review.evaluate(`(() => { const f=window.__modelReview; f.emitAgent({type:'subagent-fleet',fleet:{generatedAt:Date.now(),omittedRuns:0,omittedChildren:0,runs:[{id:'timeout-run',kind:'subagent',label:'等待回复的代理',state:'complete',startedAt:Date.now()-5000,endedAt:Date.now(),children:[{id:'step:0',kind:'step',label:'等待回复的代理',state:'complete'}]}]}}); })()`);
  await review.waitFor('document.querySelector("[data-fleet-group=finished] > h4")?.textContent === "已结束· 1"');
  await review.assert('Boolean(document.querySelector(".pd-fleet-sidepanel[aria-hidden=false]")) && !document.querySelector(".pd-fleet-card")', 'All-completed retains the history panel without restoring a composer box');
  await review.click('.pd-fleet-node-row');
  await review.assert('document.querySelector(".pd-fleet-detail-status[data-fleet-state=complete]")?.textContent.includes("已完成") && !document.querySelector(".pd-fleet-detail-actions")', 'Completed history opens without unsupported actions when inspect is unavailable');
  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.screenshot('subagents-all-completed');

  for (const mode of ['pane', 'pai']) {
    await review.reloadWithFixture(`(${installCompactFleet.toString()})(${JSON.stringify(mode)})`);
    await review.viewport(560, 900);
    await review.reducedMotion(true);
    await review.waitFor('Boolean(document.querySelector(".pd-subagent-panel-trigger"))');
    await review.assert('!document.querySelector(".pd-subagent-item") && !document.querySelector(".pd-fleet-card")', `The ${mode} history entry does not depend on loaded dispatch records or a composer box`);
    await review.click('.pd-subagent-panel-trigger');
    await review.waitFor('Boolean(document.querySelector(".pd-fleet-sidepanel[aria-hidden=false] .pd-fleet-node-row"))');
    await review.assert('document.querySelector(".pd-fleet-node-label")?.textContent === "历史检查"', `The ${mode} header entry opens completed fleet history`);
    await review.screenshot(`subagents-${mode}-history`);
    await review.click('.pd-fleet-panel-header button');
    await review.waitFor('!document.querySelector(".pd-fleet-sidepanel[aria-hidden=false]")');
    await review.assert('document.activeElement?.classList.contains("pd-subagent-panel-trigger")', `Closing the ${mode} history panel restores its header entry focus`);
  }
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; };
  const noop = async () => {};
  await subagentScenarios({
    evaluate: async expression => compile(expression), reloadWithFixture: async expression => compile(expression),
    waitFor: async expression => compile(expression), assert: async expression => compile(expression),
    reducedMotion: noop, viewport: noop, click: noop, clickText: noop, fill: noop, key: noop, screenshot: noop,
  });
  console.log(`Prepared ${count} subagent expressions; no browser launched.`);
}
