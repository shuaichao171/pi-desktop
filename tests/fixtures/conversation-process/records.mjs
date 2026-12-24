// node tests/fixtures/model-settings/run.mjs --run --scenario=../conversation-process/records.mjs
export default async function records(review) {
  await review.reducedMotion(true);
  await review.waitFor('window.__modelReview?.ready === true');
  await review.viewport(1152, 840);
  await review.evaluate(`(() => {
    const fixture = window.__modelReview;
    const bridge = window.piDesktop;
    const test = window.__records = {exports:[], reviewed:[], recovered:[]};
    const snapshot = fixture.snapshot, cwd = snapshot.cwd, sessionPath = snapshot.sessionPath;
    const message = { id:'q', role:'user', order:0, text:'检查构建日志并整理测试报告。', status:'done' };
    const result = { id:'a', role:'assistant', order:2, text:'已完成检查。', status:'done' };
    const tool = { id:'tool-1', order:1, title:'bash', tool:'bash', command:'pnpm build', status:'done', detail:'Done.' };
    const output = '按照计划运行测试。\\npackages/ui/src/index.ts (23, 3)   TS2322  类型不匹配\\n' + '检查编译文件…\\n'.repeat(8);
    const stamp = '2026-12-24T09:31:00.000Z';
    const row = {entryId:'first',tool:'bash',timestamp:stamp,snippet:output,match:output.indexOf('TS2322'),failed:true,partial:false,revision:'a'.repeat(64)};
    bridge.getSessionRecords = async ({kind,query,before}) => {
      if (kind === 'deliveries') return { partialCount:0, rows:[
        { ...row, turn:5, files:[{path:'out/report.md',description:'测试报告'},{path:'out/timing.csv',missing:true}] },
        { ...row, entryId:'archive',turn:3, files:[{path:'out/traces.txt',moved:true}] }
      ] };
      if (before) {
        await new Promise(resolve => { test.finishPage = resolve; });
        return { rows:[{...row,entryId:'older',tool:'powershell',partial:true}],partialCount:1 };
      }
      if (test.replaced) return {rows:[{...row,revision:'b'.repeat(64),snippet:'updated TS2322'}],partialCount:0};
      return {rows:[row, {...row,entryId:'second',tool:'read',snippet:'src/index.ts · TS2322',failed:false}],before:'second',partialCount:0};
    };
    bridge.getSessionOutput = async ({ entryId, before, expectedRevision }) => {
      const source = {entryId, tool:'bash', partial:false, revision:(test.replaced ? 'b' : 'a').repeat(64)};
      if (source.revision !== expectedRevision) throw new Error('日志副本已变化，请返回列表重新打开');
      if (before !== undefined) {
        test.previous = {before, expectedRevision};
        return {...source, offset:0, text:'earlier', next:7};
      }
      return {...source, offset:7, text:output, match:7 + output.indexOf('TS2322')};
    };
    bridge.exportSessionOutput = async req => { test.exports.push(req); return true; };
    bridge.getInputQueue = async () => ({version:1, paused:true, items:[{ id:'pending-1', text:'继续检查未完成的任务', state:'recovered',behavior:'followUp',version:1 }]});
    bridge.mutateInputQueue = async () => ({version:2, paused:false, items:[]});
    bridge.listSessionMoveIssues = async () => [{id:'test', sessionId:snapshot.sessionId,source:{cwd,path:sessionPath},target:{cwd:'D:/demo',path:'D:/archive.jsonl'},sideChatCount:2,updatedAt:Date.parse(stamp),reason:'转移期间原会话已更新，已保留两份记录。',sourceExists:true,targetExists:true,phase:'conflict'}];
    bridge.resolveSessionMoveIssue = async id => test.reviewed.push(id);
    bridge.scanDamagedSessions = async () => [{path:'test.jsonl',reason:'末行损坏，可将此前的完整记录恢复为新会话',recoverable:true}];
    bridge.recoverDamagedSession = async (cwd,path) => { test.recovered.push(path); return 'new.jsonl'; };
    localStorage.setItem('pi.desktop.pendingInterrupted.v1', JSON.stringify([{cwd, path:sessionPath}]));
    const interrupted = { id:'interrupted-review', startedAt:123, finishedAt:null, status:'interrupted' };
    Object.assign(snapshot,{ messages:[message,result],activities:[tool],runs:[interrupted],status:'idle',historyTotal:3 });
    fixture.emitAgent({ ...structuredClone(snapshot),type:'ready' });
    fixture.emitAgent({ type:'status',status:'idle' });
  })()`);
  await review.waitFor('document.querySelector(".pd-transcript")?.textContent.includes("已完成检查")');
  await review.settle();
  await review.key('f', { ctrl:true });
  await review.click('.pd-transcript-find-scopes button:nth-child(2)');
  await review.fill('.pd-transcript-find-input','TS2322');
  await review.click('.pd-transcript-find-scope button');
  await review.waitFor('document.querySelectorAll(".pd-record-row").length === 2');
  await review.click('.pd-record-more');
  await review.waitFor('typeof window.__records.finishPage === "function"');
  await review.click('.pd-record-row');
  await review.waitFor('!!document.querySelector(".pd-record-reader mark")');
  await review.click('.pd-record-reader > .pd-record-controls:first-child button:first-child');
  await review.waitFor('!!document.querySelector(".pd-record-more")');
  await review.evaluate('window.__records.finishPage()');
  await review.settle();
  await review.assert('!document.querySelector(".pd-record-controls .is-primary").disabled', 'A page completing while the reader was open must not leave search disabled');
  await review.waitFor('document.querySelectorAll(".pd-record-row").length === 3');
  await review.assert('document.querySelector(".pd-records input").value === "TS2322"', 'Full search retains the quick-find query');
  await review.screenshot('session-logs');
  await review.click('.pd-record-row');
  await review.waitFor('document.querySelector(".pd-record-reader mark")?.textContent === "TS2322"');
  await review.click('.pd-record-reader > .pd-record-controls:first-child button:last-child');
  await review.waitFor('window.__records.exports[0]?.entryId === "first"');
  await review.assert('window.__records.exports[0]?.expectedRevision === "a".repeat(64)', 'Export stays on the displayed archive revision');
  await review.screenshot('session-log-reader');
  await review.click('.pd-record-reader > .pd-record-controls:last-child button:first-of-type');
  await review.waitFor('document.querySelector(".pd-record-reader pre")?.textContent === "earlier"');
  await review.assert('window.__records.previous.before === 7 && window.__records.previous.expectedRevision === "a".repeat(64)', 'Previous page uses the exact left edge of this result and the same archive revision');
  await review.click('.pd-record-reader > .pd-record-controls:last-child button:last-child');
  await review.waitFor('document.querySelector(".pd-record-reader pre")?.textContent.includes("TS2322")');
  await review.click('.pd-record-reader > .pd-record-controls:first-child button:first-child');
  await review.evaluate('window.__records.replaced = true');
  await review.click('.pd-record-row');
  await review.waitFor('document.querySelector(".pd-record-reader [role=status]")?.textContent.includes("日志副本已变化")');
  await review.assert('document.querySelector(".pd-record-reader > .pd-record-controls:first-child button:last-child").disabled', 'A stale result cannot be exported');
  await review.click('.pd-record-reader > .pd-record-controls:first-child button:first-child');
  await review.waitFor('document.querySelector(".pd-record-row code")?.textContent === "updated TS2322"');
  await review.click('.pd-record-row');
  await review.waitFor('!!document.querySelector(".pd-record-reader mark")');
  await review.click('.pd-records nav button:nth-child(2)');
  await review.waitFor('document.querySelectorAll(".pd-record-delivery .pd-presented-preview:disabled").length === 2');
  await review.viewport(405,720);
  await review.assert('document.querySelector(".pd-records").scrollWidth <= document.querySelector(".pd-records").clientWidth', 'Narrow deliveries stay within the dialog');
  await review.screenshot('session-files-narrow');
  await review.click('.pd-records nav button:nth-child(3)');
  await review.clickText('.pd-recovery article button', '移除提醒');
  await review.settle();
  await review.assert('!document.querySelector(".pd-recovery").textContent.includes("发送继续请求")', 'Dismissing an interrupted run hides the matching automatic suggestion too');
  await review.click('.pd-records nav button:nth-child(2)');
  await review.click('.pd-records nav button:nth-child(3)');
  await review.assert('!document.querySelector(".pd-recovery").textContent.includes("发送继续请求")', 'A dismissed interruption does not come back on the next view');
  await review.waitFor('document.querySelectorAll(".pd-recovery article").length >= 2');
  await review.click('.pd-recovery section > button');
  await review.waitFor('!!document.querySelector(".pd-recovery section article")');
  await review.screenshot('session-recovery-narrow');
  await review.click('.pd-recovery section article button');
  await review.waitFor('window.__records.recovered[0] === "test.jsonl"');
  await review.viewport(1152,840);
  await review.screenshot('session-recovery');
  await review.evaluate('Array.from(document.querySelectorAll(".pd-recovery button")).find(b=>b.textContent==="已核对").click()');
  await review.assert('window.__records.reviewed.length === 0','A single click cannot forget a move');
  await review.evaluate('Array.from(document.querySelectorAll(".pd-recovery button")).find(b=>b.textContent.includes("仅移除记录")).click()');
  await review.waitFor('window.__records.reviewed.length === 1');
  await review.key('Escape');
  await review.waitFor('!document.querySelector("dialog.pd-records")');
  await review.key('Escape');
  await review.click('.pd-chat-header-more');
  await review.evaluate('Array.from(document.querySelectorAll("[role=menuitem]")).find(b=>b.textContent.includes("会话记录与恢复")).click()');
  await review.waitFor('!!document.querySelector("dialog.pd-records")');
  await review.key('Escape');
}
