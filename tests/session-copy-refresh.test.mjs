import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { lastSessionEntryId, readSessionTail } from '../packages/agent/src/sessionTail.ts';

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() });
const assistant = (text) => ({
  role: 'assistant', content: [{ type: 'text', text }], api: 'test', provider: 'test', model: 'test', stopReason: 'stop', timestamp: Date.now(),
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

async function harness(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'pi-copy-refresh-'));
  const cwd = join(root, 'workspace'), elsewhere = join(root, 'elsewhere');
  mkdirSync(cwd); mkdirSync(elsewhere);
  const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  process.env.PI_OFFLINE = '1';
  const require = createRequire(new URL('../packages/agent/package.json', import.meta.url));
  const { SessionManager } = await import(pathToFileURL(join(require.resolve.paths('x')[0], '@earendil-works/pi-coding-agent/dist/index.js')).href);
  const { AgentService } = await import('../packages/agent/src/index.ts');
  const service = new AgentService();
  t.after(async () => {
    await service.dispose().catch(() => {});
    rmSync(root, { recursive: true, force: true });
    for (const [name, value] of environment) value === undefined ? delete process.env[name] : process.env[name] = value;
  });
  const manager = SessionManager.create(cwd);
  manager.appendMessage(user('Q1')); manager.appendMessage(assistant('A1'));
  const path = manager.getSessionFile();
  const texts = (snapshot) => snapshot.messages.map((message) => message.text);
  return {
    service, cwd, elsewhere, path, texts,
    /** What a split pane or pai window does from its own process. */
    otherHostWrites(turn) {
      const other = SessionManager.open(path, undefined, cwd);
      other.appendMessage(user(`Q${turn}`)); other.appendMessage(assistant(`A${turn}`));
    },
    branchOnDisk: () => SessionManager.open(path, undefined, cwd).getBranch()
      .filter((entry) => entry.type === 'message').map((entry) => entry.message.content[0].text),
  };
}

test('every way back to a conversation shows and continues the turns another window added', async (t) => {
  const { service, cwd, elsewhere, path, texts, otherHostWrites, branchOnDisk } = await harness(t);
  await service.init({ cwd, sessionPath: path });
  const expected = ['Q1', 'A1'];
  const scope = { cwd, sessionPath: path, sessionId: service.getSnapshot().sessionId };
  const ways = {
    switchSession: [() => service.newSession(), () => service.switchSession(path)],
    switchWorkspace: [() => service.switchWorkspace(elsewhere), () => service.switchWorkspace(cwd)],
    activateResidentSession: [() => service.newSession(), () => service.activateResidentSession(scope)],
    init: [() => service.newSession(), () => service.init({ cwd, sessionPath: path })],
  };
  let turn = 1;
  for (const [name, [leave, back]] of Object.entries(ways)) {
    await leave();
    turn += 1;
    otherHostWrites(turn);
    expected.push(`Q${turn}`, `A${turn}`);
    await back();
    assert.deepEqual(texts(service.getSnapshot()), expected, `${name} shows the new turn`);
    service.active.runtime.session.sessionManager.appendMessage(user(`after ${name}`));
    expected.push(`after ${name}`);
    assert.deepEqual(branchOnDisk(), expected, `${name} continues the same branch`);
    const copies = [...service.contexts.values()].filter((context) => context.sessionPath === path);
    assert.deepEqual(copies, [service.active], `${name} leaves no second writer behind`);
  }
});

test('an unchanged conversation keeps its warm copy', async (t) => {
  const { service, cwd, path } = await harness(t);
  await service.init({ cwd, sessionPath: path });
  const warm = service.active;
  await service.newSession();
  await service.switchSession(path);
  assert.equal(service.active, warm);
});

test('a warm writer stops at a torn or rolled-back tail without appending an orphan', async t => {
  const { service, cwd, path } = await harness(t);
  await service.init({ cwd, sessionPath: path });
  const manager = service.active.runtime.session.sessionManager;
  const original = readFileSync(path, 'utf8');
  const previous = original.slice(0, original.trimEnd().lastIndexOf('\n') + 1);
  for (const changed of [original + '{"type":"message",', original.trimEnd(), previous]) {
    writeFileSync(path, changed);
    assert.throws(() => manager.appendSessionInfo('orphan'), /更新此会话|会话文件末尾不完整/);
    assert.equal(readFileSync(path, 'utf8'), changed);
  }
  writeFileSync(path, original);
  manager.branch(manager.getEntries()[0].id);
  manager.appendSessionInfo('intentional branch');
  assert.equal(manager.getLeafEntry().name, 'intentional branch');
});

