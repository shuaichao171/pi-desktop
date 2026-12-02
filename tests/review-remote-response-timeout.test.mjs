import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchEnvironmentDescriptor, pairWithDesktop, RemoteConnectionClient } from '../packages/shared/src/remoteClient.ts';

const descriptor = { environmentId: 'desktop', protocolVersion: 1, directEndpoints: [] };
const response = (body) => ({ ok: true, status: 200, json: async () => body });

function stalledBody(signal) {
  return {
    ok: true, status: 200,
    json: () => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Body aborted')), { once: true });
    }),
  };
}

test('the environment probe deadline includes a stalled response body', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  const probe = fetchEnvironmentDescriptor({ fetch: async (_, init) => {
    signal = init.signal;
    return stalledBody(signal);
  } }, 'https://desktop.test', 100);
  const rejected = assert.rejects(probe, /Body aborted/);
  await new Promise(setImmediate);
  t.mock.timers.tick(100);
  assert.equal(signal.aborted, true);
  await rejected;
});

test('pairing cannot hang after receiving only response headers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  const pairing = pairWithDesktop({
    transport: { fetch: async (url, init) => {
      if (!url.endsWith('/api/auth/pair')) return response(descriptor);
      signal = init.signal;
      return stalledBody(signal);
    } },
    pairingUrlOrAddress: 'https://desktop.test', code: '123456', clientLabel: 'test', deviceType: 'phone', os: 'android',
  });
  const rejected = assert.rejects(pairing, /Body aborted/);
  await new Promise(setImmediate);
  t.mock.timers.tick(10_000);
  assert.equal(signal.aborted, true);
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
