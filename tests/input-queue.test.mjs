import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AttachmentStore } from '../packages/agent/src/attachmentStore.ts';
import { DurableInputQueue } from '../packages/agent/src/inputQueue.ts';

class Queue {
  messages = []; enqueue(message) { this.messages.push(message); } peek() { return this.messages.slice(0, 1); }
  drain() { const batch = this.peek(); this.messages = this.messages.slice(batch.length); return batch; }
  clear() { this.messages = []; } hasItems() { return this.messages.length > 0; }
}
const textAttachmentMarker = '\n\n<!-- pi-desktop:attachments-v1 -->\n';
function setup(root) {
  const session = { isIdle: false, agent: { steeringQueue: new Queue(), followUpQueue: new Queue() }, _steeringMessages: [], _followUpMessages: [], _emitQueueUpdate() {}, async _runAgentPrompt() { throw new Error('Not an inference test'); } };
  let current; const storage = new AttachmentStore(join(root, 'attachments'));
  const scope = { cwd: root, sessionPath: join(root, 'session.jsonl') };
  const queue = new DurableInputQueue(session, scope, join(root, 'queue'), storage, { currentInput: () => current, preview: message => ({ text: message.content[0].text.split(textAttachmentMarker, 1)[0], attachments: current?.attachments.map(({ kind, name, mimeType }) => ({ kind, name, mimeType })) ?? message.content.slice(1).map(part => ({ kind: 'image', name: 'image.png', mimeType: part.mimeType })) }), changed() {}, resume() {}, error() {} });
  const submitContent = (text, attachments = [], behavior = 'followUp', id = randomUUID()) => {
    current = { id, sessionId: 'session', text, behavior, attachments };
    const files = attachments.filter(item => item.kind === 'text');
    const preparedText = text + (files.length ? textAttachmentMarker + files.map(file => `<attached-file name="${encodeURIComponent(file.name)}" mime="${encodeURIComponent(file.mimeType)}" length="${file.text.length}">\n${file.text}\n</attached-file>\n`).join('') : '');
    const request = structuredClone(current), previous = queue.begin(request, preparedText);
    if (!previous) { session.agent[behavior === 'steer' ? 'steeringQueue' : 'followUpQueue'].enqueue({ role: 'user', content: [{ type: 'text', text: preparedText }, ...attachments.filter(item => item.kind === 'image').map(({ mimeType, data }) => ({ type: 'image', mimeType, data }))], timestamp: 42 }); queue.acknowledge(id); }
    current = undefined; return request;
  };
  const submit = (text, data, id = randomUUID()) => submitContent(text, [{ kind: 'image', name: 'same.png', mimeType: 'image/png', data }], 'followUp', id);
  const mutate = patch => queue.mutate({ requestId: randomUUID(), expectedVersion: queue.snapshot().version, ...patch });
  return { queue, session, submit, submitContent, mutate, storage, scope };
}

for (const route of ['begin', 'enqueue']) test(`a rejected ${route} releases partial image ownership and leaves no phantom SDK prompt`, () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-partial-'));
  try {
    const { queue, session, storage } = setup(root);
    const attachments = ['YQ==', 'Yg=='].map(data => ({ kind: 'image', name: 'image.png', mimeType: 'image/png', data }));
    storage.maxBytes = Buffer.byteLength(JSON.stringify(attachments[0]));
    const text = 'not accepted';
    if (route === 'begin') {
      assert.throws(() => queue.begin({ id: randomUUID(), sessionId: 'session', text, attachments }), /附件存储已满/);
    } else {
      session._followUpMessages.push(text); // Pi updates its display before enqueue.
      const content = [{ type: 'text', text }, ...attachments.map(({ mimeType, data }) => ({ type: 'image', mimeType, data }))];
      assert.throws(() => session.agent.followUpQueue.enqueue({ role: 'user', content }), /附件存储已满/);
    }
    assert.deepEqual(queue.snapshot().items, []);
    assert.deepEqual(session._followUpMessages, []);
    assert.equal(storage.collect(Date.now() + 2 * 86400000).removed, 1);
  } finally { rmSync(root, { recursive: true }); }
});

