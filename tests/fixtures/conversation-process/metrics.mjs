// node tests/fixtures/model-settings/run.mjs --run --scenario=../conversation-process/metrics.mjs
export default async function metrics(review) {
  await review.reducedMotion(true);
  await review.waitFor('window.__modelReview?.ready === true');
  await review.viewport(960, 720);
  await review.evaluate(`(() => {
    const fixture = window.__modelReview;
    const run = { id: 'build', startedAt: 500, finishedAt: 21500, status: 'completed' };
    const snapshot = fixture.snapshot;
    Object.assign(snapshot, {status: 'idle', runs:[run], sessionId:'metrics-review', messages:[
      {id:'prompt',role:'user',runId:run.id,status:'done',order:0,text:'检查构建结果。'},
      {id:'reply',role:'assistant',runId:run.id,status:'done',order:1,text:'构建通过。'}
    ],historyTotal:2,activities:[]});
    fixture.sessionStats = { sessionId: snapshot.sessionId, tokens: {input:3000,output:120,cacheRead:500,cacheWrite:60,total:3680},
      timing:{sampledAt: Date.now(), durationMs: 50000, running: false, latestRun: {
        id:run.id, durationMs:21000, running:false, outputTokens:100, toolMs:18000,
        usage:{input:1200,cacheRead:420,cacheWrite:12,cost:0.005},
        generation:{samples:1,firstTokenTotalMs:1000,decodeMs:2000,decodedTokens:100},
      }} };
    fixture.emitAgent({...structuredClone(snapshot),type:'ready'});
    fixture.emitAgent({type:'status',status:'idle'});
  })()`);
  await review.waitFor('document.querySelector(".pd-metric-speed")?.textContent.includes("50 t/s")');
  await review.click('.pd-metrics-trigger');
  await review.waitFor('Boolean(document.querySelector(".pd-metrics-panel"))');
  await review.assert('["50 t/s","18 s","4.8 t/s","1,200","420","0.005"].every(t => document.querySelector(".pd-metrics-panel").textContent.includes(t))', 'Panel separates decode, tools, wall speed and per-run usage');
  await review.screenshot('metrics');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-metrics-panel")');
  await review.viewport(450, 630);
  await review.click('.pd-metrics-trigger');
  await review.waitFor('Boolean(document.querySelector(".pd-metrics-panel"))');
  await review.assert('(() => {const r = document.querySelector(".pd-metrics-panel").getBoundingClientRect(); return r.top>=0 && r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight})()', 'Panel fits a narrow window');
  await review.screenshot('metrics-narrow');
}
