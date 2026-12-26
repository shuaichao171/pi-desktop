import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import { AcpTurnAssembler } from '../packages/agent/src/acp/turnAssembler.ts';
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

test('ACP placeholder counts are unknown in the session, latest run and trace, while measured usage survives', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const session = { sessionManager:manager, sessionId:manager.getSessionId(), getContextUsage() {},
    getSessionStats() { return AgentSession.prototype.getSessionStats.call(this); } };
  const cache = new SessionMetricsCache(), live = run('external');
  const assembler = new AcpTurnAssembler({ cwd:process.cwd(), provider:'acp:fake', model:'Fake' });
  assembler.update({ sessionUpdate:'agent_message_chunk', content:{ type:'text', text:'Response' } });
  const [external] = assembler.finish('end_turn').persist;
  mark(manager,live);
  // The same numeric values can be an actual zero measurement in Pi.
  manager.appendMessage({ ...reply(), usage:external.usage });
  const zero = cache.read(session,live,1100);
  assert.equal(zero.partialTokens, undefined);
  assert.equal(zero.partialCost, undefined);
  manager.appendMessage(external);
  const unknown = cache.read(session,live,1200);
  assert.equal(unknown.partialTokens, true);
  assert.equal(unknown.partialCost, true);
  assert.equal(unknown.timing.latestRun.partialOutput, true);
  assert.deepEqual(unknown, new SessionMetricsCache().read(session,live,1200));
  manager.appendMessage(reply());
  finish(manager,live);
  const mixed = cache.read(session,null,1600);
  assert.deepEqual(mixed, new SessionMetricsCache().read(session,null,1600));
  assert.equal(mixed.tokens.total, usage.totalTokens);
  assert.equal(mixed.cost, usage.cost.total);
  assert.equal(mixed.timing.latestRun.usageComplete, false);
  assert.equal(conversationMetricsAt(mixed,1600).tokensPerSecond, null);
  const turn = statsPage(manager.getBranch(),null,{trace:live.id}).turns[0];
  assert.deepEqual(turn.tokens, mixed.tokens);
  assert.equal(turn.cost, mixed.cost);
  assert.equal(turn.partialTokens, true);
  assert.equal(turn.partialCost, true);
  assert.equal(turn.steps[1].tokens, undefined);
  assert.equal(turn.steps[1].cost, undefined);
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

test('an interrupted branch can gain messages and a closing marker without keeping stale cached timing', () => {
  const manager = SessionManager.inMemory(process.cwd());
  let scans = 0;
  const session = { sessionManager:manager, sessionId:manager.getSessionId(), getContextUsage() {},
    getSessionStats() { scans++; return AgentSession.prototype.getSessionStats.call(this); } };
  const cache = new SessionMetricsCache(), first = run('first'), next = run('next', 3000);
  mark(manager, first);
  manager.appendMessage(reply());
  finish(manager, first);
  mark(manager, next);
  const question = manager.appendMessage(user());
  manager.appendMessage(reply());
  finish(manager, next);
  cache.read(session, null);
  manager.branch(question);
  assert.equal(cache.read(session, null).timing.durationMs, null);
  cache.read(session, null);
  assert.equal(scans, 2, 'unchanged interrupted histories still use the cache');
  manager.appendMessage(reply());
  const appended = cache.read(session, null, 4000);
  assert.deepEqual(appended.timing, sessionTiming(manager.getBranch(), null, 4000));
  assert.equal(appended.timing.latestRun.outputTokens, 5);
  finish(manager, next);
  const closed = cache.read(session, null, 5000);
  assert.deepEqual(closed.timing, sessionTiming(manager.getBranch(), null, 5000));
  assert.equal(closed.timing.durationMs, 1000);
  assert.equal(closed.tokens.total, 138, 'all branches contribute once to the SDK session total');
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

test('context separates declared tools from prompts, ranks sources and never exposes raw content', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const tool = name => ({ name, description: 'private docs', parameters: { type:'object', description:'private schema' } });
  const active = [tool('read'), tool('shell')];
  const session = {
    sessionManager:manager, sessionId:manager.getSessionId(), systemPrompt:'unselected prompt',
    messages:[
      { role:'system', timestamp:1, content:'base', sections:{ role:'old version' }, toolsAdded:[tool('removed'), active[0]] },
      { role:'system', timestamp:2, content:'', sections:{ role:'done' }, toolsRemoved:[{ name:'removed' }], toolsAdded:[active[1]] },
      { ...user(), content:'abcd----' + 'private'.repeat(8) },
      { ...user(), content:[{ type:'image', mimeType:'image/png', data:'private bytes' }] },
      { role:'toolResult', toolName:'read', content:[{type:'text',text:'private log'}] },
      { role:'toolResult', toolName:'read', content:[{type:'text',text:'raw!'}] },
      { role:'toolResult', toolName:'/private/path', content:[{type:'text',text:'raw!'}] },
      { role:'compactionSummary', summary:'private summary' },
      { role:'bashExecution', command:'private command', output:'private', excludeFromContext:true },
    ],
  };
  const request = { sessionId:session.sessionId, sessionPath:null };
  const read = () => statsDetails(session,null,request,null,'----', message =>
    typeof message.content === 'string'
      ? [{kind:'text',text:'private text',source:{kind:'session',path:'/private/path'}}]
      : [{kind:'image',data:'private bytes',mimeType:'image/png'}]).context;
  const ctx = read();
  assert.equal(ctx.usage,null);
  assert.equal(ctx.reportedInput,undefined);
  assert.equal(ctx.estimate.system,2);
  assert.equal(ctx.estimate.definitions,Math.ceil(JSON.stringify(active).length/4));
  assert.equal(ctx.estimate.tools,5);
  assert.deepEqual(ctx.parts.tools[0],{kind:'tool',name:'read',tokens:4,count:2});
  assert.deepEqual(ctx.parts.attachments.map(p => p.kind), ['image','metadata','session']);
  assert.equal(ctx.parts.attachments[0].tokens,1200);
  for (const [category, parts] of Object.entries(ctx.parts)) {
    assert.equal(parts.reduce((n,part) => n + part.tokens, 0), ctx.estimate[category]);
  }
  assert.doesNotMatch(JSON.stringify(ctx), /private|removed|unselected|schema/);
  // A pending loadout supersedes recorded declarations. A malformed schema cannot hide valid tools.
  const broken = tool('broken');
  broken.parameters.circular = broken.parameters;
  session.agent = { state: { tools: [...Array.from({length:16}, (_, i) => tool('active_' + i)), broken] } };
  const updated = read();
  assert.equal(updated.partialDefinitions,true);
  assert.equal(updated.parts.definitions.length,9);
  assert.equal(updated.parts.definitions.at(-1).kind,'otherTools');
  assert.equal(updated.parts.definitions.reduce((sum,part) => sum + part.tokens,0),updated.estimate.definitions);
  assert.doesNotMatch(JSON.stringify(updated.parts.definitions), /read|shell|private/);
});

test('reported input tracks the selected branch and forgets pre-compaction usage until the next measurement', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const session = { sessionManager:manager, sessionId:manager.getSessionId(), systemPrompt:'', messages:[] };
  const read = () => statsDetails(session,null,{sessionId:session.sessionId,sessionPath:null},null,'----').context;
  manager.appendMessage(reply());
  const root = manager.getLeafId();
  assert.equal(read().reportedInput,41);
  manager.appendMessage({...reply(), usage:{...usage,input:1000}});
  assert.equal(read().reportedInput,1030);
  manager.branch(root);
  assert.equal(read().reportedInput,41);
  manager.appendCompaction('summary',null,1600);
  manager.appendMessage({...reply(),api:'acp'});
  manager.appendMessage({...reply(),stopReason:'aborted'});
  manager.appendMessage({...reply(),usage:{...usage,input:NaN}});
  assert.equal(read().reportedInput,undefined);
  manager.appendMessage(reply());
  manager.appendMessage({...reply(),usage:{...usage,input:333}});
  assert.equal(read().reportedInput,363);
  assert.deepEqual(read().compaction,{before:1600,nextInput:41});
});

test('tool spill savings are per turn across step pages and reject malformed persisted metadata', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const first = run('plain'), second = run('spill',3000);
  const result = (id,savedTokens) => manager.appendMessage({
    role:'toolResult', toolCallId:String(id), toolName:'read', isError:false, timestamp:3000,
    content:[{type:'text',text:'private preview'}],
    details:{ desktopSpill:{ savedTokens, path:'/private/file' } },
  });
  mark(manager,first);
  for (const bad of [-3,0,1.25,'120',NaN,Infinity,null,Number.MAX_SAFE_INTEGER + 1]) result('bad',bad);
  finish(manager,first);
  mark(manager,second);
  for (let i = 0; i < 61; i++) result(i, i === 0 ? 123 : i === 60 ? 456 : undefined);
  finish(manager,second);
  const read = offset => statsPage(manager.getBranch(),null,{trace:'spill',stepOffset:offset});
  assert.equal(statsPage(manager.getBranch(),null,{}).turns[0].savedTokens,579);
  assert.equal(read(0).turns[1].savedTokens,undefined);
  assert.equal(read(0).turns[0].steps[0].savedTokens,123);
  assert.equal(read(0).turns[0].steps[1].savedTokens,undefined);
  assert.equal(read(60).turns[0].savedTokens,579);
  assert.equal(read(60).turns[0].steps[0].savedTokens,456);
  assert.doesNotMatch(JSON.stringify(read(60)),/private/);
});
