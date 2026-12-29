import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requestReadingAnalysis } from '../packages/ui/src/readingWorkerPool.ts';
import { createWorkerTaskPool } from '../packages/ui/src/workerTaskPool.ts';

test('a zero-length worker queue runs idle jobs and immediately falls back when busy', () => {
  const worker = { postMessage(input) { this.input = input; }, terminate() {} };
  const options = { limit: 1, queueLimit: 0, timeoutMs: 1000, create: () => worker, fallback: input => 'fallback ' + input };
  for (const limit of [0, -1, 0.5, Infinity]) assert.throws(() => createWorkerTaskPool({ ...options, limit }), RangeError);
  for (const queueLimit of [-1, NaN, 1.5]) assert.throws(() => createWorkerTaskPool({ ...options, queueLimit }), RangeError);
  const pool = createWorkerTaskPool(options);
  const received = [];
  const cancel = pool.request('first', result => received.push(result));
  pool.request('second', result => received.push(result));
  assert.equal(worker.input, 'first');
  assert.deepEqual(received, ['fallback second']);
  cancel();
});

test('a failed replacement worker still delivers every queued fallback after cancellation', () => {
  let created = false;
  const pool = createWorkerTaskPool({
    limit: 1, timeoutMs: 10_000, fallback: value => value,
    create() {
      if (created) throw new Error('worker unavailable');
      created = true;
      return { postMessage() {}, terminate() {} };
    },
  });
  const received = [];
  const cancel = pool.request('cancelled', value => received.push(value));
  pool.request('broken', () => { throw new Error('consumer failed'); });
  pool.request('last', value => received.push(value));
  assert.throws(cancel, /consumer failed/);
  assert.deepEqual(received, ['last']);
});

for (const failure of ['error', 'timeout', 'messageerror']) test(`a worker ${failure} cannot strand queued reads when its fallback consumer throws`, t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const workers = [], received = [];
  const pool = createWorkerTaskPool({
    limit: 1, timeoutMs: 20, fallback: input => input,
    create() {
      const worker = { postMessage(input) { this.input = input; }, terminate() { this.closed = true; } };
      workers.push(worker);
      return worker;
    },
  });
  pool.request('first', () => { throw new Error('consumer failed'); });
  pool.request('second', result => received.push(result));
  assert.throws(() => {
    if (failure === 'timeout') t.mock.timers.tick(20);
    else workers[0][`on${failure}`]?.();
  }, /consumer failed/);
  assert.equal(workers[0].closed, true);
  assert.equal(workers[1]?.input, 'second');
  workers[0].onmessage({ data: 'obsolete' });
  workers[1].onmessage({ data: 'ready' });
  assert.deepEqual(received, ['ready']);
});

test('background reader caps workers, cancels stale work, reuses workers and falls back on failure', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previous = globalThis.Worker;
  const workers = [];
  class FakeWorker {
    constructor() { this.inputs = []; this.terminated = false; workers.push(this); }
    postMessage(value) { this.inputs.push(value); }
    terminate() { this.terminated = true; }
    complete(value) { this.onmessage({ data: value }); }
  }
  globalThis.Worker = FakeWorker;
  t.after(() => { t.mock.timers.tick(30_000); globalThis.Worker = previous; });
  const received = [];
  const enqueue = text => requestReadingAnalysis({ text, path: 'a.ts', mode: 'text' }, value => received.push({ text, value }));
  const cancelA = enqueue('A'); enqueue('B'); enqueue('C');
  assert.equal(workers.length, 2);
  assert.deepEqual(workers.map(worker => worker.inputs[0].text), ['A', 'B']);
  cancelA();
  assert.equal(workers[0].terminated, true);
  assert.equal(workers[2].inputs[0].text, 'C');
  workers[0].complete({ html: ['stale'], words: {} });
  assert.equal(received.length, 0);
  workers[1].complete({ html: ['B'], words: {} });
  enqueue('D');
  assert.equal(workers.length, 3);
  assert.equal(workers[1].inputs.at(-1).text, 'D');
  workers[1].onerror();
  assert.deepEqual(received.at(-1), { text: 'D', value: { html: [], words: {} } });
  workers[2].complete({ html: ['C'], words: {} });
  t.mock.timers.tick(5001);
  assert.equal(workers.every(worker => worker.terminated), true);
});