test('a rejected ledger write never leaks a new image or releases an earlier queued image', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-storage-'));
  try {
    const { queue, submit, storage } = setup(root);
    const first = submit('saved', 'YQ==');
    queue.save = () => { throw new Error('ledger unavailable'); };
    assert.throws(() => submit('rejected', 'Yg=='), /ledger unavailable/);
    assert.equal(storage.collect(Date.now() + 2 * 86400000).removed, 1);
    const restarted = setup(root);
    restarted.mutate({ action: 'confirm', id: first.id });
    assert.equal(restarted.session.agent.followUpQueue.peek()[0].content[1].data, 'YQ==');
  } finally { rmSync(root, { recursive: true }); }
});

test('a stale edit cannot resurrect a queue image removed by another window', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-stale-image-'));
  try {
    const original = setup(root), first = original.submit('pending', 'YQ==');
    setup(root).mutate({ action: 'remove', id: first.id });
    assert.throws(() => original.mutate({ action: 'edit', id: first.id, text: 'outdated' }), /其他窗口已更新输入队列/);
    assert.equal(original.storage.collect(Date.now() + 2 * 86400000).removed, 1);
  } finally { rmSync(root, { recursive: true }); }
});

test('another viewer recovers only in memory and cannot overwrite a newer queue', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-view-'));
  try {
    const live = setup(root), first = live.submitContent('still waiting');
    const raw = readFileSync(live.queue.file, 'utf8');
    const viewer = setup(root);
    assert.equal(viewer.queue.receipt(first.id).state, 'recovered');
    assert.equal(readFileSync(live.queue.file, 'utf8'), raw);
    const second = live.submitContent('new message');
    assert.throws(() => viewer.mutate({ action: 'remove', id: first.id }), /其他窗口已更新输入队列/);
    assert.deepEqual(setup(root).queue.snapshot().items.map(row => row.id), [first.id, second.id]);
  } finally { rmSync(root, { recursive: true }); }
});

