import { createPrivateKey, randomBytes, sign } from 'node:crypto';
import { normalizeRelayUrl } from '@pidesktop/shared/remoteRelay';
import { createRelayHostHandshake } from '@pidesktop/shared/remoteRelayCrypto';
import { createRelayChannel, createRelayFrames, type RelayFrameChannel } from '@pidesktop/shared/remoteRelayFrames';
import { createWebRtcDownlinkCodec } from '@pidesktop/shared/remoteWebRtcCompression';

export interface RelayHostConfig {
  readonly url: string;
  readonly room: string;
  readonly token: string;
  readonly registrationToken?: string;
  readonly joinToken: string;
  readonly key: string;
  readonly signingKey: string;
  readonly localPort: number;
}

type Status = { status: 'off' | 'connecting' | 'online' | 'error'; error: string | null };
const HTTP_ROUTES = new Set([
  'GET /.well-known/pidesktop/environment', 'POST /api/auth/pair',
  'GET /api/auth/session', 'POST /api/auth/websocket-ticket',
]);

/** Only exposes the existing authenticated remote API, never an arbitrary TCP/HTTP proxy. */
function bridge(channel: RelayFrameChannel, port: number, onClose: () => void): () => void {
  let socket: WebSocket | undefined;
  let inFlight = 0;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const abort = new AbortController();
  const codec = createWebRtcDownlinkCodec();
  const startup = setTimeout(() => frames.close(new Error('Relay session startup timed out')), 25_000);
  const frames = createRelayFrames(channel, (frame) => {
    switch (frame.kind) {
      case 'http': {
        if (!Number.isSafeInteger(frame.id) || !HTTP_ROUTES.has(`${frame.method} ${frame.path}`) ||
            (frame.body !== undefined && (typeof frame.body !== 'string' || frame.body.length > 1024 * 1024)) ||
            (frame.authorization !== undefined && (typeof frame.authorization !== 'string' || frame.authorization.length > 512)) ||
            inFlight >= 4) { frames.close(); return; }
        codec.accept(frame.acceptEncoding);
        inFlight++;
        void fetch(`http://127.0.0.1:${port}${frame.path}`, {
          method: frame.method, body: frame.method === 'POST' ? frame.body : undefined,
          headers: { 'content-type': 'application/json', ...(frame.authorization ? { authorization: frame.authorization } : {}) },
          redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]),
        }).then(async (res) => {
          frames.send({ kind: 'response', id: frame.id, status: res.status, body: await res.text() });
        }).catch(() => {
          frames.send({ kind: 'response', id: frame.id, status: 503, body: '{"error":"Desktop remote server unavailable"}' });
        }).finally(() => { inFlight--; });
        break;
      }
      case 'open':
        if (socket || typeof frame.path !== 'string' || !/^\/ws\?ticket=[A-Za-z0-9_-]{16,128}$/.test(frame.path)) {
          frames.close(); return;
        }
        socket = new WebSocket(`ws://127.0.0.1:${port}${frame.path}`);
        socket.onopen = () => { clearTimeout(startup); frames.send({ kind: 'opened' }); };
        socket.onmessage = (event) => frames.send({ kind: 'message', data: String(event.data) });
        socket.onerror = () => frames.close(new Error('Local remote socket failed'));
        socket.onclose = (event) => {
          frames.send({ kind: 'close', code: event.code, reason: event.reason });
          closeTimer = setTimeout(() => frames.close(), 500);
        };
        break;
      case 'message':
        if (!socket || socket.readyState !== WebSocket.OPEN || typeof frame.data !== 'string' || socket.bufferedAmount > 2 * 1024 * 1024) {
          frames.close(); return;
        }
        socket.send(frame.data);
        break;
      case 'close': frames.close(); break;
      default: frames.close();
    }
  }, () => {
    clearTimeout(startup);
    clearTimeout(closeTimer);
    abort.abort();
    socket?.close();
    onClose();
  }, undefined, codec);
  return () => frames.close();
}

/** One outbound socket per desktop; every phone has an independently authenticated encrypted channel. */
export class RelayHost {
  private config: RelayHostConfig | undefined;
  private status: Status = { status: 'off', error: null };
  private cleanup: (() => void) | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;
  private readonly onChange: () => void;
  private readonly socketFactory: (url: string) => WebSocket;

  constructor(onChange: () => void, socketFactory: (url: string) => WebSocket = (url) => new WebSocket(url)) {
    this.onChange = onChange;
    this.socketFactory = socketFactory;
  }

  getStatus(): Status { return this.status; }

  setConfig(config: RelayHostConfig): void {
    if (this.config && JSON.stringify(this.config) === JSON.stringify(config)) return;
    normalizeRelayUrl(config.url);
    this.stop();
    this.config = config;
    this.connect(config);
  }

  stop(): void {
    this.config = undefined;
    clearTimeout(this.retryTimer);
    this.cleanup?.();
    this.cleanup = undefined;
    this.attempt = 0;
    this.setStatus({ status: 'off', error: null });
  }

