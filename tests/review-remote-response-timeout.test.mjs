import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchEnvironmentDescriptor, pairWithDesktop, RemoteConnectionClient } from '../packages/shared/src/remoteClient.ts';

const descriptor = { environmentId: 'desktop', protocolVersion: 1, directEndpoints: [] };
const response = (body) => ({ ok: true, status: 200, json: async () => body });

function stalledBody(signal, onAbort) {
  return {
    ok: true, status: 200,
    json: () => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { onAbort?.(); reject(new Error('Body aborted')); }, { once: true });
    }),
  };
}

test('the environment probe deadline includes a stalled response body', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  let bodyAborted = false;
  const probe = fetchEnvironmentDescriptor({ fetch: async (_, init) => {
    signal = init.signal;
    return stalledBody(signal, () => { bodyAborted = true; });
  } }, 'https://desktop.test', 100);
  // The deadline rejects the caller itself; the fetch implementation only has to see the abort.
  const rejected = assert.rejects(probe, /cancelled or timed out/);
  await new Promise(setImmediate);
  t.mock.timers.tick(100);
  assert.equal(signal.aborted, true);
  assert.equal(bodyAborted, true, 'the deadline must abort the stalled body, not just the caller');
  await rejected;
});

test('pairing cannot hang after receiving only response headers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  let bodyAborted = false;
  const pairing = pairWithDesktop({
    transport: { fetch: async (url, init) => {
      if (!url.endsWith('/api/auth/pair')) return response(descriptor);
      signal = init.signal;
      return stalledBody(signal, () => { bodyAborted = true; });
    } },
    pairingUrlOrAddress: 'https://desktop.test', code: '123456', clientLabel: 'test', deviceType: 'phone', os: 'android',
  });
  const rejected = assert.rejects(pairing, /cancelled or timed out/);
  await new Promise(setImmediate);
  t.mock.timers.tick(10_000);
  assert.equal(signal.aborted, true);
  assert.equal(bodyAborted, true, 'the deadline must abort the stalled body, not just the caller');
  await rejected;
});

test('a stalled ticket body falls back to the next route', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let signal;
  let socket;
  const client = new RemoteConnectionClient({
    fetch: async (url, init) => {
      if (!url.endsWith('/websocket-ticket')) return response(descriptor);
      if (url.startsWith('https://a.test')) {
        signal = init.signal;
        return stalledBody(signal);
      }
      return response({ ticket: 'ticket' });
    },
    createWebSocket() { return socket = { readyState: 1, send() {}, close() {} }; },
  });
  t.after(() => client.disconnect());
  client.connect({
    environmentId: 'desktop', accessToken: 'test-token', role: 'full', scopes: [], pairedOverHttps: true,
    routes: ['a', 'b'].map((name) => ({ id: name, kind: 'custom', learned: false, httpBaseUrl: `https://${name}.test`, wsBaseUrl: `wss://${name}.test` })),
  });
  await new Promise(setImmediate);
  t.mock.timers.tick(8_000);
  assert.equal(signal.aborted, true);
  await new Promise(setImmediate);
  assert.ok(socket, 'the fallback route must reach its WebSocket handshake');
  socket.onmessage({ data: JSON.stringify({ type: 'hello', environmentId: 'desktop', descriptor, role: 'full', scopes: [], snapshot: { sequence: 0 } }) });
  assert.equal(client.getState().activeRoute.id, 'b');
});
