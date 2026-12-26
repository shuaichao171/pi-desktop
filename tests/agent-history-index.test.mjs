import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

async function fixture(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'pi-history-index-'));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  const env = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  process.env.PI_OFFLINE = '1';
  let service;
  t.after(async () => {
    await service?.dispose();
    for (const [key, value] of env) value === undefined ? delete process.env[key] : process.env[key] = value;
    rmSync(root, { recursive: true });
  });
  const { AgentService } = await import('../packages/agent/src/index.ts');
  service = new AgentService();
  await service.init({ cwd, fresh: true });
  service.getRemoteSnapshot();
  const host = service.active, manager = host.runtime.session.sessionManager;
  return { service, host, manager };
}

const ordered = page => [...page.messages, ...page.activities].sort((a, b) => a.order - b.order);

test('visible SDK custom messages survive live delivery and history rebuilds without leaking hidden context', async t => {
  const { service, manager, host } = await fixture(t);
  const session = host.runtime.session;
  const blocks = [
    { type: 'text', text: 'Progress' },
    { type: 'image', mimeType: 'image/png', data: 'YQ==' },
    { type: 'text', text: 'Done' },
  ];
  await session.sendCustomMessage({ customType: 'note', display: true, content: 'Ready' });
  await session.sendCustomMessage({ customType: 'note', display: true, content: blocks });
  await session.sendCustomMessage({ customType: 'context', display: false, content: blocks });
  // Boundary drafts use entry_appended instead of message_start/message_end.
  for (const [type, display, content] of [
    ['pi-goal-audit-event', true, blocks], ['subagent-notify', false, 'Finished'],
    ['note', true, 'Boundary'], ['context', false, 'Hidden'], ['note', true, '  '],
  ]) {
    const id = manager.appendCustomMessageEntry(type, content, display);
    host.onSessionEvent({ type: 'entry_appended', entry: manager.getEntry(id) });
  }
  const visible = page => page.messages.filter(message => message.role === 'system').map(message => [message.systemKind, message.text]);
  const expected = [
    ['custom', 'Ready'], ['custom', 'Progress\nDone'], ['goal-audit', 'Progress\nDone'],
    ['subagent-notify', 'Finished'], ['custom', 'Boundary'],
  ];
  const live = service.getSnapshot();
  assert.deepEqual(visible(live), expected);
  host.fireReady(true);
  assert.deepEqual(service.getSnapshot().messages.map(row => row.id), live.messages.map(row => row.id));
  assert.deepEqual(visible(service.getHistoryPage(0, 100)), expected);
  assert.deepEqual(visible(service.getRemoteHistoryPage(0, 100)), expected);
});

test('in-flight full log reads follow the active branch and allow ordinary live appends', async t => {
  const { service, manager } = await fixture(t);
  const root = manager.appendMessage({role:'user', content:'Inspect', timestamp:Date.now()});
  const entryId = manager.appendMessage({role:'toolResult', toolName:'read', toolCallId:'r',
    content:[{type:'text',text:'older branch result'}], isError:false, timestamp:Date.now()});
  const sessionPath = manager.getSessionFile();
  const request = {sessionPath, entryId};
  const read = service.getSessionOutput(request);
  manager.appendSessionInfo('Still the same branch');
  assert.equal((await read).text, 'older branch result');
  const page = service.getSessionRecords({sessionPath, kind:'outputs'});
  const detail = service.getSessionOutput(request);
  manager.branch(root);
  await Promise.all([assert.rejects(page, /切换|分支/), assert.rejects(detail, /切换|分支/)]);
});
const entry = (id, message) => ({ type: 'message', id, timestamp: '2026-01-01T00:00:00Z', message });
const mark = (i, status) => ({
  type: 'custom', customType: 'pi-desktop:conversation-run-v1', id: status + i,
  data: { version: 1, run: { id: 'r' + i, status, startedAt: i, finishedAt: status === 'running' ? null : i + 1 } },
});

