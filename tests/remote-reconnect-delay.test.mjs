import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RemoteConnectionClient } from '../packages/shared/src/remoteClient.ts';

const flush = () => new Promise(setImmediate);

async function offlineClient(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000 });
  const delays = [];
  const timeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    delays.push(delay);
    return timeout(callback, delay, ...args);
  });
  let requests = 0;
  const client = new RemoteConnectionClient({
    async fetch() { requests++; throw new Error('Network unavailable'); },
    createWebSocket() { assert.fail('A failed descriptor request cannot open a socket'); },
  });
  t.after(() => client.disconnect());
  client.connect({ environmentId: 'delay-test', sessionId: 'test-session', accessToken: 'test-token',
    routes: [{ id: 'relay', kind: 'relay', httpBaseUrl: 'https://delay.test', wsBaseUrl: 'wss://delay.test' }] });
  await flush();
  return { client, delays, requests: () => requests };
}

for (const [random, expected] of [[0, 2_600], [0.5, 3_300], [1, 4_000]]) {
  test(`normal retry jitter is preserved for random=${random}`, async (t) => {
    t.mock.method(Math, 'random', () => random);
    const h = await offlineClient(t);
    assert.equal(h.delays.at(-1), expected);
    t.mock.timers.tick(expected - 1);
    await flush();
    assert.equal(h.requests(), 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(h.requests(), 2);
  });
}

for (const random of [1e23, -1e23, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
  test(`invalid random input ${String(random)} falls back to a bounded retry`, async (t) => {
    t.mock.method(Math, 'random', () => random);
    const h = await offlineClient(t);
    assert.equal(h.delays.at(-1), 4_000);
    t.mock.timers.tick(3_999);
    await flush();
    assert.equal(h.requests(), 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(h.requests(), 2);
    assert.equal(h.delays.at(-1), 8_000);
  });
}

for (const rounded of [2.1048116819508704e22, Number.NaN, Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY, -1, 0, 1.5, 2_000, 4_001]) {
  test(`invalid final rounded delay ${String(rounded)} never reaches the native timer`, async (t) => {
    t.mock.method(Math, 'random', () => 0.5);
    t.mock.method(Math, 'round', () => rounded);
    const h = await offlineClient(t);
    assert.equal(h.delays.at(-1), 4_000);
    t.mock.timers.tick(3_999);
    await flush();
    assert.equal(h.requests(), 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(h.requests(), 2);
    assert.equal(h.delays.at(-1), 8_000);
  });
}

test('a runtime with invalid rounded delays keeps bounded backoff for two minutes', async (t) => {
  t.mock.method(Math, 'round', () => 1.8454330883170685e23);
  const h = await offlineClient(t);
  for (let second = 0; second < 120; second++) {
    t.mock.timers.tick(1_000);
    await flush();
  }
  assert.equal(h.requests(), 7);
  assert.equal(h.client.getState().attempt, 8);
  assert.equal(h.delays.at(-1), 30_000);
});

test('network recovery still accelerates a safe pending retry without duplicating the attempt', async (t) => {
  t.mock.method(Math, 'round', () => Number.NaN);
  const h = await offlineClient(t);
  await Promise.all([h.client.probeOrReconnect(), h.client.probeOrReconnect()]);
  await flush();
  assert.equal(h.requests(), 2);
  assert.equal(h.delays.at(-1), 8_000);
  t.mock.timers.tick(4_000);
  await flush();
  assert.equal(h.requests(), 2, 'the superseded timer remains cancelled');
  h.client.disconnect();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(h.requests(), 2, 'explicit disconnect cancels the retry');
});
