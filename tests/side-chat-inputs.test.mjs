import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { AttachmentStore, inputScopeKey } from '../packages/agent/src/attachmentStore.ts';
import { DurableInputQueue } from '../packages/agent/src/inputQueue.ts';
import { copySideChatInputs, removeSideChatInputs } from '../packages/agent/src/sideChatInputs.ts';

const image = { kind: 'image', name: 'picture.png', data: 'YQ==', mimeType: 'image/png' };
const hash = value => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const temp = realpathSync(tmpdir()), root = mkdtempSync(join(temp, 'pi-side-chat-inputs-'));
  const saved = process.env.PI_CODING_AGENT_DIR;
  const agent = process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  t.after(() => {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved;
    assert.equal(dirname(realpathSync(root)), temp);
    rmSync(root, { recursive: true });
  });
  const id = randomUUID(), parent = hash(randomUUID()).slice(0, 32);
  function scope(name) {
    const cwd = join(root, name);
    mkdirSync(cwd);
    return { cwd, sessionPath: join(SessionManager.create(cwd).getSessionDir(), 'side-chats', parent, id + '.jsonl') };
  }
  const from = scope('temporary'), to = scope('project');
  const main = { cwd: from.cwd, sessionPath: SessionManager.create(from.cwd).getSessionFile() };
  const store = new AttachmentStore(join(agent, 'desktop-inputs', 'attachments'));
  const queues = join(agent, 'desktop-inputs', 'queues');
  const ledger = scope => join(queues, inputScopeKey(scope) + '.json');
  const draft = (scope, text) => store.saveDraft({ ...scope, text, expectedVersion: 0, attachmentIds: [store.put(scope, image).id] });
  return { from, to, main, store, queues, ledger, draft };
}

class Queue {
  messages = [];
  enqueue(item) { this.messages.push(item); }
  drain() { return this.messages.splice(0, 1); }
  peek() { return this.messages.slice(0, 1); }
  clear() { this.messages = []; }
  hasItems() { return this.messages.length > 0; }
}

function openQueue(scope, { queues, store }) {
  const agent = { steeringQueue: new Queue(), followUpQueue: new Queue() };
  const session = { agent, isIdle: true, _steeringMessages: [], _followUpMessages: [], _emitQueueUpdate() {}, async _startRun() { assert.fail('must wait for confirmation'); } };
  const queue = new DurableInputQueue(session, scope, queues, store, {
    currentInput: () => undefined, preview: message => ({ text: message.content[0].text, attachments: [] }),
    changed() {}, resume() {}, error: assert.fail,
  });
  const mutate = patch => queue.mutate({ requestId: randomUUID(), expectedVersion: queue.snapshot().version, ...patch });
  return { agent, queue, mutate };
}

test('side-chat relocation preserves draft, staged and queued attachments without resending or touching the parent', async t => {
  const f = fixture(t);
  const { from, to, main, store, ledger, draft } = f;
  const original = draft(from, 'draft');
  const parent = draft(main, 'parent');
  const staged = store.put(from, { kind: 'text', mimeType: 'text/plain', name: 'notes', text: 'staging' });
  const source = openQueue(from, f);
  source.agent.followUpQueue.enqueue({ role: 'user', content: [{ type: 'text', text: 'queued' }, { type: 'image', data: 'Yg==', mimeType: 'image/png' }] });
  source.agent.followUpQueue.enqueue({ role: 'user', content: [{ type: 'text', text: 'editing' }] });
  const [first, second] = source.queue.snapshot().items;
  source.mutate({ action: 'beginEdit', id: second.id });
  source.mutate({ action: 'pause' });
  source.queue.begin({ id: randomUUID(), sessionId: randomUUID(), text: 'reserved' }, 'reserved');
  const consumed = { id: randomUUID(), sessionId: randomUUID(), text: 'already sent' };
  source.queue.begin(consumed);
  source.queue.consumed(undefined, consumed.id);
  source.queue.dispose();
  const previous = readFileSync(ledger(from), 'utf8');
  copySideChatInputs(from, to);
  assert.equal(readFileSync(ledger(from), 'utf8'), previous);
  assert.deepEqual(store.getDraft(to), original);
  assert.deepEqual(store.getDraft(from), original);
  assert.equal(store.read(to, staged.id).text, 'staging');
  assert.throws(() => copySideChatInputs(from, to), /已有输入队列/);
  removeSideChatInputs(from);
  assert.equal(existsSync(ledger(from)), false);
  assert.equal(store.getDraft(from).text, '');
  assert.throws(() => store.read(from, staged.id), /不属于/);
  const restored = openQueue(to, f);
  const snapshot = restored.queue.snapshot();
  assert.equal(snapshot.paused, true);
  assert.equal(restored.queue.begin(consumed).state, 'consumed', 'a retried request must not run twice');
  assert.deepEqual(snapshot.items.map(r => [r.text, r.state]), [['queued', 'recovered'], ['editing', 'recovered'], ['reserved', 'recovered']]);
  restored.mutate({ action: 'resume' });
  await restored.queue.resumeIdle();
  assert.equal(restored.agent.followUpQueue.messages.length, 0);
  restored.mutate({ action: 'confirm', id: first.id });
  assert.equal(restored.agent.followUpQueue.peek()[0].content[1].data, 'Yg==');
  assert.deepEqual(store.read(to, original.attachments[0].id), image);
  restored.queue.dispose();
  removeSideChatInputs(to);
  assert.deepEqual(store.getDraft(main), parent);
  assert.deepEqual(store.read(main, parent.attachments[0].id), image);
});

