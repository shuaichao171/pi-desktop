import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyRemoteAgentEvent, RemoteConnectionClient } from '../packages/shared/src/remoteClient.ts';
import { RemoteStandbyConnection } from '../packages/shared/src/remoteStandby.ts';

const flush = () => new Promise(setImmediate);
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const route = (kind) => ({
  id: kind, kind, label: kind, learned: false,
  httpBaseUrl: `https://${kind}.example.com`, wsBaseUrl: `wss://${kind}.example.com`,
  [kind === 'relay' ? 'relay' : 'webRtc']: kind === 'relay'
    ? { url: 'wss://relay.example.com/relay', room: '1'.repeat(32), key: '2'.repeat(64), hostPublicKey: '3'.repeat(64) }
    : { signalingUrl: 'wss://signal.example.com/webrtc', room: '4'.repeat(32), key: '5'.repeat(64), hostPublicKey: '6'.repeat(64) },
});

async function harness(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000 });
  const descriptor = { environmentId: 'env-hybrid', label: 'Desktop', protocolVersion: 1, directEndpoints: [],
    capabilities: options.legacy ? {} : { transportHandoff: 'standby-v1' } };
  const snapshot = { sequence: 0, status: options.busy ? 'busy' : 'idle', marker: 'initial', ...options.snapshot };
  const env = { environmentId: descriptor.environmentId, sessionId: 'session-phone', accessToken: 'session-token',
    role: 'full', scopes: ['chat:read', 'chat:operate'], pairedOverHttps: true, routes: [route('webrtc'), route('relay')] };
  const states = [];
  const hellos = [];
  const handoffs = [];
  const events = [];
  const pendingDialogs = [];
  const instances = [];
  const hello = (id) => ({ type: 'hello', environmentId: env.environmentId, sessionId: env.sessionId,
    descriptor, snapshot: { ...snapshot }, role: env.role, scopes: env.scopes, pendingDialogs: [...pendingDialogs],
    ...(id ? { handoffId: id } : {}) });
  const transport = {
    fetch() { throw new Error('All requests must use the private route transport'); },
    createWebSocket() { throw new Error('All sockets must use the private route transport'); },
    forRoute(selected) {
      const instance = { route: selected, requests: [], socket: null, disposed: 0, deliveryMode: 'active', activationGate: null,
        async fetch(url, init) {
          instance.requests.push({ url, init });
          if (url.includes('/.well-known/')) {
            if (selected.kind === 'webrtc' && options.rtcDescriptor) return response(await options.rtcDescriptor.promise);
            if (selected.kind === 'webrtc' && options.rtcDescriptorError) throw new Error('Candidate unreachable');
            return response(selected.kind === 'webrtc' && options.wrongDescriptor
              ? { ...descriptor, environmentId: 'other-desktop' } : descriptor);
          }
          assert.ok(url.endsWith('/api/auth/websocket-ticket'));
          assert.equal(init.headers.authorization, 'Bearer session-token');
          const preferences = init.body ? JSON.parse(init.body) : {};
          instance.deliveryMode = preferences.deliveryMode === 'standby-v1' ? 'standby' : 'active';
          return response({ ticket: `ticket-${instances.indexOf(instance)}` });
        },
        createWebSocket() {
          const owner = this;
          const socket = { readyState: 1, onmessage: null, onopen: null, onclose: null, onerror: null,
            webRtcPath: selected.kind === 'webrtc' ? (options.path ?? 'direct') : undefined,
            sent: [], closes: [], mode: owner.deliveryMode,
            receive(message) { this.onmessage?.({ data: JSON.stringify(message) }); },
            send(raw) {
              assert.equal(this.readyState, 1, 'closed sockets cannot send');
              const message = JSON.parse(raw);
              this.sent.push(message);
              if (message.type === 'ping') {
                if (!this.dropPings) {
                  const pong = () => this.receive({ type: 'pong', ts: message.ts });
                  if (this.pingDelay) setTimeout(pong, this.pingDelay);
                  else queueMicrotask(pong);
                }
              } else if (message.type === 'delivery') {
                this.mode = message.mode;
                const answer = () => this.receive(message.mode === 'standby'
                  ? { type: 'standby', id: message.id, environmentId: env.environmentId, sessionId: env.sessionId }
                  : hello(message.id));
                if (message.mode === 'active' && owner.activationGate) void owner.activationGate.promise.then(answer);
                else if (message.mode === 'standby' && owner.standbyGate) void owner.standbyGate.promise.then(answer);
                else queueMicrotask(answer);
              }
            },
            close(code, reason) { this.closes.push({ code, reason }); this.readyState = 3; },
            fail(code = 1006, reason = 'Transport lost') { this.readyState = 3; this.onclose?.({ code, reason }); },
          };
          owner.socket = socket;
          queueMicrotask(() => socket.receive(owner.deliveryMode === 'standby'
            ? { type: 'standby', environmentId: options.wrongStandbyEnvironment ? 'other-desktop' : env.environmentId,
              sessionId: options.wrongStandbySession ? 'other-session' : env.sessionId }
            : hello()));
          return socket;
        },
        dispose() { this.disposed++; },
      };
      instances.push(instance);
      return instance;
    },
  };
  const client = new RemoteConnectionClient(transport, { onStateChange: (state) => states.push(state),
    onHello: (message) => { hellos.push(message); options.onHello?.(message); },
    onHandoff: (message) => { handoffs.push(message); options.onHandoff?.(message); },
    onEvent: (event) => { events.push(event); options.onEvent?.(event); } },
  { handoffDelayMs: 10, handoffStabilityMs: 10, heartbeatIntervalMs: options.heartbeatIntervalMs ?? 10_000,
    betterRouteCheckIntervalMs: 60_000 });
  t.after(() => client.disconnect());
  client.connect(env);
  await flush();
  assert.equal(client.getState().phase, 'connected', client.getState().error ?? 'initial connection');
  assert.equal(client.getState().activeRoute.kind, 'relay');
  const h = { client, env, descriptor, snapshot, states, hellos, handoffs, events, instances, pendingDialogs,
    get relay() { return instances.find((item) => item.route.kind === 'relay'); },
    get rtc() { return instances.find((item) => item.route.kind === 'webrtc'); },
    async tick(ms = 10) { t.mock.timers.tick(ms); await flush(); },
    async promote() { await this.tick(); await this.tick(); assert.equal(client.getState().activeRoute.kind, 'webrtc'); },
    event(socket, event, sequence = snapshot.sequence + 1) {
      snapshot.sequence = sequence;
      if (event.type === 'status') snapshot.status = event.status;
      socket.receive({ type: 'event', channel: 'agent-event', payload: { sequence, event } });
    },
    reply(socket, result = { ok: true }) {
      const request = socket.sent.filter((message) => message.type === 'rpc').at(-1);
      assert.ok(request);
      socket.receive({ type: 'rpc-result', id: request.id, ok: true, result });
    },
  };
  return h;
}

