import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { AcpConnection } from '../packages/agent/src/acp/connection.ts';

function connection(overrides = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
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
