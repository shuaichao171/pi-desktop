import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { lastSessionEntryId } from '../packages/agent/src/sessionTail.ts';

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

test('a turn written after a move snapshot prevents retiring the source even without side chats', async t => {
  const { service, cwd, path, elsewhere, otherHostWrites, branchOnDisk } = await harness(t);
  await service.init({ cwd, sessionPath: path });
  const target = await service.relocateSession(path, cwd, elsewhere);
  await service.init({ cwd: elsewhere, sessionPath: target });
  otherHostWrites(2);
  await assert.rejects(service.prepareSessionDeletion(path, cwd), /原会话已更新/);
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
  check(header, null);
  check('', null);
  check(`${header}{"type":"message","id":`, null);
  assert.equal(lastSessionEntryId(join(root, 'missing.jsonl')), null);
});
