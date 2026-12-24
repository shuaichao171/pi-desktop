import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import { CONVERSATION_RUN_ENTRY } from '../packages/agent/src/conversationRuns.ts';
import { SessionMetricsCache } from '../packages/agent/src/metricsCache.ts';
import { statsDetails, statsPage } from '../packages/agent/src/metricsDetails.ts';
import { sessionTiming } from '../packages/agent/src/sessionMetrics.ts';
import { conversationMetricsAt } from '../packages/ui/src/conversationMetrics.ts';

const usage = { input:11, output:5, cacheRead:13, cacheWrite:17, totalTokens:46, cost:{ total:0.004 } };
const reply = () => ({ role:'assistant', provider:'example', api:'test', model:'model', timestamp:1234, content:[{type:'toolCall',name:'read',id:'tool',arguments:{}}], usage, stopReason:'toolUse' });
const user = () => ({ role:'user', content:'private text', timestamp:1000 });
const run = (id, time = 1000) => ({ id, startedAt:time, finishedAt:null, status:'running' });
const mark = (manager, value) => manager.appendCustomEntry(CONVERSATION_RUN_ENTRY, { version:1, run:value });
const finish = (manager, value) => mark(manager, { ...value, status:'completed', finishedAt:value.startedAt + 500 });

test('stats reads fold the exact SDK suffix, reuse idle and running samples, and rebuild after branching', () => {
  const manager = SessionManager.inMemory(process.cwd());
  let scans = 0, branches = 0;
  const original = manager.getBranch.bind(manager);
  manager.getBranch = () => { branches++; return original(); };
  const session = { sessionManager:manager, sessionId:manager.getSessionId(), getContextUsage() {},
    getSessionStats() { scans++; return AgentSession.prototype.getSessionStats.call(this); } };
  const cache = new SessionMetricsCache();
  function check(live = null, now = 6000) {
    const observed = cache.read(session, live, now);
    const { contextUsage, sessionFile, ...expected } = AgentSession.prototype.getSessionStats.call(session);
    assert.deepEqual(observed, { ...expected, timing:sessionTiming(original(), live, now) });
    observed.tokens.input++;
    if (observed.timing.latestRun) observed.timing.latestRun.outputTokens++;
  }
  check();
  const a = run('first');
  mark(manager, a);
  manager.appendMessage(user());
  check(a, 1000);
  check(a, 1100);
  manager.appendMessage(reply());
  check(a, 1200);
  manager.appendMessage({ role:'toolResult', toolName:'read', toolCallId:'tool', durationMs:5, content:[], isError:false, timestamp:1300, usage });
  finish(manager, a);
  const root = manager.getLeafId();
  check();
  const next = run('second', 3000);
  mark(manager, next);
  manager.appendMessage(user()); manager.appendMessage(reply());
  check(next, 3100);
  check(next, 3300);
  finish(manager, next);
  manager.appendUsage('test', 'example', 'model', usage);
  // One sample can span several ends, retries and a new live follow-up.
  const failed = run('failed', 3700);
  mark(manager, failed);
  manager.appendMessage({ ...reply(), stopReason:'error' });
  mark(manager, { ...failed, status:'failed', finishedAt:3850 });
  const followUp = run('followUp', 4000);
  mark(manager, followUp);
  manager.appendMessage(user());
  manager.appendMessage({ ...reply(), stopReason:'error' });
  manager.appendCompaction('summary', null, 100, undefined, false, usage);
  manager.appendMessage(reply());
  check(followUp, 4150);
  manager.appendMessage({ role:'toolResult', toolName:'read',toolCallId:'tool',content:[],isError:true,timestamp:4200 });
  mark(manager, { ...followUp, status:'cancelled', finishedAt:4300 });
  check();
  for (let i = 0; i < 10; ++i) check();
  assert.deepEqual([scans,branches], [1,1]);
  manager.branch(root);
  check();
  assert.deepEqual([scans,branches], [2,2]);
  manager.appendMessage(user());
  check();
  manager.branch(root);
  manager.appendMessage(user());
  check();
  assert.deepEqual([scans,branches], [3,3]);
});

