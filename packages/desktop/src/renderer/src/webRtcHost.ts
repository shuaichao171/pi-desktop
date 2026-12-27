import type { UiRemoteAccessState } from '@pidesktop/shared/remoteAccess';
import { createWebRtcDownlinkCodec } from '@pidesktop/shared/remoteWebRtcCompression';
import {
  createWebRtcFrames,
  gatherWebRtcCandidates,
  sameWebRtcProof,
  WEBRTC_CHANNEL_LABEL,
  WEBRTC_ICE_PROTOCOL,
  WEBRTC_MAX_ICE_CANDIDATES,
  WEBRTC_ROOM_PATTERN,
  normalizeWebRtcIceCandidate,
  webRtcCandidateProofInput,
  webRtcCandidateUsernameFragment,
  webRtcIceUsernameFragment,
  webRtcNegotiationProofInput,
  webRtcRestartProofInput,
  webRtcSignalProofInput,
  webRtcFailureCode,
  type RtcDataChannel,
  type WebRtcHostConfig,
  type WebRtcIceCandidate,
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

export function bridgeChannel(channel: RTCDataChannel, port: number, onClose: () => void, onActivity?: () => void): void {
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
  }, onActivity, codec);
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
  interface PeerSession {
    peer: RTCPeerConnection;
    signal: WebSocket;
    trickle: boolean;
    generation: number;
    offerProof: string;
    answerSent: boolean;
    sendSequence: number;
    sendBudget: number;
    receiveSequence: number;
    receiveEnded: boolean;
    sendEnded: boolean;
    endQueued: boolean;
    gatheringStarted: boolean;
    candidates: (WebRtcIceCandidate | null)[];
    sending: Promise<void>;
    localFragment?: string;
    opened: boolean;
    closed: boolean;
    restartRequested: boolean;
    unopened?: ReturnType<typeof setTimeout>;
    recovering?: ReturnType<typeof setTimeout>;
    disconnected?: ReturnType<typeof setTimeout>;
    close(): void;
  }
  const peers = new Map<string, PeerSession>();
  const recent = new Map<string, number>();
  let retryDelay = 1_000;

  const sendCandidates = (attempt: string, session: PeerSession) => {
    if (!session.answerSent || session.closed) return;
    const generation = session.generation;
    const offerProof = session.offerProof;
    const candidates = session.candidates.splice(0);
    session.sending = session.sending.then(async () => {
      for (const candidate of candidates) {
        if (session.closed || session.generation !== generation) return;
        if (session.sendEnded) continue;
        if (session.sendSequence >= WEBRTC_MAX_ICE_CANDIDATES) throw new Error('ICE candidate limit');
        const sequence = session.sendSequence++;
        const proof = await sign('Ed25519', signingKey,
          webRtcCandidateProofInput('desktop', config.room, attempt, generation, sequence, candidate, offerProof));
        if (session.closed || session.generation !== generation) return;
        // Losing signaling need not interrupt an established data channel.
        // A later failed path/restart request will close it if recovery is needed.
        if (session.signal.readyState !== WebSocket.OPEN) {
          if (!session.opened) session.close();
          return;
        }
        session.signal.send(JSON.stringify({ type: 'candidate', attempt, generation, sequence, candidate, proof }));
        if (candidate === null) session.sendEnded = true;
      }
    }).catch(() => {
      if (session.generation === generation && (!session.opened || session.signal.readyState === WebSocket.OPEN)) session.close();
    });
  };

  const clearRecoveryTimer = (session: PeerSession) => {
    clearTimeout(session.recovering);
    session.recovering = undefined;
  };
  const armRecoveryTimer = (session: PeerSession, durationMs: number) => {
    clearRecoveryTimer(session);
    session.recovering = setTimeout(session.close, durationMs);
  };

  const requestRestart = (attempt: string, session: PeerSession, fromOnline = false) => {
    if (session.closed || !session.opened) return;
    if (!session.trickle || session.signal.readyState !== WebSocket.OPEN) {
      if (!fromOnline) session.close();
      return;
    }
    if (!session.answerSent) return;
    if (session.restartRequested) {
      if (!fromOnline && !session.recovering) armRecoveryTimer(session, 30_000);
      return;
    }
    session.restartRequested = true;
    const generation = session.generation;
    // Advisory browser online events may fire while the existing path is healthy
    // (or while the phone's signaling closed independently). Only arm a close
    // deadline when ICE itself reported disconnection/failure.
    if (!fromOnline) armRecoveryTimer(session, 30_000);
    void sign('Ed25519', signingKey, webRtcRestartProofInput(config.room, attempt, generation, session.offerProof))
      .then((proof) => {
        if (!session.closed && session.generation === generation && session.signal.readyState === WebSocket.OPEN) {
          session.signal.send(JSON.stringify({ type: 'restart-request', attempt, generation, proof }));
        }
      }).catch(() => { if (!fromOnline) session.close(); });
  };

  const newSession = (attempt: string, signal: WebSocket, iceServers: RTCIceServer[], trickle: boolean): PeerSession => {
    const peer = new RTCPeerConnection({ iceServers });
    const session: PeerSession = {
      peer, signal, trickle, generation: 0, offerProof: '', answerSent: false,
      sendSequence: 0, sendBudget: 0, receiveSequence: 0, receiveEnded: false, sendEnded: false,
      endQueued: false, gatheringStarted: false,
      candidates: [], sending: Promise.resolve(), opened: false, closed: false, restartRequested: false,
      close() {
        if (session.closed) return;
        session.closed = true;
        clearTimeout(session.unopened);
        clearRecoveryTimer(session);
        clearTimeout(session.disconnected);
        session.disconnected = undefined;
        session.candidates.length = 0;
        if (peers.get(attempt) === session) peers.delete(attempt);
        peer.close();
      },
    };
    session.unopened = setTimeout(session.close, 35_000);
    peers.set(attempt, session);
    const observeState = () => {
      if (session.closed) return;
      if (peer.connectionState === 'closed') { session.close(); return; }
      if (peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed') {
        clearTimeout(session.disconnected);
        session.disconnected = undefined;
        if (session.answerSent && !session.restartRequested) clearRecoveryTimer(session);
      } else if (peer.iceConnectionState === 'disconnected' && session.opened && !session.disconnected) {
        session.disconnected = setTimeout(() => {
          session.disconnected = undefined;
          requestRestart(attempt, session);
        }, 2_000);
      }
      if (peer.connectionState === 'failed' || peer.iceConnectionState === 'failed') {
        if (session.opened) requestRestart(attempt, session);
        else session.close();
      }
    };
    peer.onconnectionstatechange = observeState;
    peer.oniceconnectionstatechange = observeState;
    if (trickle) peer.onicegatheringstatechange = () => {
      if (!session.closed && session.localFragment && peer.iceGatheringState === 'gathering' &&
          webRtcIceUsernameFragment(peer.localDescription?.sdp ?? '') === session.localFragment) session.gatheringStarted = true;
    };
    if (trickle) peer.onicecandidate = ({ candidate }) => {
      if (session.closed || session.endQueued || !session.localFragment) return;
      if (session.signal.readyState !== WebSocket.OPEN) {
        if (!session.opened) session.close();
        return;
      }
      const normalized = normalizeWebRtcIceCandidate(candidate ? candidate.toJSON() : null);
      if (normalized === undefined) { session.close(); return; }
      const fragment = normalized && webRtcCandidateUsernameFragment(normalized);
      const currentFragment = webRtcIceUsernameFragment(peer.localDescription?.sdp ?? '');
      if (fragment ? fragment !== session.localFragment : currentFragment !== session.localFragment) return;
      if (normalized === null) {
        if (!session.gatheringStarted || currentFragment !== session.localFragment || peer.iceGatheringState !== 'complete') return;
      } else {
        session.gatheringStarted = true;
      }
      // Include candidates already waiting for async Ed25519 signing in the
      // budget, and reserve one slot for the end marker.
      if (session.sendBudget >= WEBRTC_MAX_ICE_CANDIDATES - (normalized === null ? 0 : 1)) return;
      session.sendBudget++;
      if (normalized === null) session.endQueued = true;
      session.candidates.push(normalized);
      sendCandidates(attempt, session);
    };
    peer.ondatachannel = ({ channel }) => {
      if (channel.label !== WEBRTC_CHANNEL_LABEL) { channel.close(); return; }
      peer.ondatachannel = ({ channel: unexpected }) => unexpected.close();
      const opened = () => { session.opened = true; clearTimeout(session.unopened); };
      if (channel.readyState === 'open') opened();
      else channel.addEventListener('open', opened, { once: true });
      bridgeChannel(channel, config.localPort, session.close, () => {
        if (
          !session.closed &&
          session.answerSent &&
          !session.restartRequested &&
          (peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed')
        ) {
          clearRecoveryTimer(session);
        }
      });
    };
    return session;
  };

  async function handleMessage(signal: WebSocket, msg: Record<string, any>): Promise<void> {
    const { attempt, proof } = msg;
    if (typeof attempt !== 'string' || !WEBRTC_ROOM_PATTERN.test(attempt) || typeof proof !== 'string') return;
    let session = peers.get(attempt);
    if (msg.type === 'candidate') {
      if (!session?.trickle || session.signal !== signal || session.closed) return;
      if (Number.isSafeInteger(msg.generation) && msg.generation < session.generation) return;
      const candidate = normalizeWebRtcIceCandidate(msg.candidate);
      if (msg.generation !== session.generation || !Number.isSafeInteger(msg.sequence) ||
          msg.sequence !== session.receiveSequence || msg.sequence >= WEBRTC_MAX_ICE_CANDIDATES ||
          session.receiveEnded || candidate === undefined) { session.close(); return; }
      const expected = await sign('HMAC', offerKey,
        webRtcCandidateProofInput('mobile', config.room, attempt, session.generation, msg.sequence, candidate, session.offerProof));
      if (session.closed) return;
      if (!sameWebRtcProof(proof, expected)) { session.close(); return; }
      const fragment = candidate && webRtcCandidateUsernameFragment(candidate);
      if (fragment && fragment !== webRtcIceUsernameFragment(session.peer.remoteDescription?.sdp ?? '')) { session.close(); return; }
      session.receiveSequence++;
      session.receiveEnded = candidate === null;
      // Ignore a single rejected candidate (e.g. unsupported mDNS or IP family)
      // so remaining authenticated candidates can still establish a path.
      try {
        await session.peer.addIceCandidate(candidate ?? undefined);
      } catch {
        return;
      }
      return;
    }
    const { sdp, iceServers } = msg;
    if (msg.type !== 'offer' || typeof sdp !== 'string' || !sdp || sdp.length > 50_000 || !Array.isArray(iceServers)) return;
    const trickle = msg.iceProtocol === WEBRTC_ICE_PROTOCOL;
    const generation = trickle ? msg.generation : 0;
    if (trickle && (!Number.isSafeInteger(generation) || generation < 0)) return;
    if (session && (session.signal !== signal || !trickle || !session.trickle || generation !== session.generation + 1)) return;
    if (!session && generation !== 0) return;
    const expected = await sign('HMAC', offerKey, trickle
      ? webRtcNegotiationProofInput('offer', config.room, attempt, generation, sdp)
      : webRtcSignalProofInput('offer', config.room, attempt, sdp));
    if (!sameWebRtcProof(proof, expected)) return;
    if (!session) {
      const now = Date.now();
      for (const [id, expires] of recent) if (expires < now) recent.delete(id);
      if (recent.has(attempt) || recent.size >= 256 || peers.size >= MAX_PEERS) return;
      recent.set(attempt, now + 60_000);
      session = newSession(attempt, signal, iceServers, trickle);
    }
    const current = session;
    try {
      current.generation = generation;
      current.offerProof = proof;
      current.answerSent = false;
      current.sendSequence = current.receiveSequence = 0;
      current.sendBudget = 0;
      current.sendEnded = current.receiveEnded = false;
      current.endQueued = false;
      current.gatheringStarted = false;
      current.localFragment = undefined;
      current.restartRequested = false;
      current.candidates.length = 0;
      clearRecoveryTimer(current);
      clearTimeout(current.disconnected);
      current.disconnected = undefined;
      if (generation > 0) armRecoveryTimer(current, 35_000);
      current.peer.setConfiguration({ iceServers });
      await current.peer.setRemoteDescription({ type: 'offer', sdp });
      const description = await current.peer.createAnswer();
      if (current.closed) return;
      // Know the new generation before setLocalDescription can emit native
      // candidates; late callbacks from the old local SDP must never be re-signed.
      current.localFragment = webRtcIceUsernameFragment(description.sdp ?? '');
      await current.peer.setLocalDescription(description);
      if (!trickle) await gatherWebRtcCandidates(current.peer);
      const answer = current.peer.localDescription?.sdp;
      if (!answer || current.closed || signal.readyState !== WebSocket.OPEN) throw new Error('WebRTC answer unavailable');
      const signed = await sign('Ed25519', signingKey, trickle
        ? webRtcNegotiationProofInput('answer', config.room, attempt, generation, answer, proof)
        : webRtcSignalProofInput('answer', config.room, attempt, answer, proof));
      if (current.closed) return;
      signal.send(JSON.stringify({ type: 'answer', attempt, sdp: answer, proof: signed, ...(trickle ? { generation } : {}) }));
      current.answerSent = true;
      if (trickle) sendCandidates(attempt, current);
    } catch { current.close(); }
  }

  let activeSignal: WebSocket | null = null;
  let activeHeartbeat: ReturnType<typeof setInterval> | null = null;

  // Browser online events cover desktop interface changes; ICE state changes
  // also request recovery when an interface disappears without an online event.
  // Also probe the signaling socket so a silent NAT/IP change does not leave it zombie 'online'.
  globalThis.addEventListener('online', () => {
    for (const [attempt, session] of peers) requestRestart(attempt, session, true);
    if (activeHeartbeat !== null && activeSignal?.readyState === WebSocket.OPEN) {
      try { activeSignal.send(JSON.stringify({ type: 'ping' })); } catch { activeSignal.close(); }
    }
  });

  function connect(): void {
    const signal = new WebSocket(config.signalingUrl);
    activeSignal = signal;
    const deadline = setTimeout(() => signal.close(), 10_000);
    let lastReceived = Date.now();
    const clearHeartbeat = () => {
      if (activeHeartbeat !== null) {
        clearInterval(activeHeartbeat);
        activeHeartbeat = null;
      }
    };
    signal.onopen = () => {
      lastReceived = Date.now();
      signal.send(JSON.stringify({
        type: 'host', room: config.room, token: config.registrationToken, joinToken: config.joinToken,
        iceProtocol: WEBRTC_ICE_PROTOCOL, heartbeat: true,
      }));
    };
    signal.onclose = () => {
      clearTimeout(deadline);
      clearHeartbeat();
      if (activeSignal === signal) activeSignal = null;
      worker.piWebRtcHostStatus = { status: 'error', error: 'WebRTC signaling disconnected' };
      setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 15_000);
    };
    const processing = new Map<string, Promise<void>>();
    signal.onmessage = (event) => {
      lastReceived = Date.now();
      try {
        if (typeof event.data !== 'string') return;
        const msg = JSON.parse(event.data);
        if (msg.type === 'pong') return;
        if (msg.type === 'registered') {
          clearTimeout(deadline);
          clearHeartbeat();
          worker.piWebRtcHostStatus = { status: 'online', error: null };
          retryDelay = 1_000;
          // Older servers reject JSON pings as invalid negotiations.
          if (msg.heartbeat !== true) return;
          activeHeartbeat = setInterval(() => {
            if (signal.readyState !== WebSocket.OPEN) { clearHeartbeat(); return; }
            if (Date.now() - lastReceived > 70_000) {
              clearHeartbeat();
              signal.close();
              return;
            }
            try { signal.send(JSON.stringify({ type: 'ping' })); } catch { signal.close(); }
          }, 25_000);
          return;
        }
        const attempt = msg.attempt;
        if (typeof attempt !== 'string' || !WEBRTC_ROOM_PATTERN.test(attempt)) return;
        if (!processing.has(attempt) && processing.size >= MAX_PEERS) return;
        const next = (processing.get(attempt) ?? Promise.resolve()).then(() => handleMessage(signal, msg))
          .catch(() => peers.get(attempt)?.close()).finally(() => { if (processing.get(attempt) === next) processing.delete(attempt); });
        processing.set(attempt, next);
      } catch { /* Invalid signaling never escapes into the renderer. */ }
    };
  }

  connect();
}

worker.startPiWebRtcHost = (config) => {
  void start(config).catch(() => {
    worker.piWebRtcHostStatus = { status: 'error', error: 'Unable to initialize WebRTC' };
  });
};
