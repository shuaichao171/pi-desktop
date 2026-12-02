import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { AcpConnection } from '../packages/agent/src/acp/connection.ts';

function connection() {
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
