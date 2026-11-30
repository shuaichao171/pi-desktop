import type { UiRemoteAccessState } from '@pidesktop/shared/remoteAccess';
import { createWebRtcDownlinkCodec } from '@pidesktop/shared/remoteWebRtcCompression';
import {
  createWebRtcFrames,
  gatherWebRtcCandidates,
  sameWebRtcProof,
  WEBRTC_CHANNEL_LABEL,
  webRtcSignalProofInput,
  webRtcFailureCode,
  type RtcDataChannel,
  type WebRtcHostConfig,
} from '@pidesktop/shared/remoteWebRtc';

type Status = NonNullable<UiRemoteAccessState['webRtc']>;
const worker = globalThis as typeof globalThis & {
  piWebRtcHostStatus: Status;
  startPiWebRtcHost(config: WebRtcHostConfig): void;
};
worker.piWebRtcHostStatus = { status: 'connecting', error: null };

const ALLOWED_HTTP_ROUTES = new Set([
  'GET /.well-known/pidesktop/environment',
  'POST /api/auth/pair',
  'GET /api/auth/session',
  'POST /api/auth/websocket-ticket',
]);
const MAX_HTTP_BODY_CHARS = 1024 * 1024;
const MAX_PEERS = 12;

export function bridgeChannel(channel: RTCDataChannel, port: number, onClose: () => void): void {
  let socket: WebSocket | undefined;
  let inFlight = 0;
  const codec = createWebRtcDownlinkCodec();
  const abort = new AbortController();
  const awaitingSession = setTimeout(() => frames.close(new Error('WebRTC session startup timed out')), 25_000);
  const frames = createWebRtcFrames(channel as unknown as RtcDataChannel, (frame) => {
    switch (frame.kind) {
      case 'http': {
        if (
          !Number.isSafeInteger(frame.id) ||
          !ALLOWED_HTTP_ROUTES.has(`${frame.method} ${frame.path}`) ||
          (frame.body !== undefined && (typeof frame.body !== 'string' || frame.body.length > MAX_HTTP_BODY_CHARS)) ||
          (frame.authorization !== undefined && (typeof frame.authorization !== 'string' || frame.authorization.length > 512)) ||
          inFlight >= 4
        ) {
          frames.close();
          return;
        }
        codec.accept(frame.acceptEncoding);
        inFlight += 1;
        const headers = { ...(frame.authorization && { authorization: frame.authorization }), 'content-type': 'application/json' };
        void fetch(`http://127.0.0.1:${port}${frame.path}`, {
          method: frame.method,
          body: frame.method === 'POST' ? frame.body : undefined,
          headers,
          redirect: 'error',
          signal: abort.signal,
        }).then(async (res) => {
          frames.send({ kind: 'response', id: frame.id, status: res.status, body: await res.text() });
        }).catch(() => {
          frames.send({ kind: 'response', id: frame.id, status: 503, body: '{"error":"Desktop remote server unavailable"}' });
        }).finally(() => { inFlight -= 1; });
        break;
      }
      case 'open': {
        if (socket || typeof frame.path !== 'string' || !/^\/ws\?ticket=[A-Za-z0-9_-]{16,128}$/.test(frame.path)) {
          frames.close();
          return;
        }
        socket = new WebSocket(`ws://127.0.0.1:${port}${frame.path}`);
        socket.onopen = () => {
          clearTimeout(awaitingSession);
          frames.send({ kind: 'opened' });
        };
        socket.onmessage = (event) => frames.send({ kind: 'message', data: String(event.data) });
        socket.onclose = (event) => {
          frames.send({ kind: 'close', code: event.code, reason: event.reason });
          setTimeout(() => frames.close(), 2_000);
        };
        break;
      }
      case 'message':
        if (socket?.readyState === WebSocket.OPEN && typeof frame.data === 'string') socket.send(frame.data);
        break;
      case 'close':
        frames.close();
        break;
      default:
        frames.close();
    }
  }, (error) => {
    if (error) console.warn(`PiWebRtcFailure:${webRtcFailureCode(error)}`);
    clearTimeout(awaitingSession);
    abort.abort();
    socket?.close();
    onClose();
  }, undefined, codec);
}