test('partial historical usage preserves known subtotals and trace steps on cold and incremental reads', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const session = { sessionManager:manager, sessionId:manager.getSessionId(), getContextUsage() {},
    getSessionStats() { return AgentSession.prototype.getSessionStats.call(this); } };
  const cache = new SessionMetricsCache();
  const live = run('legacy');
  mark(manager,live);
  manager.appendMessage(reply());
  cache.read(session, live, 1500);
  const compare = () => {
    const sample = cache.read(session,live,1600);
    assert.deepEqual(sample, new SessionMetricsCache().read(session,live,1600));
    return sample;
  };
  manager.appendMessage({...reply(), usage:{...usage, cost:undefined}});
  const unpriced = compare();
  assert.equal(unpriced.tokens.total,92);
  assert.equal(unpriced.partialTokens,undefined);
  assert.equal(unpriced.cost,0.004);
  assert.equal(unpriced.partialCost,true);
  manager.appendMessage({...reply(), usage:undefined});
  manager.appendMessage({role:'toolResult',toolCallId:'tool', isError:false,content:[],timestamp:1600});
  const partial = compare();
  assert.equal(partial.tokens.total,92);
  assert.equal(partial.partialTokens,true);
  assert.equal(partial.assistantMessages,3);
  const trace = statsPage(manager.getBranch(),live,{trace:live.id}).turns[0].steps;
  assert.equal(trace.at(-1).kind,'tool');
  assert.equal(trace.at(-1).label,undefined);
  assert.equal(trace.at(-2).tokens,undefined);
  manager.appendMessage(reply());
  assert.equal(compare().tokens.total,138);
});

test('missing fields never turn known per-step usage into zero or exact totals after reopening', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const session = { sessionManager:manager, sessionId:manager.getSessionId(), getContextUsage() {},
    getSessionStats() { return AgentSession.prototype.getSessionStats.call(this); } };
  const cache = new SessionMetricsCache(), live = run('partial');
  mark(manager,live);
  manager.appendMessage(reply());
  cache.read(session,live,1500);
  manager.appendMessage({...reply(), usage:{...usage,cacheRead:null,cost:{total:null}}});
  const warm = cache.read(session,live,1600);
  assert.deepEqual(new SessionMetricsCache().read(session,live,1600),warm);
  assert.equal(warm.partialTokens,true);
  assert.equal(warm.partialCost,true);
  manager.appendMessage({...reply(),usage:{...usage,cacheWrite:undefined}});
  manager.appendMessage({role:'toolResult',toolName:'read',toolCallId:'t',content:[],timestamp:1700});
  const turn = statsPage(manager.getBranch(),live,{trace:live.id}).turns[0];
  const totals = cache.read(session,live,1700);
  assert.deepEqual(turn.tokens,totals.tokens);
  assert.equal(turn.tokens.total,108);
  assert.equal(turn.cost,0.008);
  assert.equal(turn.partialTokens,true);
  assert.equal(turn.partialCost,true);
  assert.equal(turn.steps[1].tokens.total,33);
  assert.equal(turn.steps[1].partialTokens,true);
  assert.equal(turn.steps[1].partialCost,true);
  assert.equal(turn.steps[2].cost,0.004);
  assert.equal(turn.steps[2].partialCost,undefined);
  assert.equal(turn.steps[3].partialTokens,undefined, 'ordinary tool results need not have usage');
});

test('incomplete output cannot imply a whole-turn rate or hide a subsequent measured turn', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const session = { sessionManager:manager, sessionId:manager.getSessionId(), getContextUsage() {},
    getSessionStats() { return AgentSession.prototype.getSessionStats.call(this); } };
  const cache = new SessionMetricsCache(), first = run('first');
  mark(manager,first);
  manager.appendMessage(reply());
  cache.read(session,first,1100);
  manager.appendMessage({...reply(), usage:{...usage,output:null}});
  const partial = cache.read(session,first,1500);
  assert.equal(conversationMetricsAt(partial,1500).tokensPerSecond,null);
  assert.equal(partial.timing.latestRun.usageComplete,false);
  finish(manager,first);
  const second = run('second',2000);
  mark(manager,second);
  manager.appendMessage(reply());
  finish(manager,second);
  const closed = cache.read(session,null,2600);
  assert.deepEqual(closed, new SessionMetricsCache().read(session,null,2600));
  assert.equal(closed.partialTokens,true);
  assert.equal(closed.timing.latestRun.usageComplete,true);
  assert.equal(closed.timing.latestRun.usage.input,11);
  assert.equal(conversationMetricsAt(closed,2600).tokensPerSecond,10);
});

test('unrelated SDK statistics errors still surface', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const error = new TypeError('SDK failed');
  assert.throws(() => new SessionMetricsCache().read({
    sessionManager:manager, sessionId:manager.getSessionId(), getSessionStats() { throw error; }
  }, null), failure => failure === error);
});

test('a previously billed descendant cannot stand in for a new sibling between polls', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const root = manager.appendMessage(user());
  const old = manager.appendMessage(reply());
  manager.branch(root);
  const session = { sessionManager:manager, sessionId:manager.getSessionId(), getContextUsage() {},
    getSessionStats() { return AgentSession.prototype.getSessionStats.call(this); } };
  const cache = new SessionMetricsCache();
  cache.read(session, null);
  manager.appendMessage(user());
  manager.branch(old);
  const { contextUsage, sessionFile, ...expected } = session.getSessionStats();
  assert.deepEqual(cache.read(session, null, 6000), { ...expected, timing:sessionTiming(manager.getBranch(), null, 6000) });
});