test('hybrid connect becomes usable on WSS before preparing P2P, then changes route without reconnecting', async (t) => {
  const h = await harness(t);
  assert.deepEqual(h.instances.map((item) => item.route.kind), ['relay']);
  const connectedAt = h.states.length;
  await h.tick();
  assert.equal(h.rtc.socket.mode, 'standby');
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.hellos.length, 1, 'standby receives no application snapshot');
  assert.equal(JSON.parse(h.rtc.requests.at(-1).init.body).deliveryMode, 'standby-v1');
  assert.ok(h.rtc.socket.sent.every((message) => message.type === 'ping'));
  await h.tick();
  assert.equal(h.client.getState().activeRoute.kind, 'webrtc');
  assert.equal(h.client.getState().activeRoute.label, 'WebRTC · P2P');
  assert.equal(h.relay.socket.mode, 'standby');
  assert.equal(h.relay.socket.readyState, 1, 'the old relay remains authenticated as a backup');
  assert.ok(h.states.slice(connectedAt).every((state) => state.phase === 'connected'));
  assert.equal(h.hellos.length, 1, 'proactive handoff preserves the current UI and its already-loaded reading history');
});

test('a promoted route and its standby are each disposed exactly once', async t => {
  const h = await harness(t);
  await h.promote();
  h.client.disconnect();
  h.client.disconnect();
  for (const item of [h.rtc, h.relay]) {
    assert.equal(item.disposed, 1);
    assert.equal(item.socket.closes.length, 1);
  }
});

