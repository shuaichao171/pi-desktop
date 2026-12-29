import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { AcpConnection } from '../packages/agent/src/acp/connection.ts';

function connection(overrides = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill() { this.emit('close', 1, null); return true; },
  });
  const exits = [];
  const notifications = [];
  const client = new AcpConnection(child, {
    command: 'fixture', args: [], cwd: process.cwd(),
    onNotification: (method, params) => notifications.push({ method, params }),
    onRequest: async () => null,
    onExit: detail => exits.push(detail),
    ...overrides,
  });
  return { child, client, exits, notifications };
}

test('ACP drains final stdout frames after process exit before settling the connection', async () => {
  const { child, client, exits, notifications } = connection();
  const result = client.request('session/prompt', { sessionId: 'session' });
  // Node may emit exit while data is still buffered in the stdio pipes.
  child.emit('exit', 0, null);
  child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }) + '\n');
  child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { final: true } }) + '\n');
  child.emit('close', 0, null);
  assert.deepEqual(await result, { stopReason: 'end_turn' });
  await setImmediate();
  assert.deepEqual(notifications, [{ method: 'session/update', params: { final: true } }]);
  assert.equal(exits.length, 1);
  assert.equal(client.alive, false);
});

test('ACP includes stderr received between exit and close in rejected requests', async () => {
  const { child, client, exits } = connection();
  const rejected = assert.rejects(client.request('session/prompt', {}), /final diagnostic/);
  child.emit('exit', 3, null);
  child.stderr.write('final diagnostic\n');
  child.emit('close', 3, null);
  await rejected;
  assert.equal(exits[0].stderr, 'final diagnostic');
});

test('ACP still settles spawn failures when there is no live process', async () => {
  const { child, client, exits } = connection();
  const rejected = assert.rejects(client.request('initialize', {}), /spawn failed/);
  child.emit('error', new Error('spawn failed'));
  child.emit('close', -1, null);
  await rejected;
  assert.equal(exits.length, 1);
  assert.equal(client.alive, false);
});

test('ACP bounds exit draining when a descendant keeps stdio open', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let incomingSignal;
  const { child, client, exits } = connection({
    onRequest: async (_method, _params, signal) => {
      incomingSignal = signal;
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return null;
    },
  });
  const rejected = assert.rejects(client.request('session/prompt', {}), /final diagnostic/);
  child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'incoming', method: 'session/request_permission' }) + '\n');
  child.emit('exit', 3, null);
  child.stderr.write('final diagnostic\n');
  t.mock.timers.tick(999);
  assert.equal(exits.length, 0);
  assert.equal(incomingSignal.aborted, false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(client.alive, false);
  assert.equal(incomingSignal.aborted, true);
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  assert.deepEqual(exits, [{ code: 3, signal: null, stderr: 'final diagnostic', expected: false }]);
  await assert.rejects(client.request('initialize', {}), /进程已退出/);
  child.emit('close', 3, null);
  assert.equal(exits.length, 1);
});

test('ACP exit deadline cannot be postponed by scheduled frame draining', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { child, client, exits, notifications } = connection();
  const completed = client.request('session/new', {});
  const rejected = assert.rejects(client.request('session/prompt', {}), /进程已退出/);
  child.emit('exit', 0, null);
  child.stdout.write([
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { sessionId: 'session' } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { final: true } }),
    '',
  ].join('\n'));
  t.mock.timers.tick(1000);
  assert.equal(exits.length, 1);
  assert.equal(client.alive, false);
  assert.deepEqual(await completed, { sessionId: 'session' });
  await rejected;
  await setImmediate();
  assert.deepEqual(notifications, []);
});