// Count actual payload reads, not elapsed time. None of these fields are needed
// to decide visibility, row order, tool pairing or conversation run membership.
function mixedBranch(turns, touched) {
  const entries = [];
  for (let i = 0; i < turns; i++) {
    const toolCallId = 't' + i;
    entries.push(mark(i, 'running'),
      entry('u' + i, { role: 'user', get content() {
        touched.add('u' + i);
        return [{ type: 'text', text: 'question ' + i }, { type: 'image', mimeType: 'image/png', data: 'YQ==' }];
      } }),
      entry('c' + i, { role: 'assistant', content: [
        { type: 'thinking', thinking: 'hidden', redacted: true },
        { type: 'toolCall', id: toolCallId, name: 'bash', get arguments() {
          touched.add('c' + i);
          return { command: 'echo ' + i };
        } },
      ] }),
      entry('a' + i, { role: 'assistant', content: [{ type: 'text', text: 'answer ' + i }] }),
      entry('result' + i, { role: 'toolResult', toolName: 'bash', toolCallId, isError: false, get content() {
        touched.add('result' + i);
        return [{ type: 'text', text: 'output ' + i }, { type: 'image', data: 'YQ==', mimeType: 'image/png' }];
      } }),
      mark(i, 'completed'));
  }
  return entries;
}

test('ready and ten desktop/mobile pages project only their own rows as the branch grows tenfold', async t => {
  const { service, manager, host } = await fixture(t);
  const touched = new Set();
  let branch, branchReads = 0;
  const original = manager.getBranch;
  manager.getBranch = () => { branchReads++; return branch; };
  try {
    for (const turns of [500, 5000]) {
      branch = mixedBranch(turns, touched);
      touched.clear();
      branchReads = 0;
      host.fireReady(true);
      const snapshot = service.getSnapshot();
      assert.equal(snapshot.historyTotal, 3 * turns);
      assert.equal(ordered(snapshot).length, 400);
      assert.equal(touched.size, 399, 'only 133 users, calls and results have payloads in the last 400 rows');
      assert.ok(!touched.has('result0'));
      assert.equal(branchReads, 1, 'file changes and timeline share one selected branch');
      const times = [];
      for (let n = 0; n < 10; n++) {
        const offset = n * 90;
        touched.clear();
        const start = performance.now();
        const page = n % 2 ? service.getRemoteHistoryPage(offset, 90) : service.getHistoryPage(offset, 90);
        times.push(performance.now() - start);
        assert.equal(page.total, 3 * turns);
        assert.equal(touched.size, 90, '30 users, calls and results per page');
        assert.deepEqual(ordered(page).map(item => item.order), Array.from({ length: 90 }, (_, i) => offset + i));
        assert.deepEqual(page.runs.map(item => item.id), Array.from({ length: 30 }, (_, i) => 'r' + (n * 30 + i)));
        for (const [index, activity] of page.activities.entries()) {
          const i = n * 30 + index;
          assert.equal(activity.id, 't' + i);
          assert.equal(activity.command, 'echo ' + i);
          assert.equal(activity.detail, 'output ' + i);
          assert.equal(activity.images[0].mimeType, 'image/png');
          assert.equal(page.messages[index * 2].attachments[0].data, 'YQ==');
        }
      }
      assert.equal(branchReads, 1, 'paging does not revisit getBranch');
      t.diagnostic(`${turns * 3} rows, 10 pages of 90, median ${times.sort((a, b) => a - b)[4].toFixed(2)} ms`);
    }
  } finally { manager.getBranch = original; }
});

test('a call outside ready pairs with a late result, and live ids and edits survive pages until resync', async t => {
  const { service, manager, host } = await fixture(t);
  const branch = mixedBranch(1, new Set());
  for (let i = 0; i < 405; i++) branch.splice(-2, 0, entry('gap' + i, { role: 'user', content: 'gap' }));
  const original = manager.getBranch;
  manager.getBranch = () => branch;
  try {
    host.fireReady(true);
    const snapshot = service.getSnapshot();
    assert.equal(snapshot.historyTotal, 408);
    assert.equal(snapshot.activities.length, 0);
    const call = service.getHistoryPage(1, 1).activities[0];
    assert.equal(call.id, 't0');
    assert.equal(call.command, 'echo 0');
    assert.equal(call.detail, 'output 0');
    assert.equal(call.status, 'done');
    host.fire({ type: 'assistant-start', id: 'pending', order: 408 });
    host.fire({ type: 'assistant-delta', id: 'pending', delta: 'draft' });
    const tool = { id: 'live', order: 409, tool: 'read', title: 'read' };
    host.fire({ type: 'tool', activity: { ...tool, status: 'running' } });
    host.fire({ type: 'tool', activity: { ...tool, status: 'done', detail: 'done' } });
    const page = service.getRemoteHistoryPage(7, 500);
    assert.equal(page.total, 410);
    assert.deepEqual(ordered(page).map(row => row.order), Array.from({ length: 403 }, (_, i) => 7 + i));
    assert.equal(page.messages.at(-1).id, 'pending');
    assert.equal(page.messages.at(-1).text, 'draft');
    assert.deepEqual(page.activities, [{ ...tool, status: 'done', detail: 'done' }]);
    branch.splice(0, branch.length, entry('different', { role: 'user', content: 'other branch' }));
    host.fireReady(true);
    assert.deepEqual(ordered(service.getHistoryPage(0, 500)).map(row => row.id), ['different']);
    assert.deepEqual(service.getRemoteHistoryPage(0, 500).runs, []);
  } finally { manager.getBranch = original; }
});