test('busy streaming and an outstanding RPC each postpone P2P promotion without cancelling work', async (t) => {
  const h = await harness(t, { busy: true });
  await h.tick();
  await h.tick();
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.rtc.socket.sent.some((message) => message.type === 'delivery'), false);
  h.event(h.relay.socket, { type: 'status', status: 'idle' });
  const rpc = h.client.call('agent.prompt', { text: 'Do this once' });
  await h.tick(1_000);
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.rtc.socket.sent.some((message) => message.type === 'rpc'), false);
  h.reply(h.relay.socket);
  assert.deepEqual(await rpc, { ok: true });
  await h.tick(1_000);
  assert.equal(h.client.getState().activeRoute.kind, 'webrtc');
  assert.equal(h.relay.socket.sent.filter((message) => message.type === 'rpc').length, 1);
});

test('a new RPC during activation cancels that handoff and stays on the working WSS socket', async (t) => {
  const h = await harness(t);
  await h.tick();
  h.rtc.activationGate = deferred();
  await h.tick();
  assert.equal(h.rtc.socket.sent.at(-1).mode, 'active');
  const rpc = h.client.call('agent.prompt', { text: 'Racing user command' });
  h.rtc.activationGate.resolve();
  await flush();
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.rtc.socket.mode, 'standby');
  assert.equal(h.relay.socket.readyState, 1);
  h.reply(h.relay.socket);
  await rpc;
});

test('events received during candidate activation are committed once after its snapshot', async (t) => {
  const h = await harness(t);
  await h.tick();
  h.rtc.activationGate = deferred();
  await h.tick();
  for (const sequence of [0, 1, 1]) h.rtc.socket.receive({ type: 'event', channel: 'agent-event',
    payload: { sequence, event: { type: 'status', status: 'idle' } } });
  assert.equal(h.events.length, 0, 'candidate events cannot reach the live view before commit');
  h.rtc.activationGate.resolve();
  await flush();
  assert.equal(h.client.getState().activeRoute.kind, 'webrtc');
  assert.equal(h.hellos.length, 1, 'equal-sequence promotion does not replace the UI snapshot');
  assert.deepEqual(h.events.map((event) => event.payload.sequence), [1]);
});

test('a candidate snapshot ahead of the live stream waits on WSS until both sequences agree', async (t) => {
  const h = await harness(t);
  h.snapshot.sequence = 1;
  await h.tick();
  await h.tick();
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.rtc.socket.mode, 'standby');
  assert.equal(h.hellos.length, 1, 'a newer recent-history snapshot cannot overwrite the current reading view');
  h.event(h.relay.socket, { type: 'status', status: 'idle' }, 1);
  await h.tick(1_000);
  assert.equal(h.client.getState().activeRoute.kind, 'webrtc');
  assert.equal(h.hellos.length, 1);
  assert.deepEqual(h.events.map((event) => event.payload.sequence), [1]);
});