test('unencodable requests and synchronous write failures release pending calls and abort listeners', async t => {
  const { child, client } = connection();
  t.after(() => child.emit('close', 0, null));
  const circular = {};
  circular.self = circular;
  const controllers = Array.from({ length: 256 }, () => new AbortController());
  const requests = controllers.map(({ signal }, i) =>
    client.request('invalid', i % 2 ? circular : { value: 1n }, { signal }).catch(error => error));
  await setImmediate();
  assert.equal(client.pending.size, 0);
  assert.ok(controllers.every(c => getEventListeners(c.signal, 'abort').length === 0));
  assert.ok((await Promise.all(requests)).every(error => error instanceof Error));
  const write = t.mock.method(child.stdin, 'write', () => { throw new Error('broken input'); });
  const { signal } = new AbortController();
  await assert.rejects(client.request('initialize', {}, { signal }), /broken input/);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  write.mock.restore();
  const valid = client.request('initialize', {});
  child.stdout.write(JSON.stringify({ id: 258, result: 'ok' }) + '\n');
  assert.equal(await valid, 'ok');
});

test('ACP handles broken pipes and a throwing exit listener without trapping callers', async () => {
  const { child, client } = connection({ onExit() { throw new Error('observer already disposed'); } });
  let kills = 0;
  child.kill = () => { kills++; return true; };
  const { signal } = new AbortController();
  const pending = client.request('session/prompt', {}, { signal }).catch(error => error);
  child.stdin.emit('error', new Error('EPIPE'));
  assert.equal(client.pending.size, 0);
  assert.match((await pending).message, /EPIPE/);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.equal(client.alive, false);
  await assert.rejects(client.request('initialize', {}));
  assert.doesNotThrow(() => child.stderr.emit('error', new Error('stderr closed')));
  assert.doesNotThrow(() => child.stdout.emit('error', new Error('stdout closed')));
  assert.doesNotThrow(() => child.emit('close', 1, null));
  await client.close();
  assert.equal(kills, 1);
});

test('closing a connection twice initiates a single shutdown and rejects new requests before exit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { child, client, exits } = connection();
  let kills = 0;
  child.kill = () => { kills++; return true; };
  const request = client.request('initialize', {}).catch(error => error);
  const closing = [client.close(), client.close()];
  assert.equal(kills, 1);
  assert.equal(client.alive, false);
  assert.equal(client.pending.size, 0);
  assert.ok(await request instanceof Error);
  await assert.rejects(client.request('initialize', {}));
  child.emit('close', 0, null);
  await Promise.all(closing);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].expected, true);
});