test('stable IDs preserve all image payloads across edit, remove, order and consumption', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-queue-'));
  try {
    const { queue, session, submit, mutate } = setup(root);
    const first = submit('same', 'YQ=='), second = submit('same', 'Yg==');
    assert.equal(session.agent.followUpQueue.peek().length, 1);
    mutate({ id: second.id, action: 'edit', text: 'second edited' });
    assert.deepEqual(session.agent.followUpQueue.messages.map(item => item.content[1].data), ['YQ==', 'Yg==']);
    assert.deepEqual(session.agent.followUpQueue.messages.map(item => item.content[0].text), ['same', 'second edited']);
    mutate({ id: second.id, action: 'move', beforeId: first.id });
    assert.deepEqual(queue.snapshot().items.map(item => item.id), [second.id, first.id]);
    assert.deepEqual(session.agent.followUpQueue.messages.map(item => item.content[1].data), ['Yg==', 'YQ==']);
    const [delivered] = session.agent.followUpQueue.drain();
    assert.throws(() => mutate({ id: second.id, action: 'edit', text: 'too late' }), /已经消费/);
    queue.consumed(delivered);
    assert.equal(queue.receipt(second.id).state, 'consumed');
    mutate({ id: first.id, action: 'remove' });
    assert.equal(session.agent.followUpQueue.messages.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('failed durable commit changes no SDK item; repeated mutation and lost acceptance reply apply once', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-atomic-'));
  try {
    const { queue, session, submit } = setup(root);
    const first = submit('first', 'YQ=='), second = submit('second', 'Yg==');
    const before = [...session.agent.followUpQueue.messages]; const version = queue.snapshot().version;
    const save = queue.save; queue.save = () => { throw new Error('Injected disk failure'); };
    assert.throws(() => queue.mutate({ requestId: randomUUID(), expectedVersion: version, id: first.id, action: 'remove' }), /Injected/);
    assert.deepEqual(session.agent.followUpQueue.messages, before); assert.equal(queue.snapshot().version, version);
    queue.save = save;
    const request = { requestId: randomUUID(), expectedVersion: version, id: first.id, action: 'edit', text: 'updated' };
    const result = queue.mutate(request); assert.deepEqual(queue.mutate(request), result);
    assert.equal(queue.snapshot().version, result.version);
    assert.equal(queue.begin(second).state, 'accepted');
    assert.equal(session.agent.followUpQueue.messages.length, 2);
    assert.throws(() => queue.begin({ ...second, text: 'not the same request' }), /内容已改变/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('pause gates actual follow-up consumption; restart requires confirmation and retains image identity', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-recovery-'));
  try {
    const first = setup(root); const submitted = first.submit('pending', 'YQ==');
    first.mutate({ action: 'pause' });
    assert.deepEqual(first.session.agent.followUpQueue.drain(), []);
    assert.equal(first.session.agent.followUpQueue.hasItems(), false);
    first.session.agent.steeringQueue.enqueue({ role: 'user', content: [{ type: 'text', text: 'steer now' }], timestamp: 43 });
    assert.equal(first.session.agent.steeringQueue.drain().length, 1, 'steering remains independent');
    first.queue.dispose();
    const restarted = setup(root);
    assert.equal(restarted.queue.snapshot().paused, true);
    assert.ok(restarted.queue.snapshot().items.every(item => item.state === 'recovered'));
    assert.equal(restarted.session.agent.followUpQueue.messages.length, 0);
    restarted.mutate({ action: 'confirm', id: submitted.id });
    assert.deepEqual(restarted.session.agent.followUpQueue.drain(), []);
    restarted.mutate({ action: 'resume' });
    const [message] = restarted.session.agent.followUpQueue.drain();
    assert.equal(message.content[1].data, 'YQ=='); restarted.queue.consumed(message);
    assert.equal(restarted.session.agent.followUpQueue.drain().length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a known preflight rejection can retry the same ID while consumed or explicitly removed inputs never replay', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-retry-'));
  try {
    const { queue, session, submit, mutate } = setup(root);
    const request = { id: randomUUID(), sessionId: 'session', text: 'retry', behavior: 'followUp', attachments: [{ kind: 'image', name: 'same.png', mimeType: 'image/png', data: 'YQ==' }] };
    queue.begin(request); queue.fail(request.id, new Error('Preflight rejected'));
    assert.equal(queue.receipt(request.id).state, 'failed'); assert.equal(queue.begin(request), undefined);
    queue.consumed({}, request.id); queue.fail(request.id, new Error('Too late'));
    assert.equal(queue.begin(request).state, 'consumed');
    const removed = submit('remove me', 'Yg=='); mutate({ action: 'remove', id: removed.id });
    assert.equal(queue.begin(removed).state, 'failed'); assert.equal(session.agent.followUpQueue.messages.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('beginEdit holds the same visible input while other queued instructions can be consumed', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-edit-hold-'));
  try {
    const { queue, session, submit, mutate } = setup(root);
    const first = submit('first', 'YQ=='), editing = submit('keep my original', 'Yg=='), last = submit('last', 'Yw==');
    const before = queue.snapshot(), original = structuredClone(session.agent.followUpQueue.messages[1]);
    const held = mutate({ action: 'beginEdit', id: editing.id });
    assert.deepEqual(held.items.map(item => item.id), [first.id, editing.id, last.id]);
    assert.deepEqual(held.items[1], { ...before.items[1], state: 'editing', version: before.items[1].version + 1 });
    assert.deepEqual(session.agent.followUpQueue.messages.map(item => item.content[0].text), ['first', 'last']);
    for (const text of ['first', 'last']) {
      const [message] = session.agent.followUpQueue.drain();
      assert.equal(message.content[0].text, text);
      queue.consumed(message);
    }
    assert.deepEqual(session.agent.followUpQueue.drain(), [], 'the SDK cannot consume an input held for editing');
    assert.deepEqual(queue.snapshot().items.map(item => [item.id, item.state]), [[editing.id, 'editing']]);
    mutate({ action: 'cancelEdit', id: editing.id });
    const [restored] = session.agent.followUpQueue.drain();
    assert.deepEqual(restored, original, 'cancel restores all original text and image payloads after neighbors are consumed');
    queue.consumed(restored);
    assert.equal(queue.receipt(editing.id).state, 'consumed');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('cancel and save restore a held input at its original position within its delivery type', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-edit-position-'));
  try {
    const { queue, session, submit, submitContent, mutate } = setup(root);
    const first = submit('first', 'YQ=='), editing = submit('middle', 'Yg=='), last = submit('last', 'Yw==');
    const steering = submitContent('steering', [], 'steer');
    const original = structuredClone(session.agent.followUpQueue.messages[1]);
    mutate({ action: 'beginEdit', id: editing.id });
    mutate({ action: 'cancelEdit', id: editing.id });
    assert.deepEqual(session.agent.followUpQueue.messages[1], original);
    assert.deepEqual(queue.snapshot().items.map(item => item.id), [steering.id, first.id, editing.id, last.id]);
    mutate({ action: 'beginEdit', id: editing.id });
    mutate({ action: 'edit', id: editing.id, text: 'middle updated' });
    assert.deepEqual(session.agent.followUpQueue.messages.map(item => item.content[0].text), ['first', 'middle updated', 'last']);
    assert.deepEqual(session.agent.followUpQueue.messages.map(item => item.content[1].data), ['YQ==', 'Yg==', 'Yw==']);
    assert.deepEqual(queue.snapshot().items.map(item => [item.id, item.state]), [steering, first, editing, last].map(item => [item.id, 'accepted']));
    assert.deepEqual(session.agent.steeringQueue.messages.map(item => item.content[0].text), ['steering']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const attachment of [
  { kind: 'image', name: 'only-image.png', mimeType: 'image/png', data: 'aW1hZ2U=' },
  { kind: 'text', name: 'only-text.txt', mimeType: 'text/plain', text: 'Keep this exact attachment body.\nIncluding the second line.' },
]) {
  test(`saving an edited ${attachment.kind} attachment input allows an empty instruction without losing its payload`, () => {
    const root = mkdtempSync(join(tmpdir(), `pi-input-empty-${attachment.kind}-`));
    try {
      const { queue, session, submitContent, mutate } = setup(root);
      const submitted = submitContent('remove this instruction', [attachment]);
      const before = structuredClone(session.agent.followUpQueue.messages[0]);
      const preview = queue.snapshot().items[0].attachments;
      mutate({ action: 'beginEdit', id: submitted.id });
      mutate({ action: 'edit', id: submitted.id, text: '' });
      const item = queue.snapshot().items[0], message = session.agent.followUpQueue.messages[0];
      assert.equal(item.id, submitted.id); assert.equal(item.state, 'accepted'); assert.equal(item.text, '');
      assert.deepEqual(item.attachments, preview);
      assert.deepEqual(message, { ...before, content: [{ type: 'text', text: before.content[0].text.slice('remove this instruction'.length) }, ...before.content.slice(1)] });
      const [delivered] = session.agent.followUpQueue.drain(); queue.consumed(delivered);
      assert.equal(queue.receipt(submitted.id).state, 'consumed');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test('empty edits without attachments are rejected without releasing the edit hold', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-empty-text-'));
  try {
    const { queue, session, submitContent, mutate } = setup(root);
    const submitted = submitContent('original instruction');
    mutate({ action: 'beginEdit', id: submitted.id });
    const held = queue.snapshot();
    for (const text of ['', ' \n\t ']) {
      assert.throws(() => mutate({ action: 'edit', id: submitted.id, text }));
      assert.deepEqual(queue.snapshot(), held);
      assert.deepEqual(session.agent.followUpQueue.messages, []);
    }
    mutate({ action: 'cancelEdit', id: submitted.id });
    assert.equal(session.agent.followUpQueue.messages[0].content[0].text, 'original instruction');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('begin, save and cancel editing are atomic on disk failure and idempotent after a lost reply', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-edit-atomic-'));
  try {
    const { queue, session, submit, mutate } = setup(root);
    const first = submit('first', 'YQ=='), editing = submit('original', 'Yg=='), last = submit('last', 'Yw==');
    const runAtomic = patch => {
      const before = queue.snapshot(), messages = [...session.agent.followUpQueue.messages];
      const request = { requestId: randomUUID(), expectedVersion: before.version, ...patch };
      const save = queue.save; queue.save = () => { throw new Error('Injected editing persistence failure'); };
      try { assert.throws(() => queue.mutate(request), /Injected editing persistence failure/); }
      finally { queue.save = save; }
      assert.deepEqual(queue.snapshot(), before, 'failed persistence preserves the queue version and editing state');
      assert.deepEqual(session.agent.followUpQueue.messages, messages, 'failed persistence never changes SDK delivery');
      const saved = queue.mutate(request), committed = [...session.agent.followUpQueue.messages];
      assert.deepEqual(queue.mutate(request), saved, 'retrying the same request returns the committed state');
      assert.deepEqual(session.agent.followUpQueue.messages, committed, 'a repeated request cannot restore a duplicate');
      assert.equal(queue.snapshot().version, before.version + 1);
    };
    runAtomic({ action: 'beginEdit', id: editing.id });
    runAtomic({ action: 'edit', id: editing.id, text: 'saved once' });
    mutate({ action: 'beginEdit', id: editing.id });
    runAtomic({ action: 'cancelEdit', id: editing.id });
    assert.deepEqual(queue.snapshot().items.map(item => item.id), [first.id, editing.id, last.id]);
    assert.deepEqual(session.agent.followUpQueue.messages.map(item => item.content[0].text), ['first', 'saved once', 'last']);
    assert.deepEqual(session.agent.followUpQueue.messages.map(item => item.content[1].data), ['YQ==', 'Yg==', 'Yw==']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('only one input can be held for editing and removing it never restores it later', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-edit-exclusive-'));
  try {
    const { queue, session, submit, submitContent, mutate } = setup(root);
    const editing = submit('remove while editing', 'YQ=='), other = submitContent('other type', [], 'steer');
    mutate({ action: 'beginEdit', id: editing.id });
    const held = queue.snapshot(), steering = [...session.agent.steeringQueue.messages];
    assert.throws(() => mutate({ action: 'beginEdit', id: other.id }));
    assert.deepEqual(queue.snapshot(), held);
    assert.deepEqual(session.agent.steeringQueue.messages, steering);
    mutate({ action: 'remove', id: editing.id });
    assert.deepEqual(queue.snapshot().items.map(item => item.id), [other.id]);
    assert.deepEqual(session.agent.followUpQueue.messages, []);
    assert.throws(() => mutate({ action: 'cancelEdit', id: editing.id }));
    mutate({ action: 'beginEdit', id: other.id });
    assert.equal(queue.snapshot().items[0].state, 'editing', 'removing the previous edit releases the hold');
    mutate({ action: 'cancelEdit', id: other.id });
    assert.equal(session.agent.steeringQueue.messages.length, 1);
    assert.equal(session.agent.followUpQueue.messages.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('restarting with an edit hold requires recovery confirmation and restores the original complete message', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-edit-recovery-'));
  try {
    const first = setup(root);
    const submitted = first.submitContent('original before edit', [
      { kind: 'image', name: 'original.png', mimeType: 'image/png', data: 'b3JpZ2luYWw=' },
      { kind: 'text', name: 'original.txt', mimeType: 'text/plain', text: 'Persist the attached context.' },
    ]);
    const original = structuredClone(first.session.agent.followUpQueue.messages[0]);
    const preview = first.queue.snapshot().items[0].attachments;
    first.mutate({ action: 'beginEdit', id: submitted.id });
    first.queue.dispose();
    const restarted = setup(root), recovered = restarted.queue.snapshot().items[0];
    assert.equal(recovered.id, submitted.id); assert.equal(recovered.state, 'recovered');
    assert.equal(recovered.text, submitted.text); assert.deepEqual(recovered.attachments, preview);
    assert.deepEqual(restarted.session.agent.followUpQueue.drain(), []);
    restarted.mutate({ action: 'confirm', id: submitted.id });
    const [message] = restarted.session.agent.followUpQueue.drain();
    assert.deepEqual(message, original);
    restarted.queue.consumed(message);
    assert.equal(restarted.queue.receipt(submitted.id).state, 'consumed');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the next successful ledger write releases images retained by a lost delivery receipt', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-release-'));
  t.after(() => rmSync(root, { recursive: true }));
  const { queue, submit, session, storage, mutate } = setup(root);
  const request = submit('once', 'YQ==');
  const [message] = session.agent.followUpQueue.drain();
  queue.finishDelivery(message, {
    getLeafId: () => 'parent', getLeafEntry: () => ({ type: 'message', message }), getSessionFile: () => undefined,
  });
  const save = queue.save;
  queue.save = () => { throw new Error('receipt write failed'); };
  await Promise.resolve();
  queue.save = save;
  assert.equal(queue.receipt(request.id).state, 'consumed');
  assert.equal(storage.collect(Date.now() + 2 * 86400000).removed, 0);
  mutate({ action: 'pause' });
  assert.equal(storage.collect(Date.now() + 2 * 86400000).removed, 1);
  assert.equal(setup(root).queue.receipt(request.id).state, 'consumed');
});

test('recovery never treats the same text on another branch or an earlier turn as a delivery receipt', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-receipt-'));
  t.after(() => rmSync(root, { recursive: true }));
  const first = setup(root);
  const request = first.submitContent('same request');
  const [message] = first.session.agent.followUpQueue.drain();
  const manager = {
    getLeafId: () => 'parent', getLeafEntry: () => undefined, isPersisted: () => false, getSessionFile: () => undefined,
    getEntries: () => [
      { type: 'message', parentId: 'sibling', message: structuredClone(message) },
      { type: 'message', parentId: 'parent', message: { ...message, timestamp: message.timestamp - 1 } },
    ],
  };
  first.queue.finishDelivery(message, manager);
  await Promise.resolve();
  first.queue.dispose();
  const restarted = setup(root);
  restarted.queue.reconcileDeliveries(manager);
  assert.equal(restarted.queue.receipt(request.id).state, 'recovered');
  assert.deepEqual(restarted.session.agent.followUpQueue.drain(), []);
});

test('confirming recovered inputs in reverse order keeps accepted display order equal to SDK delivery order', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-recovery-order-'));
  try {
    const first = setup(root), submitted = [];
    for (const behavior of ['steer', 'followUp']) for (const text of ['first', 'second', 'third']) submitted.push(first.submitContent(`${behavior} ${text}`, [], behavior));
    first.queue.dispose();
    const restarted = setup(root);
    for (const behavior of ['steer', 'followUp']) restarted.submitContent(`${behavior} newest`, [], behavior);
    for (const item of submitted.toReversed()) {
      restarted.mutate({ action: 'confirm', id: item.id });
      for (const behavior of ['steer', 'followUp']) {
        const accepted = restarted.queue.snapshot().items.filter(row => row.behavior === behavior && row.state === 'accepted').map(row => row.text);
        const sdk = restarted.session.agent[behavior === 'steer' ? 'steeringQueue' : 'followUpQueue'];
        assert.deepEqual(sdk.messages.map(message => message.content[0].text), accepted, 'every partial recovery must agree with the actual SDK order');
      }
    }
    for (const behavior of ['steer', 'followUp']) {
      const sdk = restarted.session.agent[behavior === 'steer' ? 'steeringQueue' : 'followUpQueue'];
      const expected = ['first', 'second', 'third', 'newest'].map(text => `${behavior} ${text}`), delivered = [];
      assert.deepEqual(restarted.queue.snapshot().items.filter(item => item.behavior === behavior).map(item => item.text), expected);
      while (sdk.hasItems()) { const [message] = sdk.drain(); delivered.push(message.content[0].text); restarted.queue.consumed(message); }
      assert.deepEqual(delivered, expected);
    }
    assert.deepEqual(restarted.queue.snapshot().items, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** Queue whose `peek` returns every message, like a Pi "all" steering/follow-up mode. */
class AllQueue extends Queue { peek() { return this.messages.slice(); } }

/** Minimal session port for the resume protocol; `session.kind` selects what the SDK exposes. */
function setupResume(root, kind) {
  const runs = [];
  const session = { isIdle: true, agent: { steeringQueue: new AllQueue(), followUpQueue: new AllQueue() }, _steeringMessages: [], _followUpMessages: [], _emitQueueUpdate() {} };
  if (kind === 'legacy') session._runAgentPrompt = async messages => { runs.push({ kind: 'legacy', messages }); };
  if (kind === 'trigger') session._startRun = async trigger => { runs.push({ kind: 'trigger', trigger }); };
  const queue = new DurableInputQueue(session, { cwd: root, sessionPath: null }, join(root, 'queue'), new AttachmentStore(join(root, 'attachments')), { currentInput: () => undefined, preview: message => ({ text: rawOf(message), attachments: [] }), changed() {}, resume() {}, error() {} });
  const enqueue = (text, behavior = 'followUp', image) => session.agent[behavior === 'steer' ? 'steeringQueue' : 'followUpQueue'].enqueue({ role: 'user', content: [{ type: 'text', text }, ...(image ? [{ type: 'image', mimeType: 'image/png', data: image }] : [])], timestamp: 1 });
  return { queue, session, runs, enqueue };
}
const rawOf = message => message.content.filter(part => part.type === 'text').map(part => part.text).join('');

test('resumeIdle supports the Pi 1.4 trigger protocol and keeps later messages queued', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-resume-trigger-'));
  try {
    const state = setupResume(root, 'trigger');
    state.enqueue('run this', 'steer', 'YQ==');
    state.enqueue('after that', 'steer');
    await state.queue.resumeIdle();
    assert.equal(state.runs.length, 1);
    assert.deepEqual(state.runs[0].trigger, { messageType: 'user', prompt: 'run this', images: [{ type: 'image', mimeType: 'image/png', data: 'YQ==' }] });
    assert.deepEqual(state.session.agent.steeringQueue.messages.map(rawOf), ['after that'], 'held messages stay queued for the run to drain');
    assert.deepEqual(state.session._steeringMessages, ['after that'], 'session display mirrors the queue');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('resumeIdle keeps the legacy message-list protocol when the SDK exposes it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-resume-legacy-'));
  try {
    const state = setupResume(root, 'legacy');
    state.enqueue('legacy run');
    await state.queue.resumeIdle();
    assert.equal(state.runs.length, 1);
    assert.equal(state.runs[0].kind, 'legacy');
    assert.deepEqual(state.runs[0].messages.map(rawOf), ['legacy run']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('resuming a paused queue restores a failed startup for confirmation without duplicating later messages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-resume-failed-'));
  try {
    const { queue, session, enqueue } = setupResume(root, 'trigger');
    const mutate = action => queue.mutate({ action, expectedVersion: queue.snapshot().version, requestId: 'request-' + action });
    mutate('pause');
    enqueue('blocked at startup');
    enqueue('next');
    mutate('resume');
    session._startRun = async () => { throw new Error('prepare failed'); };
    await assert.rejects(queue.resumeIdle(), /prepare failed/);
    assert.deepEqual(queue.snapshot().items.map(item => [item.text, item.state]), [['blocked at startup', 'recovered'], ['next', 'accepted']]);
    assert.deepEqual(session.agent.followUpQueue.messages.map(rawOf), ['next']);
    const { items, version } = queue.snapshot();
    queue.mutate({ action: 'confirm', expectedVersion: version, requestId: 'confirm-startup', id: items[0].id });
    assert.deepEqual(session.agent.followUpQueue.messages.map(rawOf), ['blocked at startup', 'next']);
  } finally { rmSync(root, { recursive: true }); }
});

test('resumeIdle starts a custom run and refuses engines with no resume protocol', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-resume-custom-'));
  try {
    const state = setupResume(root, 'trigger');
    const custom = { role: 'custom', customType: 'note', content: [{ type: 'text', text: 'note' }], timestamp: 1 };
    state.session.agent.followUpQueue.enqueue(custom);
    await state.queue.resumeIdle();
    assert.deepEqual(state.runs[0].trigger, { messageType: 'custom', message: custom });
    assert.throws(() => setupResume(root, 'none'), /Pi SDK 队列显示协议不兼容/);
  } finally { rmSync(root, { recursive: true, maxRetries: 3 }); }
});