  private setStatus(status: Status): void {
    if (this.status.status === status.status && this.status.error === status.error) return;
    this.status = status;
    this.onChange();
  }

  private connect(config: RelayHostConfig): void {
    if (this.config !== config) return;
    this.setStatus({ status: 'connecting', error: null });
    let socket: WebSocket;
    let identity: ReturnType<typeof createPrivateKey>;
    try {
      identity = createPrivateKey({ key: Buffer.from(config.signingKey, 'base64'), format: 'der', type: 'pkcs8' });
      if (identity.asymmetricKeyType !== 'ed25519') throw new Error('Invalid relay identity');
      socket = this.socketFactory(normalizeRelayUrl(config.url));
    }
    catch { this.retry(config); return; }
    let ended = false;
    let registered = false;
    let lastReceived = Date.now();
    const peers = new Map<string, { receive(payload: unknown): void; close(notify?: boolean): void }>();
    const send = (message: unknown) => {
      if (ended || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 2 * 1024 * 1024) throw new Error('Relay send unavailable');
      socket.send(JSON.stringify(message));
    };
    const deadline = setTimeout(() => fail(), 15_000);
    const heartbeat = setInterval(() => {
      if (Date.now() - lastReceived > 70_000) { fail(); return; }
      try { send({ type: 'ping' }); } catch { fail(); }
    }, 25_000);
    const cleanup = () => {
      if (ended) return;
      ended = true;
      clearTimeout(deadline);
      clearInterval(heartbeat);
      for (const peer of [...peers.values()]) peer.close(false);
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try { socket.close(); } catch { /* failed handshake */ }
    };
    this.cleanup = cleanup;
    const fail = () => { cleanup(); this.retry(config); };

    const addPeer = (id: string) => {
      if (!/^[a-f0-9]{32}$/.test(id) || peers.has(id) || peers.size >= 12) throw new Error('Invalid relay peer');
      let encrypted: ReturnType<typeof createRelayChannel> | undefined;
      let closeBridge: (() => void) | undefined;
      let closed = false;
      const handshakeTimeout = setTimeout(() => close(), 15_000);
      const close = (notify = true) => {
        if (closed) return;
        closed = true;
        clearTimeout(handshakeTimeout);
        peers.delete(id);
        closeBridge?.();
        encrypted?.close();
        if (notify) { try { send({ type: 'leave', id }); } catch { /* socket already closed */ } }
      };
      peers.set(id, {
        close,
        receive(payload) {
          try {
            if (!encrypted) {
              const result = createRelayHostHandshake({ room: config.room, key: config.key,
                sign: (message) => sign(null, message, identity) }, id, payload, () => randomBytes(32));
              encrypted = createRelayChannel({ cipher: result.cipher,
                send: (payload) => send({ type: 'packet', id, payload }),
                bufferedAmount: () => socket.bufferedAmount, onClose: () => close() });
              clearTimeout(handshakeTimeout);
              send({ type: 'packet', id, payload: result.hello });
              closeBridge = bridge(encrypted.channel, config.localPort, () => close());
            } else {
              encrypted.receive(payload);
            }
          } catch { close(); }
        },
      });
    };
    socket.onopen = () => {
      try { send({ type: 'host', version: 1, room: config.room, token: config.token,
        joinToken: config.joinToken, ...(config.registrationToken ? { registrationToken: config.registrationToken } : {}) }); }
      catch { fail(); }
    };
    socket.onmessage = (event) => {
      try {
        if (typeof event.data !== 'string' || event.data.length > 128 * 1024) throw new Error('Invalid relay packet');
        const msg = JSON.parse(event.data);
        if (!msg || typeof msg !== 'object') throw new Error('Invalid relay packet');
        if (msg.type === 'registered' && !registered) {
          registered = true;
          clearTimeout(deadline);
          this.attempt = 0;
          this.setStatus({ status: 'online', error: null });
        } else if (msg.type === 'pong') { /* keepalive */ }
        else if (!registered) throw new Error('Relay registration rejected');
        else if (msg.type === 'peer' && typeof msg.id === 'string') addPeer(msg.id);
        else if (msg.type === 'left' && typeof msg.id === 'string') peers.get(msg.id)?.close(false);
        else if (msg.type === 'packet' && typeof msg.id === 'string') peers.get(msg.id)?.receive(msg.payload);
        else throw new Error('Invalid relay message');
        lastReceived = Date.now();
      } catch { fail(); }
    };
    socket.onerror = socket.onclose = fail;
  }

  private retry(config: RelayHostConfig): void {
    if (this.config !== config) return;
    clearTimeout(this.retryTimer);
    this.setStatus({ status: 'error', error: '中继连接中断，正在重连 / Relay disconnected, reconnecting' });
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(this.attempt++, 5));
    this.retryTimer = setTimeout(() => this.connect(config), delay + Math.floor(Math.random() * 500));
  }
}