test('ACP contains malformed errors and callback failures, including unserializable incoming results', async t => {
  const { child, client } = connection({ onRequest(method) {
    if (method === 'sync') throw new Error('sync callback');
    if (method === 'unknown') return Promise.reject({ toString: null });
    return Promise.resolve({ bad: 1n });
  } });
  t.after(() => child.emit('close', 0, null));
  const invalid = client.request('initialize', {}).catch(error => error);
  const valid = client.request('read', {});
  const replies = [];
  child.stdin.on('data', data => replies.push(JSON.parse(data.toString())));
  const frames = [
    { id: 1, error: { code: -32700, message: { toString: null } } },
    { id: 's', method: 'sync' }, { id: 'a', method: 'unknown' }, { id: 'b', method: 'bad result' },
    { id: 2, result: 42 },
  ];
  assert.doesNotThrow(() => child.stdout.write(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n'));
  await setImmediate();
  assert.ok(await invalid instanceof Error);
  assert.equal(await valid, 42);
  const errors = replies.filter(row => row.error);
  assert.deepEqual(errors.map(row => row.id).sort(), ['a', 'b', 's']);
  assert.ok(errors.every(row => typeof row.error.message === 'string'));
  assert.equal(client.incoming.size, 0);
  assert.equal(client.pending.size, 0);
});

test('ACP keeps UTF-8 across fragmented frames and yields during a flood without losing the final response', async () => {
  const { child, client, notifications, exits } = connection();
  const first = client.request('initialize', {});
  const partial = Buffer.from(JSON.stringify({ id: 1, result: '🚀测试'.repeat(8192) }) + '\r\n');
  for (let offset = 0; offset < partial.length; offset += 53) child.stdout.write(partial.subarray(offset, offset + 53));
  assert.equal(await first, '🚀测试'.repeat(8192));
  const batch = Array.from({ length: 6000 }, (_, i) => JSON.stringify({ method: 'update', params: i }));
  const final = client.request('summary', {});
  child.stdout.write(batch.join('\n') + '\n');
  assert.ok(notifications.length < batch.length, 'the caller must get an event loop turn');
  child.stdout.write('{"id":2,"result":"done"}\n');
  child.emit('exit', 0, null);
  child.emit('close', 0, null);
  assert.equal(await final, 'done');
  await setImmediate();
  assert.deepEqual(notifications.map(item => item.params), Array.from({ length: batch.length }, (_, i) => i));
  assert.equal(exits.length, 1);
});

test('a silent ACP handshake eventually releases the worker but a running prompt has no deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const method of ['initialize', 'session/new', 'session/load']) {
    const { client, exits } = connection();
    const result = client.request(method, {}).catch(error => error);
    t.mock.timers.tick(119_999);
    assert.equal(client.pending.size, 1);
    t.mock.timers.tick(1);
    assert.equal(client.pending.size, 0);
    assert.match((await result).message, /超时/);
    assert.equal(exits[0].expected, false);
  }
  const { client, child } = connection();
  const long = client.request('session/prompt', { sessionId: 'parent' });
  client.notify('session/cancel', { sessionId: 'child' });
  t.mock.timers.tick(3_600_000);
  assert.equal(client.pending.size, 1);
  child.stdout.write('{"id":1,"result":"ok"}\n');
  assert.equal(await long, 'ok');
  await client.close();
});

test('an ignored cancellation cannot hold an ACP turn forever and a late timer never closes a new turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { child, client, exits } = connection();
  const params = { sessionId: 'session' };
  const first = client.request('session/prompt', params);
  client.notify('session/cancel', params);
  child.stdout.write('{"id":1,"result":{"stopReason":"cancelled"}}\n');
  assert.equal((await first).stopReason, 'cancelled');
  const second = client.request('session/prompt', params).catch(error => error);
  t.mock.timers.tick(120_000);
  assert.equal(client.alive, true);
  client.notify('session/cancel', params);
  t.mock.timers.tick(9_999);
  client.notify('session/cancel', params);
  t.mock.timers.tick(1);
  assert.equal(client.pending.size, 0);
  assert.match((await second).message, /取消.*超时/);
  assert.equal(exits.length, 1);
});

test('a prompt cancellation releases a missing steering acknowledgement without touching a different session', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { child, client } = connection();
  const controller = new AbortController();
  const initial = client.request('session/prompt', { sessionId: 'root' });
  let committed = 0;
  const steer = client.request('_session/steering', { sessionId: 'root' }, {
    signal: controller.signal, onResult: () => { committed++; },
  }).catch(error => error);
  const other = client.request('_session/steering', { sessionId: 'other' });
  client.notify('session/cancel', { sessionId: 'root' });
  child.stdout.write('{"id":1,"result":{"stopReason":"cancelled"}}\n');
  assert.equal((await initial).stopReason, 'cancelled');
  assert.equal(client.pending.size, 1);
  assert.match((await steer).message, /已取消/);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  child.stdout.write('{"id":2,"result":{"outcome":"injected"}}\n{"id":3,"result":"ok"}\n');
  assert.equal(await other, 'ok');
  assert.equal(committed, 0);
  t.mock.timers.tick(240_000);
  assert.equal(client.alive, true);
  await client.close();
});