test('new live stream activity cancels a pending activation and discards its buffered events', async (t) => {
  const h = await harness(t);
  await h.tick();
  h.rtc.activationGate = deferred();
  await h.tick();
  h.rtc.socket.receive({ type: 'event', channel: 'agent-event', payload: { sequence: 2,
    event: { type: 'status', status: 'idle' } } });
  h.event(h.relay.socket, { type: 'assistant-delta', text: 'Streaming on the live connection' }, 1);
  h.rtc.activationGate.resolve();
  await flush();
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.rtc.socket.mode, 'standby');
  assert.deepEqual(h.events.map((event) => event.payload.sequence), [1]);
});

test('a direct path with materially worse RTT is discarded while WSS stays active', async (t) => {
  const h = await harness(t);
  await h.tick();
  h.rtc.socket.pingDelay = 150;
  await h.tick();
  await h.tick(150);
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.client.getState().phase, 'connected');
  assert.equal(h.rtc.socket.readyState, 3);
  assert.equal(h.rtc.socket.sent.some((message) => message.type === 'delivery'), false);
});

for (const path of ['relay', 'unknown']) {
  test(`a ${path} ICE path cannot replace a working WSS connection`, async (t) => {
    const h = await harness(t, { path });
    await h.tick();
    await h.tick();
    assert.equal(h.client.getState().activeRoute.kind, 'relay');
    assert.equal(h.client.getState().phase, 'connected');
    assert.equal(h.rtc.socket.sent.some((message) => message.type === 'delivery' && message.mode === 'active'), false);
    assert.equal(h.rtc.socket.readyState, 3);
    assert.equal(h.rtc.disposed, 1);
  });
}

test('standby WSS carries no business requests and unsolicited backup events cannot change live state', async (t) => {
  const h = await harness(t);
  await h.promote();
  const eventCount = h.events.length;
  h.relay.socket.receive({ type: 'event', channel: 'agent-event', payload: { sequence: 999,
    event: { type: 'status', status: 'busy' } } });
  assert.equal(h.events.length, eventCount);
  const rpc = h.client.call('agent.prompt', { text: 'Only P2P carries this' });
  assert.equal(h.relay.socket.sent.some((message) => message.type === 'rpc'), false);
  assert.equal(h.rtc.socket.sent.filter((message) => message.type === 'rpc').length, 1);
  h.reply(h.rtc.socket);
  await rpc;
  assert.equal(h.client.getState().activeRoute.kind, 'webrtc');
});

test('P2P failure activates the warm WSS backup with a fresh snapshot and never replays an uncertain command', async (t) => {
  const h = await harness(t);
  await h.promote();
  const pending = h.client.call('agent.prompt', { text: 'One possibly completed command' });
  const rejected = assert.rejects(pending, /outcome may be unknown.*Not retried/);
  h.snapshot.sequence = 12;
  h.snapshot.marker = 'latest-server-snapshot';
  h.snapshot.status = 'busy';
  h.rtc.socket.fail();
  await flush();
  await rejected;
  assert.equal(h.client.getState().phase, 'connected');
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.hellos.at(-1).snapshot.marker, 'latest-server-snapshot');
  assert.equal(h.hellos.at(-1).snapshot.sequence, 12);
  assert.equal(h.instances.length, 2, 'fallback reuses the authenticated standby socket');
  assert.equal(h.rtc.socket.sent.filter((message) => message.type === 'rpc').length, 1);
  assert.equal(h.relay.socket.sent.filter((message) => message.type === 'rpc').length, 0);
  assert.equal(h.relay.socket.mode, 'active');
});

test('a backup closing just after its activation hello schedules a fresh connection', async (t) => {
  const h = await harness(t);
  await h.promote();
  const relay = h.relay.socket;
  const receive = relay.receive.bind(relay);
  relay.receive = message => {
    receive(message);
    if (message.type === 'hello') relay.fail();
  };
  h.rtc.socket.fail();
  await flush();
  assert.equal(h.client.getState().phase, 'reconnecting');
  await h.tick(2_001);
  assert.equal(h.client.getState().phase, 'connected');
  assert.equal(h.instances.length, 3);
});