test('reused call ids keep their latest position, orphan results and interrupted calls keep their own rows', async t => {
  const { service, manager, host } = await fixture(t);
  const call = (id, path) => entry(path, { role: 'assistant', content: [{ type: 'toolCall', id, name: 'read', arguments: { path } }] });
  const result = (id, text) => entry(text, { role: 'toolResult', toolName: 'read', toolCallId: id, content: [{ type: 'text', text }] });
  const branch = [
    call('repeat', 'old.txt'), result('repeat', 'old'), result('orphan', 'missing call'),
    call('repeat', 'new.txt'), result('repeat', 'draft'), result('repeat', 'final'),
    call('unfinished', 'pending.txt'), entry('end', { role: 'assistant', content: [{ type: 'thinking', thinking: 'visible' }] }),
  ];
  const original = manager.getBranch;
  manager.getBranch = () => branch;
  try {
    host.fireReady(true);
    const first = service.getHistoryPage(0, 2);
    const last = service.getRemoteHistoryPage(2, 2);
    assert.equal(first.total, 4);
    assert.deepEqual(first.activities.map(row => [row.id, row.detail]), [['orphan', 'missing call'], ['repeat', 'final']]);
    assert.deepEqual(first.activities[1].files, ['new.txt']);
    assert.equal(last.activities[0].status, 'interrupted');
    assert.equal(last.messages[0].thinking, 'visible');
    assert.deepEqual([...ordered(first), ...ordered(last)], ordered(service.getSnapshot()));
  } finally { manager.getBranch = original; }
});

test('a reused call outside the ready window moves to the tail without projecting the old result', async t => {
  const { service, manager, host } = await fixture(t);
  const call = path => entry(path, { role: 'assistant', content: [{ type: 'toolCall', id: 'repeat', name: 'read', arguments: { path } }] });
  const branch = [
    call('superseded.txt'), call('old.txt'),
    entry('old-result', { role: 'toolResult', toolName: 'read', toolCallId: 'repeat', get content() { assert.fail('old payload was read'); } }),
    ...Array.from({ length: 405 }, (_, i) => entry('u' + i, { role: 'user', content: 'question ' + i })),
  ];
  const original = manager.getBranch;
  manager.getBranch = () => branch;
  try {
    const tools = [];
    service.onEvent(({ event }) => { if (event.type === 'tool') tools.push(event); });
    host.fireReady(true);
    assert.equal(service.getSnapshot().activities.length, 0);
    host.onSessionEvent({ type: 'tool_execution_start', toolCallId: 'repeat', toolName: 'read', args: { path: 'new.txt' } });
    host.onSessionEvent({ type: 'tool_execution_end', toolCallId: 'repeat', toolName: 'read', isError: false, result: { content: [{ type: 'text', text: 'new' }] } });
    assert.equal(tools[0].replacedPosition, 0, 'report the old page index, not its nonzero order');
    assert.equal(tools[1].replacedPosition, undefined, 'ordinary updates stay in place');
    assert.equal(service.getSnapshot().historyTotal, 406);
    const page = service.getRemoteHistoryPage(0, 500);
    assert.equal(page.total, 406);
    assert.deepEqual(page.messages.map(m => m.id), Array.from({ length: 405 }, (_, i) => 'u' + i));
    assert.deepEqual(page.activities.map(a => [a.id, a.detail]), [['repeat', 'new']]);
    assert.equal(service.getHistoryPage(405, 1).activities[0].id, 'repeat');
  } finally { manager.getBranch = original; }
});