test('lost steering and settings acknowledgements expire without interrupting the running prompt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { child, client } = connection();
  const running = client.request('session/prompt', { sessionId: 'main' });
  const signal = new AbortController().signal;
  const stalled = ['session/set_model', 'session/set_mode', 'session/set_config_option', '_session/steering']
    .map(method => client.request(method, { sessionId: 'main' }, { signal }).catch(error => error));
  t.mock.timers.tick(120_000);
  assert.equal(client.pending.size, 1);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.ok((await Promise.all(stalled)).every(error => /超时/.test(error.message)));
  assert.equal(client.alive, true);
  child.stdout.write('{"id":1,"result":"done"}\n');
  assert.equal(await running, 'done');
  await client.close();
});

test('idle handshakes allow an outstanding permission question and release the timer when answered', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answer = Promise.withResolvers();
  const { client, child } = connection({ onRequest: () => answer.promise });
  const handshake = client.request('session/new', {});
  child.stdout.write('{"id":"p","method":"session/request_permission"}\n');
  t.mock.timers.tick(240_000);
  assert.equal(client.pending.size, 1);
  answer.resolve({ approved: true });
  await setImmediate();
  child.stdout.write('{"id":1,"result":{"sessionId":"ok"}}\n');
  assert.equal((await handshake).sessionId, 'ok');
  t.mock.timers.tick(240_000);
  assert.equal(client.alive, true);
  await client.close();
});

test('a withdrawn unanswered dialog releases its id, and its late completion cannot answer a replacement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answers = [];
  const { child, client } = connection({ onRequest(_method, _params, signal) {
    const answer = Promise.withResolvers();
    answers.push({ ...answer, signal });
    return answer.promise;
  } });
  const question = '{"id":"p","method":"session/request_permission"}\n';
  const cancel = '{"method":"$/cancel_request","params":{"requestId":"p"}}\n';
  child.stdout.write(question + cancel);
  assert.equal(answers[0].signal.aborted, true);
  t.mock.timers.tick(9999);
  child.stdout.write(cancel);
  t.mock.timers.tick(1);
  assert.equal(client.incoming.size, 0);
  assert.equal(JSON.parse(child.stdin.read()).error.code, -32800);
  child.stdout.write(question);
  answers[0].resolve('stale');
  await setImmediate();
  assert.equal(child.stdin.read(), null);
  assert.equal(client.incoming.size, 1);
  answers[1].resolve('fresh');
  await setImmediate();
  assert.equal(JSON.parse(child.stdin.read()).result, 'fresh');
  assert.equal(client.incoming.size, 0);
  await client.close();
});

test('a session replay with continuing progress may outlive the handshake deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { child, client } = connection();
  const result = client.request('session/load', { sessionId: 's' }).catch(error => error);
  for (let i = 0; i < 5; i++) {
    child.stdout.write('{"method":"session/update","params":{"sessionId":"s"}}\n');
    t.mock.timers.tick(120_000);
    assert.equal(client.alive, true);
  }
  t.mock.timers.tick(120_000);
  assert.match((await result).message, /初始化.*超时/);
  assert.equal(client.pending.size, 0);
});

test('idle output backpressure also bounds required replies to agent questions', async () => {
  const { child, client } = connection();
  Object.defineProperty(child.stdin, 'writableLength', { configurable: true, value: 32 * 1024 * 1024 });
  child.stdout.write('{"id":1,"method":"session/request_permission"}\n');
  await setImmediate();
  assert.equal(client.alive, false);
  assert.equal(client.incoming.size, 0);
  await client.close();
});

test('ACP backpressure rejects new work without retaining handlers while preserving existing calls', async () => {
  const { client, child } = connection();
  const first = client.request('initialize', {});
  Object.defineProperty(child.stdin, 'writableLength', { configurable: true, value: 32 * 1024 * 1024 });
  const { signal } = new AbortController();
  await assert.rejects(client.request('queued', {}, { signal }), /队列/);
  assert.equal(client.pending.size, 1);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  delete child.stdin.writableLength;
  child.stdout.write('{"id":1,"result":"ok"}\n');
  assert.equal(await first, 'ok');
  await client.close();
});