test('same-sequence P2P fallback retains loaded history and reconciles unsequenced dialogs', async (t) => {
  let visibleSnapshot;
  let visibleDialogs;
  const recent = { id: 'recent', order: 80, role: 'assistant', text: 'Recent message', status: 'done' };
  const older = { id: 'older', order: 60, role: 'assistant', text: 'Earlier loaded message', status: 'done' };
  const h = await harness(t, {
    snapshot: { cwd: '/work', sessionId: 'conversation', sessionPath: '/conversation.jsonl',
      messages: [recent], activities: [], historyOffset: 80, historyTotal: 100 },
    onHello: (hello) => { visibleSnapshot = hello.snapshot; visibleDialogs = hello.pendingDialogs; },
    onHandoff: (hello) => { visibleDialogs = hello.pendingDialogs; },
    onEvent: (event) => { visibleSnapshot = applyRemoteAgentEvent(visibleSnapshot, event.payload); },
  });
  await h.promote();
  h.event(h.rtc.socket, { type: 'status', status: 'idle' }, 7);
  visibleSnapshot = { ...visibleSnapshot, messages: [older, ...visibleSnapshot.messages], historyOffset: 60 };
  const loaded = visibleSnapshot;
  h.pendingDialogs.push({ id: 'new-dialog', type: 'confirm', title: 'Continue?' });
  h.rtc.socket.fail();
  await flush();
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.hellos.length, 1, 'unchanged recovery must not replace loaded pages with the recent snapshot');
  assert.equal(h.handoffs.length, 2, 'both promotion and recovery reconcile route metadata');
  assert.equal(visibleSnapshot, loaded, 'the reading view keeps its snapshot and older cursor');
  assert.deepEqual(visibleSnapshot.messages.map((message) => message.id), ['older', 'recent']);
  assert.equal(visibleSnapshot.historyOffset, 60);
  assert.equal(visibleSnapshot.sequence, 7);
  assert.deepEqual(visibleDialogs, h.pendingDialogs, 'dialogs may change without advancing the agent sequence');
});

test('P2P fallback resynchronizes when the backup sequence regresses', async (t) => {
  const h = await harness(t);
  await h.promote();
  h.event(h.rtc.socket, { type: 'status', status: 'idle' }, 5);
  h.snapshot.sequence = 0;
  h.snapshot.marker = 'reset-server-snapshot';
  h.rtc.socket.fail();
  await flush();
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.hellos.length, 2, 'any unequal sequence requires a fresh snapshot');
  assert.equal(h.hellos.at(-1).snapshot.marker, 'reset-server-snapshot');
  assert.equal(h.handoffs.length, 1);
  h.event(h.relay.socket, { type: 'status', status: 'idle' }, 1);
  assert.deepEqual(h.events.map((event) => event.payload.sequence), [5, 1], 'the new snapshot resets the event watermark');
});

test('same-sequence fallback commits buffered events once after the handoff callback', async (t) => {
  const callbacks = [];
  const h = await harness(t, {
    onHello: () => callbacks.push('hello'),
    onHandoff: () => callbacks.push('handoff'),
    onEvent: (event) => callbacks.push(event.payload.sequence),
  });
  await h.promote();
  h.relay.activationGate = deferred();
  h.rtc.socket.fail();
  await flush();
  for (const sequence of [0, 1, 1, 2]) h.relay.socket.receive({ type: 'event', channel: 'agent-event',
    payload: { sequence, event: { type: 'status', status: 'idle' } } });
  assert.deepEqual(callbacks, ['hello', 'handoff'], 'standby buffers events until recovery commits');
  h.relay.activationGate.resolve();
  await flush();
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.deepEqual(callbacks, ['hello', 'handoff', 'handoff', 1, 2]);
  assert.deepEqual(h.events.map((event) => event.payload.sequence), [1, 2]);
});