test('a shared blob cannot replace a missing queue attachment owner', t => {
  const f = fixture(t);
  const { from, to, main, store, draft, ledger } = f;
  const parent = draft(main, 'main');
  const source = openQueue(from, f);
  const id = randomUUID();
  source.queue.begin({ id, sessionId: randomUUID(), text: 'unsent', attachments: [image] });
  source.queue.dispose();
  store.release('queue:' + inputScopeKey(from) + ':' + id);
  assert.throws(() => copySideChatInputs(from, to), /排队图片引用缺失/);
  assert.equal(existsSync(ledger(from)), true);
  assert.equal(existsSync(ledger(to)), false);
  assert.deepEqual(store.getDraft(main), parent);
  assert.throws(() => store.read(to, parent.attachments[0].id), /不属于/);
});

test('an incomplete image reference blocks relocation before the original queue owner can be released', t => {
  const f = fixture(t);
  const { from, to, store, ledger } = f;
  const source = openQueue(from, f);
  source.queue.begin({ id: randomUUID(), sessionId: randomUUID(), text: 'question', attachments: [image] });
  source.queue.dispose();
  const original = readFileSync(ledger(from), 'utf8');
  const damaged = JSON.parse(original);
  const block = damaged.rows[0].message.content.find(part => part.type === 'image');
  const id = block.desktopAttachmentId;
  delete block.desktopAttachmentId;
  writeFileSync(ledger(from), JSON.stringify(damaged));
  assert.throws(() => copySideChatInputs(from, to), /排队图片引用/);
  damaged.rows[0].message.content = 'text without the expected attachment';
  writeFileSync(ledger(from), JSON.stringify(damaged));
  assert.throws(() => copySideChatInputs(from, to), /排队图片引用/);
  assert.equal(existsSync(ledger(to)), false);
  assert.deepEqual(store.read(from, id), image);
  writeFileSync(ledger(from), original);
  copySideChatInputs(from, to);
  assert.deepEqual(store.read(to, id), image);
});

test('main scopes, sibling scopes and an existing destination are rejected before writing', t => {
  const { from, to, main, store, draft } = fixture(t);
  draft(from, 'source');
  const existing = draft(to, 'existing destination'), parent = draft(main, 'main');
  assert.throws(() => copySideChatInputs(from, to), /已有附件或草稿/);
  assert.throws(() => copySideChatInputs(from, from), /不匹配/);
  assert.throws(() => copySideChatInputs(from, { ...to, sessionPath: join(dirname(to.sessionPath), randomUUID() + '.jsonl') }), /不匹配/);
  assert.throws(() => copySideChatInputs(main, to), /范围无效/);
  assert.throws(() => removeSideChatInputs(main), /范围无效/);
  assert.deepEqual(store.getDraft(to), existing);
  assert.deepEqual(store.getDraft(main), parent);
});

test('a late exclusive-create collision rolls back just the new records and preserves both original files', t => {
  const { from, to, store, draft } = fixture(t);
  const source = draft(from, 'source');
  const stage = join(store.owners, hash('stage:' + inputScopeKey(to) + ':' + source.attachments[0].id) + '.json');
  writeFileSync(stage, 'existing file', { flag: 'wx' });
  assert.throws(() => copySideChatInputs(from, to), { code: 'EEXIST' });
  assert.equal(readFileSync(stage, 'utf8'), 'existing file');
  assert.deepEqual(store.getDraft(from), source);
  assert.equal(store.getDraft(to).version, 0);
  assert.throws(() => store.read(to, source.attachments[0].id), /不属于/);
});