test('missing start records never charge the previous run to a new live request', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const session = { sessionManager:manager, sessionId:manager.getSessionId(), getContextUsage() {},
    getSessionStats() { return AgentSession.prototype.getSessionStats.call(this); } };
  const cache = new SessionMetricsCache();
  const first = run('first'), next = run('missing', 3000);
  mark(manager, first);
  manager.appendMessage(reply());
  cache.read(session, first, 1300);
  finish(manager, first);
  // The tracker reports a live request even if writing its marker failed.
  manager.appendMessage(user());
  assert.deepEqual(cache.read(session, next, 3200).timing, sessionTiming(manager.getBranch(), next, 3200));
  manager.appendMessage(reply());
  assert.deepEqual(cache.read(session, next, 3300).timing, sessionTiming(manager.getBranch(), next, 3300));
});

test('statistics page older turns and steps by stable turn id without returning input, logs or tool arguments', () => {
  const m = SessionManager.inMemory(process.cwd());
  for (let n = 1; n <= 18; n++) {
    const current = run('r'+n);
    mark(m,current);
    m.appendMessage({ ...user(), desktopBackgroundNotificationId:'bg-notice-1' });
    m.appendMessage(reply());
    for (let i = 0;i < 60;i++) m.appendMessage({role:'toolResult',toolName:'read',toolCallId:'tool'+i,durationMs:9,content:[{type:'text',text:'private log'}],isError:false,timestamp:1000});
    finish(m,current);
  }
  const page = statsPage(m.getBranch(), null, { trace:'r18' });
  assert.equal(page.total,18);
  assert.equal(page.turns.length,16);
  assert.equal(page.turns[0].trigger,'background');
  assert.equal(page.turns[0].toolMs,540);
  assert.equal(page.turns[0].steps.length,60);
  assert.equal(page.turns[0].tokens.total,46);
  assert.equal(page.turns[1].steps,undefined);
  assert.doesNotMatch(JSON.stringify(page),/private|arguments/);
  assert.equal(statsPage(m.getBranch(), null, { trace:'r18',stepOffset:60 }).turns[0].steps.length,2);
  assert.deepEqual(statsPage(m.getBranch(),null,{before:page.before}).turns.map(t => t.ordinal), [2,1]);
  assert.throws(() => statsPage(m.getBranch(),null,{before:'stale'}), /分支/);
  const oldestVisible = page.turns.at(-1).run.id;
  assert.equal(statsPage(m.getBranch(),null,{trace:oldestVisible}).turns.at(-1).steps.length,60);
  // A live follow-up can push the selected turn out of the latest 16 between step pages.
  const followUp = run('r19');
  mark(m,followUp);
  assert.throws(() => statsPage(m.getBranch(),followUp,{trace:oldestVisible,stepOffset:60}), /统计页/);
});

test('detailed context counts only selected input, splits user attachments and reports first measured post-compaction input', () => {
  const manager = SessionManager.inMemory(process.cwd());
  manager.appendCompaction('summary', null, 1600);
  const session = {
    sessionManager:manager, sessionId:manager.getSessionId(), sessionFile:undefined, systemPrompt:'abcdefghi',
    messages:[{ ...user(),content:'abcd----attachment' }, { role:'toolResult',content:[{type:'text',text:'tool output'}] },
      { role:'bashExecution',command:'echo hidden',output:'hidden',excludeFromContext:true }],
  };
  const request = { sessionId:session.sessionId, sessionPath:null };
  const usage = { tokens:null, percent:null, contextWindow:12000 };
  const read = () => statsDetails(session,null,request,usage,'----').context;
  assert.deepEqual(read().estimate, { system:3, messages:1, attachments:4, tools:3 });
  session.messages.unshift({ role:'system',content:'',timestamp:1,sections:{ task:'old task',note:'obsolete' } });
  session.messages.push({ role:'system',content:'',timestamp:2,sections:{ task:'now',note:null } });
  assert.equal(read().estimate.system, 1, 'overwritten and removed sections no longer count');
  assert.deepEqual(read().compaction, { before:1600 });
  manager.appendMessage({...reply(),stopReason:'error'});
  assert.deepEqual(read().compaction, { before:1600 });
  manager.appendMessage({...reply(),usage:{...reply().usage,cacheRead:null}});
  manager.appendMessage({...reply(),usage:{...reply().usage,cacheWrite:-1}});
  assert.deepEqual(read().compaction, { before:1600 }, 'incomplete input is not a post-compaction measurement');
  manager.appendMessage(reply());
  assert.deepEqual(read().compaction, { before:1600,nextInput:41 });
  assert.equal(statsDetails(session,null,request,undefined,'----').context, undefined, 'no Pi context estimates for ACP');
});
