import { getRandomBytes } from 'expo-crypto';
import type { RemoteClientTransport, RemoteFetchResponse, WebSocketLike } from '@pidesktop/shared/remoteClient';
import { normalizeRelayUrl, RELAY_CONNECT_TIMEOUT_MS, relayRemoteOrigin, type RemoteRelayRoute } from '@pidesktop/shared/remoteRelay';
import { createRelayClientHandshake, relayJoinToken, type RelayCipher } from '@pidesktop/shared/remoteRelayCrypto';
import { createRelayChannel, createRelayFrames, type RelayFrame } from '@pidesktop/shared/remoteRelayFrames';
import { decodeWebRtcFrame, WEBRTC_FRAME_ENCODING } from '@pidesktop/shared/remoteWebRtcCompression';

const HEARTBEAT_INTERVAL_MS = 25_000;
const HEARTBEAT_TIMEOUT_MS = 70_000;
const REQUEST_TIMEOUT_MS = 120_000;
const MAX_PENDING_REQUESTS = 32;
const MAX_PACKET_CHARS = 100 * 1024;
const CONNECTION_ID = /^[a-f0-9]{32}$/;

/** The relay only receives authenticated ciphertext; HTTP credentials wait for the pinned host handshake. */
export function createMobileRelayTransport(route: RemoteRelayRoute | undefined): RemoteClientTransport {
  let relay: WebSocket | undefined;
  let connection: Promise<void> | undefined;
  let connectionFailure: ((error: Error) => void) | undefined;
  let handshake: ReturnType<typeof createRelayClientHandshake> | undefined;
  let cipher: RelayCipher | undefined;
  let encryptedChannel: ReturnType<typeof createRelayChannel> | undefined;
  let frames: ReturnType<typeof createRelayFrames> | undefined;
  let connectionId: string | undefined;
  let disposed = false;
  let socket: WebSocketLike | undefined;
  let socketState = 0;
  let lastReceiveProgressAt: number | undefined;
  let requestId = 0;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let heartbeatDeadline: ReturnType<typeof setTimeout> | undefined;
  let connectDeadline: ReturnType<typeof setTimeout> | undefined;
  let openDeadline: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<number, (frame: Extract<RelayFrame, { kind: 'response' }> | Error) => void>();

  function sendControl(message: object): void {
    if (disposed || relay?.readyState !== 1) throw new Error('Relay connection is not open');
    relay.send(JSON.stringify(message));
  }

  function closeSocket(code = 4000, reason = 'Relay connection closed'): void {
    if (socketState === 3) return;
    socketState = 3;
    socket?.onclose?.({ code, reason });
  }

  function dispose(error = new Error('Relay connection closed')): void {
    if (disposed) return;
    disposed = true;
    clearInterval(heartbeat);
    clearTimeout(heartbeatDeadline);
    clearTimeout(connectDeadline);
    clearTimeout(openDeadline);
    connectionFailure?.(error);
    connectionFailure = undefined;
    handshake?.destroy();
    handshake = undefined;
    cipher?.destroy();
    cipher = undefined;
    encryptedChannel?.close();
    encryptedChannel = undefined;
    frames?.close();
    if (relay) {
      relay.onopen = relay.onmessage = relay.onerror = relay.onclose = null;
      try {
        if (relay.readyState === 1 && connectionId) relay.send(JSON.stringify({ type: 'leave', id: connectionId }));
      } catch { /* The connection may already be gone. */ }
      try { relay.close(); } catch { /* Native sockets may throw after network loss. */ }
    }
    for (const finish of [...pending.values()]) finish(error);
    pending.clear();
    closeSocket(4000, error.message);
  }

  function onFrame(frame: RelayFrame): void {
    switch (frame.kind) {
      case 'response':
        if (!Number.isSafeInteger(frame.id) || frame.id < 1 || !Number.isInteger(frame.status)
          || frame.status < 100 || frame.status > 599 || typeof frame.body !== 'string') {
          throw new Error('Invalid relay HTTP response');
        }
        pending.get(frame.id)?.(frame);
        break;
      case 'opened':
        if (!socket || socketState !== 0) throw new Error('Unexpected relay session acknowledgement');
        clearTimeout(openDeadline);
        socketState = 1;
        socket.onopen?.({});
        break;
      case 'message':
        if (socketState !== 1 || typeof frame.data !== 'string') throw new Error('Invalid relay session message');
        socket?.onmessage?.({ data: frame.data });
        break;
      case 'close':
        closeSocket(frame.code, frame.reason);
        dispose();
        break;
      default:
        throw new Error('Unexpected relay frame');
    }
  }

  function touchHeartbeat(): void {
    clearTimeout(heartbeatDeadline);
    heartbeatDeadline = setTimeout(() => dispose(new Error('Relay heartbeat timed out')), HEARTBEAT_TIMEOUT_MS);
  }

  function connect(): Promise<void> {
    if (disposed) return Promise.reject(new Error('Relay connection closed'));
    if (connection) return connection;
    connection = new Promise<void>((resolve, reject) => {
      connectionFailure = reject;
      connectDeadline = setTimeout(() => dispose(new Error('Relay connection timed out')), RELAY_CONNECT_TIMEOUT_MS);
      try {
        if (!route?.key) throw new Error('Relay desktop identity missing. Scan a new desktop pairing QR code.');
        const joinToken = relayJoinToken(route.key);
        const ws = new WebSocket(normalizeRelayUrl(route.url));
        relay = ws;
        ws.onopen = () => {
          if (disposed) return;
          try {
            sendControl({ type: 'join', version: 1, room: route.room, joinToken });
            touchHeartbeat();
            heartbeat = setInterval(() => {
              try { sendControl({ type: 'ping' }); }
              catch { dispose(new Error('Relay connection failed')); }
            }, HEARTBEAT_INTERVAL_MS);
          } catch { dispose(new Error('Relay connection failed')); }
        };
        ws.onerror = () => dispose(new Error('Relay connection failed'));
        ws.onclose = () => dispose(new Error('Relay was disconnected'));
        ws.onmessage = (event) => {
          if (disposed) return;
          try {
            if (typeof event.data !== 'string' || event.data.length > MAX_PACKET_CHARS) throw new Error('Invalid relay packet');
            const message: unknown = JSON.parse(event.data);
            if (!message || typeof message !== 'object') throw new Error('Invalid relay packet');
            const msg = message as Record<string, unknown>;
            switch (msg.type) {
              case 'ping': sendControl({ type: 'pong' }); break;
              case 'pong': break;
              case 'joined':
                if (connectionId || typeof msg.id !== 'string' || !CONNECTION_ID.test(msg.id)) throw new Error('Invalid relay connection ID');
                connectionId = msg.id;
                handshake = createRelayClientHandshake(route, connectionId, () => getRandomBytes(32));
                sendControl({ type: 'packet', id: connectionId, payload: handshake.hello });
                break;
              case 'packet': {
                if (!connectionId || msg.id !== connectionId) throw new Error('Invalid relay packet connection');
                if (!cipher) {
                  if (!handshake) throw new Error('Relay handshake missing');
                  cipher = handshake.finish(msg.payload);
                  handshake = undefined;
                  encryptedChannel = createRelayChannel({
                    cipher,
                    send: (payload) => sendControl({ type: 'packet', id: connectionId, payload }),
                    bufferedAmount: () => relay?.bufferedAmount ?? 0,
                    onClose: (error) => dispose(error),
                  });
                  frames = createRelayFrames(encryptedChannel.channel, onFrame, (error) => dispose(error), () => {
                    lastReceiveProgressAt = Date.now();
                  }, { decode: decodeWebRtcFrame });
                  clearTimeout(connectDeadline);
                  connectionFailure = undefined;
                  resolve();
                } else {
                  encryptedChannel?.receive(msg.payload);
                }
                break;
              }
              case 'left':
                if (msg.id !== connectionId) throw new Error('Invalid relay departure');
                throw new Error('Desktop disconnected from the relay');
              case 'error': throw new Error('Relay rejected the connection');
              default: throw new Error('Unexpected relay packet');
            }
            if (!disposed) touchHeartbeat();
          } catch (error) {
            dispose(error instanceof Error && !(error instanceof SyntaxError) ? error : new Error('Invalid relay packet'));
          }
        };
      } catch (error) {
        dispose(error instanceof Error ? error : new Error('Relay connection failed'));
      }
    });
    return connection;
  }

  async function connected(signal?: AbortSignal): Promise<void> {
    if (disposed || signal?.aborted) throw new Error('Relay request cancelled');
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        const error = new Error('Relay request cancelled');
        if (!frames) dispose(error);
        reject(error);
      };
      signal?.addEventListener('abort', abort, { once: true });
      connect().then(resolve, reject).finally(() => signal?.removeEventListener('abort', abort));
    });
    if (disposed || signal?.aborted || !frames) throw new Error('Relay request cancelled');
  }

  function targetUrl(input: string, websocket = false): URL {
    if (!route) throw new Error('Relay desktop identity missing');
    const target = new URL(input);
    const expected = new URL(relayRemoteOrigin(route.room));
    if (target.protocol !== (websocket ? 'wss:' : 'https:') || target.host !== expected.host
      || target.username || target.password || target.hash) throw new Error('Relay request origin does not match the paired desktop');
    return target;
  }

  return {
    async fetch(input, init) {
      const target = targetUrl(input);
      if (init?.method && init.method !== 'GET' && init.method !== 'POST') throw new Error('Unsupported relay HTTP method');
      await connected(init?.signal);
      if (pending.size >= MAX_PENDING_REQUESTS) throw new Error('Too many pending relay requests');
      const id = ++requestId;
      return new Promise<RemoteFetchResponse>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => finish(new Error('Relay request timed out')), REQUEST_TIMEOUT_MS);
        const abort = () => finish(new Error('Relay request cancelled'));
        const finish = (response: Extract<RelayFrame, { kind: 'response' }> | Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          pending.delete(id);
          init?.signal?.removeEventListener('abort', abort);
          if (response instanceof Error) reject(response);
          else resolve({ ok: response.status >= 200 && response.status < 300, status: response.status,
            json: async () => JSON.parse(response.body) as unknown });
        };
        pending.set(id, finish);
        init?.signal?.addEventListener('abort', abort, { once: true });
        if (init?.signal?.aborted) { abort(); return; }
        frames!.send({ kind: 'http', id, path: target.pathname + target.search,
          method: init?.method === 'POST' ? 'POST' : 'GET', authorization: init?.headers?.authorization,
          body: init?.body, acceptEncoding: WEBRTC_FRAME_ENCODING });
      });
    },
    createWebSocket(input) {
      const target = targetUrl(input, true);
      if (disposed || !frames || socket) throw new Error('Relay connection is not available');
      socket = {
        get readyState() { return socketState; },
        get lastReceiveProgressAt() { return lastReceiveProgressAt; },
        onopen: null, onmessage: null, onerror: null, onclose: null,
        send(data) {
          if (socketState !== 1 || !frames) throw new Error('Relay session is not open');
          frames.send({ kind: 'message', data });
        },
        close: () => dispose(),
      };
      openDeadline = setTimeout(() => dispose(new Error('Relay session startup timed out')), RELAY_CONNECT_TIMEOUT_MS);
      frames.send({ kind: 'open', path: target.pathname + target.search });
      return socket;
    },
    dispose: () => dispose(),
  };
}