test('revocation on the backup is authoritative and closes the live P2P connection', async (t) => {
  const h = await harness(t);
  await h.promote();
  h.relay.socket.fail(4401, 'Session revoked');
  await flush();
  assert.equal(h.client.getState().phase, 'auth-error');
  assert.equal(h.client.getState().activeRoute, null);
  assert.equal(h.rtc.socket.readyState, 3);
  await h.tick(100);
  assert.equal(h.instances.length, 2, 'revoked sessions do not reconnect');
});

test('candidate discovery failure leaves WSS usable and retries only after cooldown', async (t) => {
  const h = await harness(t, { rtcDescriptorError: true });
  await h.tick();
  assert.equal(h.client.getState().phase, 'connected');
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.rtc.disposed, 1);
  assert.equal(h.rtc.requests.length, 1);
  await h.tick(500);
  assert.equal(h.instances.length, 2);
  const rpc = h.client.call('agent.prompt', { text: 'Still usable' });
  h.reply(h.relay.socket);
  await rpc;
});

test('P2P heartbeat loss activates the existing WSS backup without rebuilding either connection', async (t) => {
  const h = await harness(t, { heartbeatIntervalMs: 100 });
  await h.promote();
  h.rtc.socket.dropPings = true;
  await h.tick(100);
  await h.tick(100);
  await h.tick(100);
  assert.equal(h.client.getState().phase, 'connected');
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.instances.length, 2, 'heartbeat recovery reuses the warm backup');
  assert.equal(h.relay.socket.readyState, 1);
  assert.equal(h.hellos.length, 1, 'same-sequence heartbeat recovery retains loaded history');
  assert.equal(h.handoffs.length, 2);
});

test('P2P loss while WSS is acknowledging standby still recovers through that authenticated socket', async (t) => {
  const h = await harness(t);
  h.relay.standbyGate = deferred();
  await h.promote();
  h.rtc.socket.fail();
  await flush();
  h.relay.standbyGate.resolve();
  await flush();
  assert.equal(h.client.getState().phase, 'connected');
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.instances.length, 2);
  assert.equal(h.relay.socket.readyState, 1);
});

test('network recovery uses warm WSS immediately instead of waiting for the native ICE deadline', async (t) => {
  const h = await harness(t);
  await h.promote();
  h.rtc.socket.recoveryUntil = Date.now() + 25_000;
  h.rtc.socket.recoveryGeneration = 1;
  await h.client.probeOrReconnect();
  await flush();
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.instances.length, 2);
  assert.equal(h.handoffs.length, 2, 'both planned and recovery switches reconcile metadata/dialogs');
  assert.equal(h.hellos.length, 1, 'same-sequence network recovery retains the current UI snapshot');
});

test('P2P failure takes over an in-flight relay activation without sending another activation or demoting it', async (t) => {
  const h = await harness(t, { heartbeatIntervalMs: 100 });
  await h.promote();
  h.relay.activationGate = deferred();
  h.rtc.socket.webRtcPath = 'relay';
  await h.tick(100);
  assert.equal(h.relay.socket.sent.filter((m) => m.type === 'delivery' && m.mode === 'active').length, 1);
  h.rtc.socket.fail();
  await flush();
  h.relay.activationGate.resolve();
  await flush();
  assert.equal(h.client.getState().phase, 'connected');
  assert.equal(h.client.getState().activeRoute.kind, 'relay');
  assert.equal(h.relay.socket.mode, 'active');
  assert.equal(h.relay.socket.sent.filter((m) => m.type === 'delivery' && m.mode === 'active').length, 1);
  assert.equal(h.instances.length, 2);
  assert.equal(h.hellos.length, 1, 'taking over an unchanged activation retains the current UI snapshot');
  assert.equal(h.handoffs.length, 2, 'the abandoned promotion does not duplicate the recovery callback');
});