test('a replacement conversation can share the previous last entry without accepting writes from the old window', async t => {
  const { service, cwd, path } = await harness(t);
  await service.init({ cwd, sessionPath: path });
  const old = service.active, manager = old.runtime.session.sessionManager;
  const [head, ...entries] = readFileSync(path, 'utf8').split('\n');
  const id = crypto.randomUUID();
  const replacement = [JSON.stringify({ ...JSON.parse(head), id }), ...entries].join('\n');
  writeFileSync(path, replacement);
  assert.throws(() => manager.appendSessionInfo('wrong conversation'), /更新此会话|会话已变化/);
  assert.equal(readFileSync(path, 'utf8'), replacement);
  await service.switchSession(path);
  assert.notEqual(service.active, old);
  assert.equal(service.getSnapshot().sessionId, id);
  service.active.runtime.session.sessionManager.appendSessionInfo('new conversation');
  assert.equal(JSON.parse(readFileSync(path, 'utf8').trimEnd().split('\n').at(-1)).name, 'new conversation');
});

test('desktop and remote both follow the reloaded conversation', async (t) => {
  const { service, cwd, path, texts, otherHostWrites } = await harness(t);
  await service.init({ cwd, sessionPath: path });
  await service.remoteSwitchSession(path, cwd);
  await service.newSession();
  otherHostWrites(2);
  await service.switchSession(path);
  assert.equal(service.remote, service.active, 'the remote view no longer shows the disposed copy');
  assert.deepEqual(texts(service.getSnapshot()), ['Q1', 'A1', 'Q2', 'A2']);
  await service.newSession();
  otherHostWrites(3);
  await service.remoteSwitchSession(path, cwd);
  assert.deepEqual(texts(service.remote.getSnapshot()), ['Q1', 'A1', 'Q2', 'A2', 'Q3', 'A3']);
  assert.notEqual(service.active, service.remote, 'a remote reload leaves the desktop view alone');
});

test('renaming from an outdated copy keeps the turns another window added', async (t) => {
  const { service, cwd, path, otherHostWrites, branchOnDisk } = await harness(t);
  await service.init({ cwd, sessionPath: path });
  await service.newSession();
  otherHostWrites(2);
  await service.renameSession(path, 'Renamed', cwd);
  assert.deepEqual(branchOnDisk(), ['Q1', 'A1', 'Q2', 'A2']);
  assert.equal((await service.listSessions(cwd)).find((session) => session.path === path).name, 'Renamed');
});

test('a cached conversation cannot rename or delete a replacement at the same path', async t => {
  const { service, cwd, path } = await harness(t);
  await service.init({ cwd, sessionPath: path });
  await service.newSession();
  const [head, ...entries] = readFileSync(path, 'utf8').split('\n');
  const replacement = [JSON.stringify({ ...JSON.parse(head), id: crypto.randomUUID() }), ...entries].join('\n');
  writeFileSync(path, replacement);
  await assert.rejects(service.renameSession(path, 'Wrong session', cwd), /会话已变化/);
  await assert.rejects(service.prepareSessionDeletion(path, cwd), /会话已变化/);
  assert.equal(readFileSync(path, 'utf8'), replacement);
  await service.switchSession(path);
  await service.renameSession(path, 'Reopened', cwd);
  assert.equal(service.active.runtime.session.sessionName, 'Reopened');
});

const moveId = crypto.randomUUID();
const commit = { moveId, action: 'commit' }, rollback = { moveId, action: 'rollback' };

test('a turn written after a move snapshot prevents retiring the source even without side chats', async t => {
  const { service, cwd, path, elsewhere, otherHostWrites, branchOnDisk } = await harness(t);
  await service.init({ cwd, sessionPath: path });
  const target = await service.relocateSession(path, cwd, elsewhere, moveId);
  await service.init({ cwd: elsewhere, sessionPath: target });
  otherHostWrites(2);
  await assert.rejects(service.prepareSessionDeletion(path, cwd, commit), /原会话已更新/);
  assert.deepEqual(branchOnDisk(), ['Q1', 'A1', 'Q2', 'A2']);
  assert.ok(existsSync(target));
});

test('an empty draft saved by naming it cannot recreate a deleted file without its header', async t => {
  const { service, cwd } = await harness(t);
  await service.init({ cwd, fresh: true });
  const path = service.getSnapshot().sessionPath;
  await service.renameSession(path, 'Empty', cwd);
  unlinkSync(path);
  await assert.rejects(service.renameSession(path, 'No resurrection', cwd), /移动或删除/);
  assert.equal(existsSync(path), false);
});

