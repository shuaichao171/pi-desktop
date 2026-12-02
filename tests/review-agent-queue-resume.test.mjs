import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttachmentStore } from '../packages/agent/src/attachmentStore.ts';
import { DurableInputQueue } from '../packages/agent/src/inputQueue.ts';

class Queue {
  messages = [];
  enqueue(message) { this.messages.push(message); }
  peek() { return this.messages.slice(); }
  drain() { return this.messages.splice(0); }
  clear() { this.messages = []; }
  hasItems() { return this.messages.length > 0; }
}

test('trigger resume acknowledges the rebuilt first message and leaves the rest visible and editable', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-review-resume-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let queue;
  const session = {
    isIdle: true, agent: { steeringQueue: new Queue(), followUpQueue: new Queue() },
    _steeringMessages: [], _followUpMessages: [], _emitQueueUpdate() {},
    async _startRun(trigger) {
      await Promise.resolve();
      const rebuilt = { role: 'user', content: [{ type: 'text', text: trigger.prompt }] };
      assert.equal(queue.describeInput(rebuilt)?.id, first.id);
      queue.consumed(rebuilt);
      assert.equal(queue.describeInput({ role: 'user', content: 'unrelated' }), undefined);
    },
  };
  const create = () => new DurableInputQueue(session, { cwd: root, sessionPath: null }, join(root, 'queue'), new AttachmentStore(join(root, 'attachments')), {
    currentInput: () => undefined, preview: message => ({ text: message.content[0].text, attachments: [] }), changed() {}, resume() {}, error() {},
  });
  queue = create();
  for (const text of ['first', 'second']) session.agent.followUpQueue.enqueue({ role: 'user', content: [{ type: 'text', text }] });
  const [first, second] = queue.snapshot().items;
  await queue.resumeIdle();
  assert.equal(queue.receipt(first.id).state, 'consumed');
  assert.deepEqual(queue.snapshot().items.map(item => [item.id, item.state]), [[second.id, 'accepted']]);
  queue.mutate({ requestId: 'edit-second', expectedVersion: queue.snapshot().version, id: second.id, action: 'edit', text: 'updated' });
  assert.equal(session.agent.followUpQueue.messages[0].content[0].text, 'updated');
  queue.dispose();
  const restarted = create();
  assert.equal(restarted.receipt(first.id).state, 'consumed');
  assert.deepEqual(restarted.snapshot().items.map(item => item.id), [second.id]);
  restarted.dispose();
});