test('late callbacks captured from the old WSS socket cannot close or overwrite a promoted P2P connection', async (t) => {
  const h = await harness(t);
  const lateMessage = h.relay.socket.onmessage;
  const lateClose = h.relay.socket.onclose;
  await h.promote();
  lateMessage({ data: JSON.stringify({ type: 'event', channel: 'agent-event', payload: {
    sequence: 999, event: { type: 'status', status: 'busy' },
  } }) });
  lateClose({ code: 1006, reason: 'stale callback' });
  assert.equal(h.events.length, 0);
  assert.equal(h.client.getState().phase, 'connected');
  assert.equal(h.client.getState().activeRoute.kind, 'webrtc');
});

test('disconnect disposes a preparing candidate and ignores its late descriptor response', async (t) => {
  const gate = deferred();
  const h = await harness(t, { rtcDescriptor: gate });
  await h.tick();
  assert.equal(h.rtc.requests.length, 1);
  assert.equal(h.rtc.socket, null);
  h.client.disconnect();
  const stateCount = h.states.length;
  gate.resolve(h.descriptor);
  await flush();
  await h.tick(100);
  assert.equal(h.client.getState().phase, 'disconnected');
  assert.equal(h.states.length, stateCount);
  assert.equal(h.rtc.requests.length, 1, 'no bearer ticket request follows a late discovery result');
  assert.equal(h.rtc.socket, null);
  assert.ok(h.rtc.disposed > 0);
  assert.equal(h.relay.socket.readyState, 3);
});

test('disconnect during activation closes both sockets and cannot be undone by a late hello', async (t) => {
  const h = await harness(t);
  await h.tick();
  h.rtc.activationGate = deferred();
  await h.tick();
  const lateHandler = h.rtc.socket.onmessage;
  h.client.disconnect();
  const stateCount = h.states.length;
  h.rtc.activationGate.resolve();
  lateHandler({ data: JSON.stringify({ type: 'hello', environmentId: h.env.environmentId,
    sessionId: h.env.sessionId, descriptor: h.descriptor, snapshot: h.snapshot, handoffId: 'handoff-1' }) });
  await flush();
  assert.equal(h.client.getState().phase, 'disconnected');
  assert.equal(h.states.length, stateCount);
  assert.equal(h.rtc.socket.readyState, 3);
  assert.equal(h.relay.socket.readyState, 3);
});

for (const mismatch of ['wrongDescriptor', 'wrongStandbyEnvironment', 'wrongStandbySession']) {
  test(`candidate ${mismatch} is rejected without replacing the authenticated WSS host`, async (t) => {
    const h = await harness(t, { [mismatch]: true });
    await h.tick();
    assert.equal(h.client.getState().phase, 'connected');
    assert.equal(h.client.getState().activeRoute.kind, 'relay');
    assert.equal(h.rtc.disposed, 1);
    if (mismatch === 'wrongDescriptor') {
      assert.equal(h.rtc.requests.length, 1, 'an unrecognized environment never receives the bearer token');
      assert.equal(h.rtc.requests[0].init?.headers?.authorization, undefined);
      assert.equal(h.rtc.socket, null);
    } else assert.equal(h.rtc.socket.readyState, 3);
    assert.equal(h.hellos.length, 1);
  });
}

test('a legacy desktop never receives standby ticket requests or delivery control messages', async (t) => {
  const h = await harness(t, { legacy: true });
  await h.tick(100);
  assert.deepEqual(h.instances.map((item) => item.route.kind), ['relay']);
  assert.equal(h.relay.socket.sent.some((message) => message.type === 'delivery'), false);
  assert.equal(h.client.getState().phase, 'connected');
});

