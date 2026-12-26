// node tests/fixtures/model-settings/run.mjs --run --scenario=../conversation-process/metrics.mjs
export default async function metrics(review) {
  await review.reducedMotion(true);
  await review.waitFor('window.__modelReview?.ready === true');
  await review.viewport(960, 720);
  await review.evaluate(`(() => {
    const fixture = window.__modelReview;
    const startedAt = new Date(2026, 11, 24, 14, 0, 0).getTime();
    const run = { id: 'build', startedAt, finishedAt: startedAt + 21000, status: 'completed' };
    const snapshot = fixture.snapshot;
    Object.assign(snapshot, {status: 'idle', runs:[run], sessionId:'metrics-review', messages:[
      {id:'prompt',role:'user',runId:run.id,status:'done',order:0,text:'检查构建结果。'},
      {id:'reply',role:'assistant',runId:run.id,status:'done',order:1,text:'构建通过。'}
    ],historyTotal:2,activities:[]});
    fixture.sessionStats = { sessionId: snapshot.sessionId, userMessages:1, assistantMessages:1, toolCalls:1, toolResults:1, totalMessages:3,
      tokens: {input:3000,output:120,cacheRead:500,cacheWrite:60,total:3680},
      timing:{sampledAt: Date.now(), durationMs: 50000, running: false, latestRun: {
        id:run.id, durationMs:21000, running:false, outputTokens:100, toolMs:18000,
        usage:{input:1200,cacheRead:420,cacheWrite:12,cost:0.005},
        generation:{samples:1,firstTokenTotalMs:1000,decodeMs:2000,decodedTokens:100},
      }}, details: {
        total:2,
        context:{usage:{tokens:32000,contextWindow:128000,percent:25},reportedInput:30215,
          estimate:{system:1200,definitions:1600,messages:18000,tools:9200,attachments:3600},compaction:{before:98000,nextInput:26341},
          parts:{
            system:[{kind:'base',tokens:1200,count:1}],
            definitions:[{kind:'tool',name:'read',tokens:920,count:1},{kind:'tool',name:'bash',tokens:680,count:1}],
            messages:[{kind:'assistant',tokens:14200,count:8},{kind:'user',tokens:3800,count:3}],
            tools:[{kind:'tool',name:'bash',tokens:5700,count:3},{kind:'tool',name:'read',tokens:3500,count:1}],
            attachments:[{kind:'session',tokens:2400,count:1},{kind:'image',tokens:1200,count:1}],
          }},
        turns:[{run,ordinal:2,trigger:'user',toolMs:18000,cost:0.005,savedTokens:12345,tokens:{input:1200,output:100,cacheRead:420,cacheWrite:12,total:1732},
          stepCount:4,steps:[{kind:'user'},{kind:'assistant',label:'test-model',durationMs:3000,firstTokenMs:1000,tokens:{input:1200,cacheRead:420,cacheWrite:12,output:100},cost:0.005},{kind:'retry',label:'1'},{kind:'tool',label:'bash',durationMs:18000,savedTokens:12345}]},
          {run:{...run,id:'background',status:'failed'},ordinal:1,trigger:'background',stepCount:1,steps:[{kind:'background'}]}]
      } };
    fixture.sessionStats.details.turns[0].run.generation = fixture.sessionStats.timing.latestRun.generation;
    window.piDesktop.executeSlashCommand = async command => { fixture.compactRequest = command; };
    fixture.emitAgent({...structuredClone(snapshot),type:'ready'});
    fixture.emitAgent({type:'status',status:'idle'});
  })()`);
  await review.waitFor('document.querySelector(".pd-metric-speed")?.textContent.includes("50 t/s")');
  await review.click('.pd-metrics-trigger');
  await review.waitFor('Boolean(document.querySelector(".pd-metrics-panel"))');
  await review.assert('["50 t/s","18 s","4.8 t/s","1,200","420","0.005"].every(t => document.querySelector(".pd-metrics-panel").textContent.includes(t))', 'Panel separates decode, tools, wall speed and per-run usage');
  await review.screenshot('metrics');
  await review.click('.pd-metrics-panel .pd-metrics-explore');
  await review.waitFor('document.querySelectorAll(".pd-stat-summary").length === 2');
  await review.assert('["32,000","33,600","30,215"].every(t => document.querySelector(".pd-stat-context").textContent.includes(t))', 'Pi window estimate, local estimate and reported input are presented separately');
  await review.evaluate('document.querySelector(".pd-stat-legend [data-category=tools] summary").click()');
  await review.waitFor('document.querySelector(".pd-stat-legend details[open] dl")?.textContent.includes("5,700")');
  await review.screenshot('metrics-context');
  await review.evaluate('document.querySelector(".pd-stat-legend [data-category=tools] summary").click()');
  await review.click('.pd-stat-summary');
  await review.waitFor('document.querySelectorAll(".pd-stat-trace li").length === 4');
  await review.screenshot('metrics-trace');
  await review.assert('new Set(Array.from(document.querySelectorAll(".pd-stat-bar i"), i => getComputedStyle(i).backgroundColor).filter(color => color !== "rgba(0, 0, 0, 0)")).size === 5', 'Context size legend colors are all present');
  await review.assert('document.querySelectorAll(".pd-stat-saved").length === 2 && document.querySelector(".pd-stat-trace .pd-stat-saved").textContent.includes("12,345")', 'Savings are shown only on the relevant turn and tool');
  await review.assert('["自动重试","32,000","26,341","后台通知","50 t/s"].every(t => document.querySelector(".pd-stats-page").textContent.includes(t))', 'The trace and estimates expose observed data');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-stats-page")');
  await review.evaluate(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['private '.repeat(500)], 'draft.txt', {type:'text/plain'}));
    const input = document.querySelector('.pd-composer-file-input');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles:true }));
  })()`);
  await review.waitFor('!!document.querySelector(".pd-composer-attachment")');
  await review.click('.pd-context-trigger');
  await review.click('.pd-context-panel .pd-context-analyze');
  await review.waitFor('!!document.querySelector(".pd-stat-draft button") && !!document.querySelector(".pd-stat-context")');
  await review.assert('document.querySelector(".pd-stat-draft").textContent.includes("1,000") && document.querySelector(".pd-stat-draft bdi").title === "draft.txt" && !document.querySelector(".pd-stats-page").textContent.includes("private")', 'Only draft names and estimated sizes appear');
  await review.screenshot('metrics-draft');
  await review.click('.pd-stat-draft button');
  await review.waitFor('!document.querySelector(".pd-stat-draft, .pd-composer-attachment")');
  await review.click('.pd-stat-context .pd-context-compact');
  await review.waitFor('!document.querySelector(".pd-stats-page") && window.__modelReview.compactRequest?.name === "compact"');
  await review.assert('window.__modelReview.compactRequest.sessionId === "metrics-review"', 'Compaction targets the displayed conversation');
  await review.viewport(450, 630);
  await review.click('.pd-metrics-trigger');
  await review.waitFor('Boolean(document.querySelector(".pd-metrics-panel"))');
  await review.assert('(() => {const r = document.querySelector(".pd-metrics-panel").getBoundingClientRect(); return r.top>=0 && r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight})()', 'Panel fits a narrow window');
  await review.screenshot('metrics-narrow');
  await review.click('.pd-metrics-panel .pd-metrics-explore');
  await review.waitFor('document.querySelectorAll(".pd-stat-summary").length === 2');
  await review.click('.pd-stat-summary');
  await review.waitFor('document.querySelectorAll(".pd-stat-trace li").length === 4');
  await review.assert('(() => {const r = document.querySelector(".pd-stat-scroll"); return r.scrollWidth <= r.clientWidth && r.getBoundingClientRect().bottom <= innerHeight})()', 'Narrow traces scroll vertically');
  await review.screenshot('metrics-trace-narrow');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-stats-page")');
  await review.evaluate(`(() => {
    const fixture = window.__modelReview;
    Object.assign(fixture.sessionStats, {partialTokens:true, partialCost:true, cost:0.006});
    Object.assign(fixture.sessionStats.details.turns[0], {partialTokens:true, partialCost:true});
    fixture.sessionStats.details.turns[0].steps[1].partialTokens = true;
    fixture.emitAgent({...structuredClone(fixture.snapshot), type:'ready'});
    fixture.emitAgent({type:'status',status:'idle'});
  })()`);
  await review.waitFor('document.querySelector(".pd-metric-input")?.textContent.includes("≥3,000")');
  await review.click('.pd-metrics-trigger');
  await review.waitFor('document.querySelector(".pd-metrics-panel")?.textContent.includes("已知小计")');
  await review.assert('document.querySelector(".pd-metrics-panel").textContent.includes("≥3,000")', 'Missing measurements never turn the current run into the session total');
  await review.screenshot('metrics-partial');
  await review.click('.pd-metrics-panel .pd-metrics-explore');
  await review.waitFor('document.querySelector(".pd-stat-summary")?.textContent.includes("≥1,632")');
  await review.assert('!document.querySelector(".pd-stat-summary").textContent.includes("%")', 'Incomplete inputs have no measured cache hit rate');
  await review.click('.pd-stat-summary');
  await review.waitFor('document.querySelector(".pd-stat-trace li:nth-child(2)")?.textContent.includes("≥1,632")');
  await review.screenshot('metrics-partial-trace');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-stats-page")');
  await review.evaluate(`(() => {
    const fixture = window.__modelReview;
    fixture.sessionStats.timing.latestRun.usageComplete = true;
    Object.assign(fixture.sessionStats.details.turns[0], { partialTokens:false, partialCost:false });
    fixture.sessionStats.details.turns[0].steps[1].partialTokens = false;
    fixture.emitAgent({...structuredClone(fixture.snapshot), type:'ready'});
    fixture.emitAgent({type:'status',status:'idle'});
  })()`);
  await review.settle();
  await review.click('.pd-metrics-trigger');
  await review.waitFor('document.querySelector(".pd-metrics-panel")?.textContent.includes("本轮模型用量")');
  await review.assert('(() => { const body = document.querySelector(".pd-metrics-panel").textContent; return body.includes("1,200") && body.includes("0.005") && !body.includes("≥") && document.querySelector(".pd-metric-input").textContent.includes("≥3,000"); })()', 'Incomplete history does not hide exact usage for a complete latest run');
  await review.screenshot('metrics-complete-current');
  await review.evaluate(`(() => {
    const turn = window.__modelReview.sessionStats.details.turns[0];
    turn.stepCount = 61;
    turn.steps = Array.from({length:60}, (_, i) => ({kind:'tool', label:'step-' + (i + 1)}));
    const original = window.piDesktop.getSessionStats;
    let fail = true;
    window.piDesktop.getSessionStats = async request => {
      if (request?.stepOffset === 60 && fail) { fail = false; throw Error('page unavailable'); }
      const result = await original(request);
      if (request?.stepOffset === 60) result.details.turns[0].steps = [{kind:'tool', label:'step-61'}];
      return result;
    };
  })()`);
  await review.click('.pd-metrics-panel .pd-metrics-explore');
  await review.waitFor('document.querySelectorAll(".pd-stat-summary").length === 2');
  await review.click('.pd-stat-summary');
  await review.waitFor('document.querySelectorAll(".pd-stat-trace li").length === 60');
  const nextSteps = 'document.querySelector(".pd-stat-trace nav button:last-child").click()';
  await review.evaluate(nextSteps);
  await review.waitFor('!!document.querySelector(".pd-stats-page [role=alert]")');
  await review.assert('document.querySelector(".pd-stat-trace li:first-child span").textContent === "1"', 'A failed page request preserves the numbering of visible steps');
  await review.evaluate(nextSteps);
  await review.waitFor('document.querySelector(".pd-stat-trace li:first-child span")?.textContent === "61"');
  await review.assert('!document.querySelector(".pd-stats-page [role=alert]") && document.querySelector(".pd-stat-trace li").textContent.includes("step-61")', 'Retry loads the requested page and clears the error');
  await review.evaluate('document.querySelector(".pd-stat-trace nav").scrollIntoView({block:"end"})');
  await review.screenshot('metrics-page-retry');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-stats-page")');

  // The title menu owns a second entry point. A moved copy keeps the same
  // session ID, and branch navigation keeps both ID and file path.
  await review.viewport(1100, 860);
  await review.click('.pd-conversation-header-menu');
  await review.waitFor('!!document.querySelector(".pd-sidebar-popover[role=menu]")');
  await review.clickText('.pd-sidebar-popover[role="menu"] .pd-menu-item', '统计信息');
  const count = 'document.querySelector(".pd-session-info-row strong")?.textContent';
  await review.waitFor(count + ' === "1"');
  await review.click('.pd-session-info .pd-metrics-explore');
  await review.waitFor('document.querySelectorAll(".pd-stat-summary").length === 2');
  await review.evaluate(`(() => {
    const f = window.__modelReview;
    f.snapshot.sessionPath += '.copy';
    f.sessionStats.userMessages = 2;
    f.emitAgent({...structuredClone(f.snapshot), type:'ready'});
  })()`);
  await review.waitFor(count + ' === "2" && !document.querySelector(".pd-stats-page")');
  await review.click('.pd-session-info .pd-metrics-explore');
  await review.waitFor('document.querySelectorAll(".pd-stat-summary").length === 2');
  await review.evaluate(`(() => {
    const f = window.__modelReview;
    f.emitAgent({...structuredClone(f.snapshot), type:'ready', resync:true});
  })()`);
  await review.settle();
  await review.assert('document.querySelectorAll(".pd-stat-summary").length === 2', 'A settled turn on the same branch keeps the trace dialog open');
  await review.evaluate(`(() => {
    const f = window.__modelReview, original = window.piDesktop.getSessionStats;
    window.piDesktop.getSessionStats = async request => {
      const result = await original(request);
      if (request?.trace) await new Promise(resolve => { f.releaseOldTrace = resolve; });
      return result;
    };
  })()`);
  await review.click('.pd-stat-summary');
  await review.waitFor('!!window.__modelReview.releaseOldTrace');
  await review.evaluate(`(() => {
    const f = window.__modelReview;
    f.snapshot.messages[1].id = 'sibling-reply';
    f.emitAgent({...structuredClone(f.snapshot), type:'ready'});
  })()`);
  await review.waitFor('!document.querySelector(".pd-stats-page") && !!document.querySelector(".pd-session-info-body")');
  await review.evaluate('window.__modelReview.releaseOldTrace()');
  await review.settle();
  await review.assert(count + ' === "2" && !document.querySelector(".pd-stats-page")', 'A late trace from the previous branch does not reopen the page');
  await review.screenshot('metrics-refreshed-header');
  // A failed initialization emits reset and error without a new session ID.
  // The title menu stays mounted so the panel must stop showing its spinner.
  await review.evaluate(`(() => {
    const f = window.__modelReview;
    f.emitAgent({type:'reset', cwd:f.snapshot.cwd});
    f.emitAgent({type:'status', status:'error', message:'Initialization failed'});
  })()`);
  await review.waitFor('!!document.querySelector(".pd-session-info [role=alert]")');
  await review.assert('!document.querySelector(".pd-session-info [role=status], .pd-session-info-body")', 'A failed session does not leave a loading message or the previous totals');
  await review.screenshot('metrics-header-unavailable');
  await review.evaluate(`(() => {
    const f = window.__modelReview;
    f.emitAgent({...structuredClone(f.snapshot), type:'ready'});
    f.emitAgent({type:'status', status:'idle'});
  })()`);
  await review.waitFor(count + ' === "2" && !document.querySelector(".pd-session-info [role=alert]")');

  // Keep the second provider's request pending while checking both label and tooltip.
  await review.reloadWithFixture(`(() => {
    const f = window.__modelReview;
    for (const provider of f.providers) provider.usageQuery = {enabled:true, intervalMinutes:10};
    window.piDesktop.queryProviderUsage = async provider => {
      if (provider === 'review-gateway') await new Promise(resolve => { f.finishBalance = resolve; });
      return {ok:true, queriedAt:Date.now(), data:[{remaining:provider === 'openai' ? 42 : 17, unit:'USD'}]};
    };
  })()`);
  const balance = 'document.querySelector(".pd-metric-balance")';
  await review.waitFor(balance + '?.textContent === "$42.00"');
  await review.evaluate('window.piDesktop.setModel("review-gateway", "review-fast")');
  await review.waitFor('!!window.__modelReview.finishBalance');
  await review.assert('![' + balance + '.textContent, ' + balance + '.title].some(text => text.includes("$42.00"))', 'A pending query never exposes the previous provider balance');
  await review.evaluate('window.__modelReview.finishBalance()');
  await review.waitFor(balance + '?.textContent === "$17.00"');
  await review.screenshot('metrics-provider-change');
}