test('a missing or damaged destination never authorizes retirement of the original transcript', async t => {
  for (const change of ['missing', 'truncated', 'replaced']) await t.test(change, async t => {
    const { service, cwd, elsewhere, path, branchOnDisk } = await harness(t);
    await service.init({ cwd, sessionPath: path });
    const target = await service.relocateSession(path, cwd, elsewhere, moveId);
    await service.init({ cwd: elsewhere, sessionPath: target });
    const copied = readFileSync(target, 'utf8');
    if (change === 'missing') unlinkSync(target);
    else writeFileSync(target, change === 'truncated' ? copied.slice(0, copied.indexOf('\n') + 1) : copied.replace('Q1', 'Q2'));
    await assert.rejects(service.prepareSessionDeletion(path, cwd, commit), /副本/);
    assert.deepEqual(branchOnDisk(), ['Q1', 'A1']);
  });
});

test('new entries on the moved copy are allowed, but its writer is reserved until source removal finishes', async t => {
  const { service, cwd, elsewhere, path } = await harness(t);
  await service.init({ cwd, sessionPath: path });
  const target = await service.relocateSession(path, cwd, elsewhere, moveId);
  await service.init({ cwd: elsewhere, sessionPath: target });
  await service.renameSession(target, 'Moved', elsewhere);
  await service.prepareSessionDeletion(path, cwd, commit);
  try {
    await assert.rejects(service.renameSession(target, 'During retirement', elsewhere), /正在写入/);
  } finally { await service.releaseSessionDeletion(path, false); }
  await service.renameSession(target, 'After release', elsewhere);
});

test('cancelling a move never discards a destination updated by another viewer or the only surviving copy', async t => {
  for (const change of ['new target entry', 'missing source']) await t.test(change, async t => {
    const { service, cwd, elsewhere, path } = await harness(t);
    await service.init({ cwd, sessionPath: path });
    const target = await service.relocateSession(path, cwd, elsewhere, moveId);
    if (change === 'new target entry') await service.renameSession(target, 'Kept', elsewhere);
    else unlinkSync(path);
    await assert.rejects(service.prepareSessionDeletion(target, elsewhere, rollback), /副本/);
    await assert.rejects(service.prepareSessionDeletion(target, elsewhere, rollback), /状态已变化/);
    assert.ok(existsSync(target));
    await service.renameSession(target, 'Available after failure', elsewhere);
  });
});

test('reopening refreshes a read-only queue preview even when the transcript never changed', async t => {
  const { service, cwd, path } = await harness(t);
  await service.init({ cwd, sessionPath: path });
  const first = service.active;
  const other = new (service.constructor)();
  t.after(() => other.dispose());
  await other.init({ cwd, sessionPath: path });
  const id = 'other-window-input';
  other.active.inputQueue.begin({ id, sessionId: service.getSnapshot().sessionId, text: 'pending' });
  await service.switchSession(path);
  assert.notEqual(service.active, first);
  assert.equal(service.active.inputQueue.receipt(id).state, 'recovered');
  other.active.inputQueue.fail(id, new Error('not sent'));
  await service.switchSession(path);
  assert.equal(service.active.inputQueue.receipt(id).state, 'failed');
  assert.equal(service.getSnapshot().queuedCount, 0);
});

test('the last entry is found behind a large line and unusable tails are ignored', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-session-tail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 's.jsonl');
  const header = '{"type":"session","id":"head"}\n';
  const check = (text, expected) => { writeFileSync(file, text); assert.equal(lastSessionEntryId(file), expected); };
  check(`${header}{"type":"message","id":"a"}\n`, 'a');
  check(`${header}{"type":"message","id":"a"}\r\n\r\n`, 'a');
  check(`${header}{"type":"message","id":"a"}\n{"type":"message","id":"big","data":"${'图'.repeat(200_000)}"}\n`, 'big');
  const largeHeader = JSON.stringify({ type: 'session', extra: '长'.repeat(6000), id: 'large-header' });
  const largeEntry = JSON.stringify({ type: 'message', id: 'middle', data: 'x'.repeat(80_000) });
  check(['', largeHeader, largeEntry, '{"type":"message","id":"last"}', ''].join('\r\n'), 'last');
  assert.equal(readSessionTail(file).sessionId, 'large-header');
  check(header, null);
  check('', null);
  check(`${header}{"type":"message","id":`, null);
  assert.equal(lastSessionEntryId(join(root, 'missing.jsonl')), null);
});
