// Prepare: node tests/fixtures/ui-improvements/native-subagents.mjs --check
// Run after build: node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-improvements/native-subagents.mjs
// Native Codex bridge fixtures only; no model, plugin or user session is involved.
function installNativeSubagents() {
  const f = window.__modelReview, bridge = window.piDesktop, now = Date.now();
  const native = window.__nativeFleet = { calls: [], delayed: new Set(), pending: [], last: null, stopPending: null };
  const agent = {
    id: 'codex', kind: 'acp', displayName: 'Codex', accentColor: '#10A37F',
    capabilities: { streamsThinking: true, interrupt: true, steer: true, thinkingLevels: false, slashCommands: true, extensions: false, images: true, session: { branch: false, fork: false, editUserMessage: false, rewind: false } },
    models: [{ id: 'review-model', name: 'Review model' }], currentModelId: 'review-model', options: [],
  };
  Object.assign(f.agents.find(item => item.id === 'codex'), { readiness: 'ready', version: 'review', message: undefined });
  Object.assign(f.snapshot, {
    agent, model: 'review-model', modelName: 'Review model', modelProvider: 'acp:codex', thinkingLevel: 'off', availableThinkingLevels: ['off'],
    messages: [
      { id: 'native-prompt', order: 0, role: 'user', text: '让子代理检查接口、状态和界面，并能查看各自的对话。', status: 'done' },
      { id: 'native-reply', order: 1, role: 'assistant', text: '子代理正在分别检查数据接入与界面交互。', status: 'done' },
    ],
    activities: [
      { id: 'native-delegate', order: 2, tool: 'subagent', title: 'capture', status: 'done', startedAt: now - 40000, endedAt: now - 39000, subagent: { agent: 'capture', task: '记录子代理事件', runId: 'native-a', async: true } },
      { id: 'native-unmatched', order: 3, tool: 'subagent', title: 'untracked', status: 'running', startedAt: now - 30000, subagent: { agent: 'untracked', task: '未匹配的历史任务', runId: 'missing-id', async: true } },
    ],
    historyTotal: 2, status: 'busy',
    subagentFleet: { source: 'codex', generatedAt: now, omittedRuns: 0, omittedChildren: 0, runs: [
      { id: 'native-a', kind: 'subagent', label: 'capture', task: '记录子代理事件并核对父子关系', model: 'review-model-a', state: 'running', canCancel: true, startedAt: now - 40000, activity: { turnCount: 2, toolCount: 3, currentTool: 'read' }, children: [
        { id: 'native-child', kind: 'subagent', label: 'nested-checker', task: '检查嵌套子线程的独立取消', model: 'review-model-child', state: 'running', canCancel: true, startedAt: now - 10000 },
      ] },
      { id: 'native-b', kind: 'subagent', label: 'reviewer', task: '复核界面和历史记录', model: 'review-model-b', state: 'complete', canCancel: false, startedAt: now - 60000, endedAt: now - 5000 },
      { id: 'native-passive', kind: 'subagent', label: 'observer', task: '只读观察任务', state: 'running', canCancel: false, startedAt: now - 20000 },
    ] },
  });
  // These controls are supplied by the native adapter, with no Pi extension commands.
  bridge.listSlashCommands = async () => ['subagents-inspect-rpc', 'subagents-stop'].map(name => ({ name, description: name, source: 'agent' }));
  native.reply = (entry, extra = {}) => {
    const id = entry.childId ?? entry.asyncId;
    f.emitAgent({ type: 'subagent-inspect', reply: {
      requestId: entry.requestId, asyncId: entry.asyncId, childId: entry.childId, label: id,
      task: `任务 ${id}`, messages: [{ role: 'user', text: `请处理 ${id}。` }, { role: 'assistant', text: `**${id}** 的对话记录。` }],
      finalOutput: id === 'native-b' ? '历史审查完成。' : undefined, ...extra,
    } });
  };
  native.flush = id => {
    const index = native.pending.findIndex(entry => (entry.childId ?? entry.asyncId) === id);
    if (index < 0) throw new Error(`Missing deferred inspect: ${id}`);
    const [entry] = native.pending.splice(index, 1);
    native.reply(entry); entry.resolve();
  };
  native.publishFleet = () => f.emitAgent({ type: 'subagent-fleet', fleet: structuredClone(f.snapshot.subagentFleet), sessionPath: f.snapshot.sessionPath });
  bridge.executeSlashCommand = request => {
    native.calls.push(structuredClone(request));
    if (request.name === 'subagents-stop') return new Promise(resolve => { native.stopPending = resolve; });
    if (request.name !== 'subagents-inspect-rpc') throw new Error('Unexpected native command');
    const [requestId, asyncId, rawChildId] = request.args.split(' ');
    const entry = { requestId, asyncId, childId: rawChildId === '--lines' ? undefined : rawChildId };
    native.last = entry;
    if (native.delayed.has(entry.childId ?? entry.asyncId)) return new Promise(resolve => native.pending.push({ ...entry, resolve }));
    native.reply(entry);
    return Promise.resolve();
  };
}