async function start(config: WebRtcHostConfig): Promise<void> {
  const offerKey = await crypto.subtle.importKey(
    'raw', Uint8Array.from(config.key.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16)),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signingKey = await crypto.subtle.importKey(
    'pkcs8', Uint8Array.from(atob(config.signingKey), (char) => char.charCodeAt(0)), 'Ed25519', false, ['sign'],
  );
  const encoder = new TextEncoder();
  const sign = async (algorithm: 'HMAC' | 'Ed25519', key: CryptoKey, input: string) => {
    const signature = await crypto.subtle.sign(algorithm, key, encoder.encode(input));
    return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
  };
  const peers = new Map<string, RTCPeerConnection>();
  const recent = new Map<string, number>();
  let retryDelay = 1_000;

  function connect(): void {
    const signal = new WebSocket(config.signalingUrl);
    const deadline = setTimeout(() => signal.close(), 10_000);
    signal.onopen = () => {
      signal.send(JSON.stringify({
        type: 'host', room: config.room, token: config.registrationToken, joinToken: config.joinToken,
      }));
    };
    signal.onclose = () => {
      clearTimeout(deadline);
      worker.piWebRtcHostStatus = { status: 'error', error: 'WebRTC signaling disconnected' };
      setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 15_000);
    };
    signal.onmessage = (event) => {
      void (async () => {
        if (typeof event.data !== 'string') return;
        const msg = JSON.parse(event.data);
        if (msg.type === 'registered') {
          clearTimeout(deadline);
          worker.piWebRtcHostStatus = { status: 'online', error: null };
          retryDelay = 1_000;
          return;
        }
        const { attempt, sdp, proof, iceServers } = msg;
        if (
          msg.type !== 'offer' || typeof attempt !== 'string' || typeof sdp !== 'string' ||
          typeof proof !== 'string' || !Array.isArray(iceServers) || peers.size >= MAX_PEERS
        ) return;
        const expected = await sign('HMAC', offerKey, webRtcSignalProofInput('offer', config.room, attempt, sdp));
        if (!sameWebRtcProof(proof, expected)) return;
        const now = Date.now();
        for (const [id, expires] of recent) if (expires < now) recent.delete(id);
        if (recent.has(attempt) || recent.size >= 256 || peers.size >= MAX_PEERS) return;
        recent.set(attempt, now + 60_000);
        const peer = new RTCPeerConnection({ iceServers });
        const close = () => {
          clearTimeout(unopened);
          peers.delete(attempt);
          peer.close();
        };
        const unopened = setTimeout(close, 30_000);
        peers.set(attempt, peer);
        peer.onconnectionstatechange = () => {
          if (peer.connectionState === 'failed' || peer.connectionState === 'closed') close();
        };
        peer.ondatachannel = ({ channel }) => {
          if (channel.label !== WEBRTC_CHANNEL_LABEL) {
            channel.close();
            return;
          }
          peer.ondatachannel = ({ channel: unexpected }) => unexpected.close();
          if (channel.readyState === 'open') clearTimeout(unopened);
          else channel.onopen = () => clearTimeout(unopened);
          bridgeChannel(channel, config.localPort, close);
        };
        try {
          await peer.setRemoteDescription({ type: 'offer', sdp });
          await peer.setLocalDescription(await peer.createAnswer());
          await gatherWebRtcCandidates(peer);
          const answer = peer.localDescription?.sdp;
          if (!answer || signal.readyState !== WebSocket.OPEN) throw new Error('WebRTC answer unavailable');
          const signed = await sign('Ed25519', signingKey, webRtcSignalProofInput('answer', config.room, attempt, answer, proof));
          signal.send(JSON.stringify({ type: 'answer', attempt, sdp: answer, proof: signed }));
        } catch {
          close();
        }
      })().catch(() => {});
    };
  }

  connect();
}

worker.startPiWebRtcHost = (config) => {
  void start(config).catch(() => {
    worker.piWebRtcHostStatus = { status: 'error', error: 'Unable to initialize WebRTC' };
  });
};
