import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@pidesktop/shared/')) return nextResolve(new URL(`../packages/shared/src/${specifier.split('/').at(-1)}.ts`, import.meta.url).href, context);
  if (specifier === '@pidesktop/shared') return nextResolve(new URL('../packages/shared/src/index.ts', import.meta.url).href, context);
  if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts') && !/\.[cm]?[jt]s$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
  return nextResolve(specifier, context);
} });

const { RemoteAuthStore } = await import('../packages/desktop/src/main/remote/authStore.ts');
const { createRemoteServer } = await import('../packages/desktop/src/main/remote/remoteServer.ts');
const { RemoteConnectionClient } = await import('../packages/shared/src/remoteClient.ts');

async function waitFor(predicate, label) {
  const until = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > until) throw new Error(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// Real desktop HTTP, single-use tickets, sockets, snapshots and event delivery.
// Only the outer WebRTC/WSS carrier is replaced by two independent loopback sockets.
async function verifyDesktopHandoff(t, missedEvent) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-hybrid-'));
  const auth = new RemoteAuthStore(join(dir, 'auth.json'));
  let sequence = 0;
  let commands = 0;
  let finishCommand;
  const descriptor = { environmentId: auth.environmentId, protocolVersion: 1, label: 'Hybrid desktop',
    capabilities: { transportHandoff: 'standby-v1' }, directEndpoints: [] };
  const server = await createRemoteServer({ bindHost: '127.0.0.1', port: 0 }, {
    authStore: auth, getDescriptor: () => descriptor,
    getInitialSnapshot: async () => ({ sequence, status: 'idle', messages: [], activities: [] }),
    getPendingDialogs: () => [],
    handlers: {
      'environment.getDescriptor': () => descriptor,
      'agent.prompt': () => { commands++; return new Promise((resolve) => { finishCommand = resolve; }); },
    },
  });
  const { code } = await auth.createPairingGrant({ role: 'full' });
  const paired = await auth.exchangePairingCode({ code });
  const routes = ['webrtc', 'relay'].map((kind) => ({ id: kind, kind, learned: false, label: kind,
    httpBaseUrl: `https://${kind}.test`, wsBaseUrl: `wss://${kind}.test`,
    [kind === 'webrtc' ? 'webRtc' : 'relay']: { key: 'a'.repeat(64), hostPublicKey: 'b'.repeat(64) },
  }));
  const sockets = new Map();
  const frames = { relay: [], webrtc: [] };
  const openings = [];
  const stateChanges = [];
  const hellos = [];
  const handoffs = [];
  const events = [];
  const transport = {
    forRoute(route) {
      let socket;
      return {
        fetch: (url, init) => fetch(`http://127.0.0.1:${server.port}${new URL(url).pathname}`, init),
        createWebSocket(url) {
          socket = new WebSocket(`ws://127.0.0.1:${server.port}${new URL(url).pathname}${new URL(url).search}`);
          if (route.kind === 'webrtc') Object.defineProperty(socket, 'webRtcPath', { value: 'direct' });
          socket.addEventListener('message', (event) => frames[route.kind].push(JSON.parse(event.data)));
          sockets.set(route.kind, socket);
          openings.push(route.kind);
          return socket;
        },
        dispose() { socket?.close(); },
      };
    },
  };
  const client = new RemoteConnectionClient(transport, {
    onStateChange: (state) => stateChanges.push([state.phase, state.activeRoute?.kind]),
    onHello: (hello) => hellos.push(hello), onHandoff: (hello) => handoffs.push(hello),
    onEvent: (event) => events.push(event),
  }, { handoffDelayMs: 20, handoffStabilityMs: 20 });
  t.after(async () => {
    client.disconnect();
    finishCommand?.();
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  client.connect({ environmentId: auth.environmentId, sessionId: paired.session.sessionId,
    accessToken: paired.accessToken, role: 'full', scopes: ['chat:read', 'chat:operate'],
    pairedOverHttps: true, routes });
  await waitFor(() => client.getState().activeRoute?.kind === 'webrtc', 'background P2P promotion');
  await waitFor(() => frames.relay.some((frame) => frame.type === 'standby'), 'WSS demotion acknowledgement');
  assert.deepEqual(openings, ['relay', 'webrtc']);
  assert.equal(stateChanges.filter(([phase]) => phase === 'reconnecting').length, 0);
  assert.equal(server.activeSocketCount(), 2);
  const relayEvents = frames.relay.filter((frame) => frame.type === 'event').length;
  sequence++;
  server.broadcastEvent({ channel: 'agent-event', payload: { sequence, event: { type: 'status', status: 'idle' } } });
  await waitFor(() => events.length === 1, 'P2P event');
  assert.equal(frames.relay.filter((frame) => frame.type === 'event').length, relayEvents);
  assert.equal((await client.call('environment.getDescriptor')).environmentId, auth.environmentId);
  const pending = client.call('agent.prompt', { text: 'Run once' });
  const rejected = assert.rejects(pending, /outcome may be unknown/);
  await waitFor(() => commands === 1, 'command delivered once');
  if (missedEvent) sequence++;
  sockets.get('webrtc').close(4000, 'network lost');
  await rejected;
  await waitFor(() => client.getState().activeRoute?.kind === 'relay', 'warm WSS fallback');
  assert.equal(hellos.length, missedEvent ? 2 : 1);
  assert.equal(handoffs.length, missedEvent ? 1 : 2);
  assert.equal((missedEvent ? hellos : handoffs).at(-1).snapshot.sequence, sequence);
  assert.deepEqual(openings, ['relay', 'webrtc'], 'fallback must reuse the authenticated WSS connection');
  assert.equal(commands, 1);
  sequence++;
  server.broadcastEvent({ channel: 'agent-event', payload: { sequence, event: { type: 'status', status: 'idle' } } });
  await waitFor(() => events.length === 2, 'resumed WSS event');
  assert.deepEqual(events.map((event) => event.payload.sequence), [1, missedEvent ? 3 : 2]);
  await auth.revokeSession(paired.session.sessionId);
  await waitFor(() => client.getState().phase === 'auth-error', 'revocation after fallback');
}

for (const missedEvent of [false, true]) {
  test(`live desktop handoff ${missedEvent ? 'resyncs missed events' : 'preserves history'} on fallback and never replays a command`,
    { timeout: 15_000 }, (t) => verifyDesktopHandoff(t, missedEvent));
}