export default async function nativeSubagentScenarios(review) {
  await review.reloadWithFixture(`(${installNativeSubagents.toString()})()`);
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  await review.waitFor('Boolean(document.querySelector("[data-subagent-disclosure]"))');
  await review.assert('!document.querySelector(".pd-fleet-card") && document.querySelector("[data-subagent-run=native-a]")?.dataset.subagentState === "running"', 'Native dispatch completion never creates a composer box or marks its live child complete');
  await review.click('[data-subagent-run=missing-id] [data-subagent-disclosure]');
  await review.assert('!document.querySelector(".pd-fleet-sidepanel[aria-hidden=false]") && document.querySelector("[data-subagent-run=missing-id] [data-subagent-disclosure]")?.getAttribute("aria-expanded") === "true" && !document.querySelector("[data-subagent-run=missing-id] .pd-subagent-agent-link")', 'An unknown run ID exposes its local details without linking to an unrelated agent');
  await review.click('[data-subagent-run=native-a] [data-subagent-disclosure]');
  await review.assert('!document.querySelector(".pd-fleet-sidepanel[aria-hidden=false]") && document.querySelector("[data-subagent-run=native-a] [data-subagent-disclosure]").getAttribute("aria-expanded") === "true"', 'The compact native line expands its activity before opening a side pane');
  await review.click('[data-subagent-run=native-a] .pd-subagent-agent-link');
  await review.waitFor('document.querySelector(".pd-fleet-detail-heading h4")?.textContent === "capture"');
  await review.assert('window.__nativeFleet.calls.at(-1).args.includes(" native-a --lines 60") && document.querySelector(".pd-fleet-detail-meta").textContent.includes("review-model-a")', 'The native delegation row opens its exact child thread and uses model metadata from the fleet');
  await review.assert('!document.querySelector(".pd-subagent-item button button") && document.querySelector(".pd-subagent-agent-link")?.tagName === "BUTTON"', 'The side-panel entry and inline disclosure are separate keyboard-accessible buttons');
  await review.assert('[...document.querySelectorAll(".pd-fleet-detail-actions button")].map(x=>x.textContent.trim()).join("|") === "停止"', 'Native agents offer supported cancellation without inventing Pi steering commands');
  await review.screenshot('native-subagents-detail');
  await review.evaluate('document.querySelector(".pd-fleet-sidepanel").focus()');
  await review.key('Escape');
  await review.assert('document.activeElement?.classList.contains("pd-subagent-agent-link")', 'Closing a native preview returns focus to its inline agent entry');
  await review.assert('!document.querySelector(".pd-fleet-sidepanel[aria-hidden=false]") && document.querySelector("[data-subagent-run=native-a] [data-subagent-disclosure]").getAttribute("aria-expanded") === "true"', 'Closing the side pane preserves expanded inline progress');

  // Keep A's transport promise pending, navigate to B, then deliver A's old result.
  await review.evaluate('window.__nativeFleet.delayed.add("native-a")');
  await review.evaluate('document.querySelector("[data-subagent-run=native-a] .pd-subagent-agent-link").focus()');
  await review.key('Enter');
  await review.waitFor('document.querySelector(".pd-fleet-detail-scroll")?.getAttribute("aria-busy") === "true"');
  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.clickText('.pd-fleet-node-label', 'reviewer');
  await review.waitFor('Boolean(document.querySelector(".pd-fleet-final-output"))');
  await review.evaluate('window.__nativeFleet.flush("native-a"); window.__nativeFleet.delayed.delete("native-a")');
  await review.assert('document.querySelector(".pd-fleet-detail-heading h4").textContent === "reviewer" && document.querySelector(".pd-fleet-final-output").textContent.includes("历史审查完成") && !document.querySelector(".pd-fleet-inspect-error")', 'A pending inspect transport never blocks navigation or overwrites the next agent when it settles');

  await review.evaluate(`window.__nativeFleet.reply(window.__nativeFleet.last, {messages:Array.from({length:25},(_,i)=>({role:i===1?'thinking':i===2?'tool':'assistant',text:'记录 '+i})),truncated:true})`);
  await review.waitFor('document.querySelectorAll(".pd-fleet-inspect-block ol > li").length === 25');
  await review.assert('document.querySelector(".pd-fleet-inspect-block ol > li")?.textContent.includes("记录 0") && document.querySelector("[data-message-role=thinking] > span").textContent !== "工具" && document.querySelector(".pd-fleet-detail-scroll").textContent.includes("截断")', 'All bounded server messages are shown, with a distinct thinking role and an explicit truncation notice');

  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.assert('document.querySelector(".pd-fleet-node-row[data-subagent-id=native-a]")?.title.includes("记录子代理事件并核对父子关系")', 'Native task metadata remains available in the agent row tooltip');
  await review.clickText('.pd-fleet-node-label', 'observer');
  await review.assert('!document.querySelector(".pd-fleet-detail-actions")', 'An observed native agent without cancellation capability has no stop action');
  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.clickText('.pd-fleet-node-label', 'nested-checker');
  await review.waitFor('window.__nativeFleet.calls.at(-1).args.includes(" native-a native-child --lines 60")');
  await review.clickText('.pd-fleet-detail-actions button', '停止');
  await review.assert('window.__nativeFleet.calls.at(-1).name === "subagents-stop" && window.__nativeFleet.calls.at(-1).args === "native-child" && window.__nativeFleet.calls.every(x=>x.control===true)', 'A nested native cancellation targets only the capable child and stays outside conversation turns');
  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.clickText('.pd-fleet-node-label', 'reviewer');
  await review.evaluate('window.__nativeFleet.stopPending(); window.__nativeFleet.stopPending=null');
  await review.assert('document.querySelector(".pd-fleet-detail-heading h4").textContent === "reviewer" && Boolean(document.querySelector(".pd-fleet-final-output"))', 'Finishing an earlier cancellation leaves the newly selected preview intact');

  await review.evaluate(`(() => { const f=window.__modelReview; const finish=nodes=>nodes.forEach(n=>{n.state='complete';n.canCancel=false;n.endedAt=Date.now();if(n.activity)delete n.activity.currentTool;if(n.children)finish(n.children)}); finish(f.snapshot.subagentFleet.runs); window.__nativeFleet.publishFleet(); for(const activity of f.snapshot.activities){activity.status=activity.id==='native-delegate'?'done':'interrupted';activity.endedAt=Date.now();f.emitAgent({type:'tool',activity:structuredClone(activity)})} f.snapshot.status='idle';f.emitAgent({type:'status',status:'idle'}); })()`);
  await review.assert('document.querySelector("[data-subagent-run=native-a]")?.dataset.subagentState === "complete" && document.querySelector(".pd-fleet-detail-heading h4").textContent === "reviewer" && !document.querySelector(".pd-fleet-card")', 'Native completion updates the inline row and preserves the current preview without a composer box');
  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.waitFor('document.querySelector("[data-fleet-group=finished] > h4")?.textContent === "已结束· 4"');
  await review.screenshot('native-subagents-completed-list');
  await review.clickText('.pd-fleet-node-label', 'capture');
  await review.waitFor('Boolean(document.querySelector(".pd-fleet-inspect-task"))');
  await review.assert('!document.querySelector(".pd-fleet-detail-actions") && window.__nativeFleet.calls.at(-1).args.includes(" native-a --lines 60")', 'Completed native agents remain inspectable without live actions');
  await review.viewport(560, 900);
  await review.assert('(() => { const p=document.querySelector(".pd-fleet-sidepanel").getBoundingClientRect(); return p.left>=0 && p.right<=innerWidth+1 && document.documentElement.scrollWidth<=innerWidth; })()', 'The native transcript stays within the narrow viewport');
  await review.screenshot('native-subagents-narrow');

  // A pending reply from the old session cannot resurrect its side panel.
  await review.evaluate('window.__nativeFleet.delayed.add("native-a")');
  await review.click('.pd-fleet-detail-nav button[aria-label="刷新对话"]');
  await review.waitFor('window.__nativeFleet.pending.length === 1');
  await review.evaluate(`(() => { const f=window.__modelReview; f.snapshot.sessionId='native-next-session'; f.snapshot.sessionPath+='-next'; f.snapshot.subagentFleet=null; f.snapshot.activities=[]; f.emitAgent({...structuredClone(f.snapshot),type:'ready'}); })()`);
  await review.waitFor('!document.querySelector(".pd-fleet-detail-heading") && !document.querySelector(".pd-subagent-item")');
  await review.evaluate('window.__nativeFleet.flush("native-a")');
  await review.assert('!document.querySelector(".pd-fleet-detail-heading") && !document.querySelector(".pd-subagent-item")', 'A late native reply cannot restore another conversation’s preview');
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; };
  const noop = async () => {};
  await nativeSubagentScenarios({
    evaluate: async expression => compile(expression), reloadWithFixture: async expression => compile(expression),
    waitFor: async expression => compile(expression), assert: async expression => compile(expression),
    reducedMotion: noop, viewport: noop, click: noop, clickText: noop, key: noop, screenshot: noop,
  });
  console.log(`Prepared ${count} native subagent expressions; no browser launched.`);
}