function standbyHarness(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const socket = { readyState: 1, lastReceiveProgressAt: undefined, sent: [],
    send(raw) { this.sent.push(JSON.parse(raw)); },
    close() { this.readyState = 3; },
    receive(message) { this.onmessage?.({ data: JSON.stringify(message) }); } };
  const peer = new RemoteStandbyConnection({ route: route('relay'), transport: {
    fetch() { throw new Error('No HTTP in standby control tests'); },
    createWebSocket: () => socket,
  }, environmentId: 'env', sessionId: 'session', disposeTransport: false, onMessage() {}, onClose() {} });
  peer.attach(socket);
  t.after(() => peer.close());
  return { peer, socket,
    async authenticate() {
      const acknowledged = peer.waitForStandby();
      socket.receive({ type: 'standby', environmentId: 'env', sessionId: 'session' });
      await acknowledged;
    },
    finishActivation() {
      const message = socket.sent.at(-1);
      socket.receive({ type: 'hello', environmentId: 'env', sessionId: 'session', handoffId: message.id,
        descriptor: { environmentId: 'env' }, snapshot: { sequence: 0, status: 'idle' } });
    },
    async tick(ms) { t.mock.timers.tick(ms); await flush(); },
  };
}

test('an open socket is not a warm fallback until its standby session identity is acknowledged', async (t) => {
  const h = standbyHarness(t);
  assert.equal(h.peer.canActivate, false);
  await assert.rejects(h.peer.activate(), /not ready/);
  assert.equal(h.socket.sent.length, 0);
  const pending = h.peer.waitForStandby();
  assert.equal(h.peer.canActivate, false);
  await assert.rejects(h.peer.activate(), /not ready/);
  assert.equal(h.socket.sent.length, 0, 'incomplete initialization never sends an activation');
  h.socket.receive({ type: 'standby', environmentId: 'env', sessionId: 'session' });
  await pending;
  assert.equal(h.peer.canActivate, true);
  h.peer.close();
  assert.equal(h.peer.canActivate, false);
});

test('a standby activation cannot accumulate an unlimited volume of events while waiting for hello', async t => {
  const h = standbyHarness(t);
  await h.authenticate();
  const pending = h.peer.activate();
  const rejection = assert.rejects(pending, /connection closed/);
  const data = 'x'.repeat(1024 * 1024);
  for (let sequence = 1; sequence <= 17; sequence++) {
    h.socket.receive({ type: 'event', channel: 'agent-event', payload: { sequence, event: { type: 'assistant-delta', delta: data } } });
  }
  assert.equal(h.peer.closed, true);
  await rejection;
});

test('standby activation permits a slowly arriving snapshot beyond the initial ten seconds', async (t) => {
  const h = standbyHarness(t);
  await h.authenticate();
  let settled = false;
  const pending = h.peer.activate();
  void pending.then(() => { settled = true; }, () => { settled = true; });
  await h.tick(8_000);
  h.socket.lastReceiveProgressAt = Date.now();
  await h.tick(7_000);
  assert.equal(settled, false);
  h.finishActivation();
  assert.equal((await pending).snapshot.sequence, 0);
});

test('standby activation fails exactly ten seconds after the last validated chunk', async (t) => {
  const h = standbyHarness(t);
  await h.authenticate();
  let settled = false;
  const pending = h.peer.activate();
  const rejected = assert.rejects(pending, /acknowledgement timed out/);
  void pending.then(() => { settled = true; }, () => { settled = true; });
  await h.tick(8_000);
  h.socket.lastReceiveProgressAt = Date.now();
  await h.tick(9_999);
  assert.equal(settled, false);
  await h.tick(1);
  await rejected;
});

test('continuous standby snapshot progress cannot extend the total 120-second limit', async (t) => {
  const h = standbyHarness(t);
  await h.authenticate();
  let settled = false;
  const pending = h.peer.activate();
  const rejected = assert.rejects(pending, /acknowledgement timed out/);
  void pending.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 14; i++) {
    await h.tick(8_000);
    h.socket.lastReceiveProgressAt = Date.now();
  }
  await h.tick(7_999);
  assert.equal(settled, false);
  h.socket.lastReceiveProgressAt = Date.now();
  await h.tick(1);
  await rejected;
});
