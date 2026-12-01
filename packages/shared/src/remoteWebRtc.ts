import { REMOTE_MAX_MESSAGE_BYTES } from './remoteAccess.ts';

export interface RemoteWebRtcRoute {
  readonly signalingUrl: string;
  readonly room: string;
  readonly hostPublicKey: string;
  readonly key?: string;
}

export interface RtcIceServer {
  readonly urls: string[];
  readonly username?: string;
  readonly credential?: string;
}

export interface WebRtcHostConfig {
  readonly signalingUrl: string;
  readonly registrationToken: string;
  readonly joinToken: string;
  readonly room: string;
  readonly key: string;
  readonly signingKey: string;
  readonly localPort: number;
}

export const WEBRTC_ROOM_PATTERN = /^[a-f0-9]{32}$/;
export const WEBRTC_KEY_PATTERN = /^[a-f0-9]{64}$/;
export const WEBRTC_SIGNATURE_PATTERN = /^[a-f0-9]{128}$/;
export const WEBRTC_CONNECT_TIMEOUT_MS = 35_000;
export const WEBRTC_CHANNEL_LABEL = 'pi-desktop-remote-v2';
export const WEBRTC_JOIN_TOKEN_CONTEXT = `${WEBRTC_CHANNEL_LABEL}:join-authorization`;
export const WEBRTC_ICE_PROTOCOL = 'trickle-v1';
export const WEBRTC_MAX_ICE_CANDIDATES = 128;

/** Canonical wire shape shared by native and browser WebRTC implementations. */
export interface WebRtcIceCandidate {
  readonly candidate: string;
  readonly sdpMid: string | null;
  readonly sdpMLineIndex: number | null;
  readonly usernameFragment: string | null;
}

/** undefined is malformed; null is the end-of-candidates indication. */
export function normalizeWebRtcIceCandidate(value: unknown): WebRtcIceCandidate | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== 'object') return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.candidate !== 'string' || item.candidate.length > 4_096 || /[\r\n]/.test(item.candidate)) return undefined;
  if (item.candidate === '') return null;
  if (!item.candidate.startsWith('candidate:')) return undefined;
  const mid = item.sdpMid ?? null;
  const index = item.sdpMLineIndex ?? null;
  const rawFragment = item.usernameFragment ?? null;
  if (mid !== null && (typeof mid !== 'string' || mid.length > 256)) return undefined;
  if (index !== null && (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index > 65_535)) return undefined;
  if (mid === null && index === null) return undefined;
  if (rawFragment !== null && (typeof rawFragment !== 'string' || rawFragment.length > 256)) return undefined;
  const fragment = rawFragment === '' ? null : rawFragment;
  return { candidate: item.candidate, sdpMid: mid as string | null, sdpMLineIndex: index as number | null, usernameFragment: fragment };
}

export function webRtcIceUsernameFragment(sdp: string): string | undefined {
  return /^a=ice-ufrag:([^\r\n]+)/m.exec(sdp)?.[1];
}

export function webRtcCandidateUsernameFragment(candidate: WebRtcIceCandidate): string | undefined {
  return candidate.usernameFragment || /(?:^|\s)ufrag\s+(\S+)/.exec(candidate.candidate)?.[1];
}

export function webRtcNegotiationProofInput(
  role: 'offer' | 'answer', room: string, attempt: string, generation: number, sdp: string, offerProof = '',
): string {
  return JSON.stringify([WEBRTC_CHANNEL_LABEL, WEBRTC_ICE_PROTOCOL, role, room, attempt, generation, offerProof, sdp]);
}

export function webRtcCandidateProofInput(
  role: 'mobile' | 'desktop', room: string, attempt: string, generation: number, sequence: number,
  candidate: WebRtcIceCandidate | null, offerProof: string,
): string {
  // Explicit field order prevents native toJSON/property ordering differences.
  const canonical = candidate === null ? null : normalizeWebRtcIceCandidate(candidate);
  if (canonical === undefined) throw new Error('Invalid WebRTC ICE candidate');
  return JSON.stringify([WEBRTC_CHANNEL_LABEL, WEBRTC_ICE_PROTOCOL, 'candidate', role, room, attempt, generation, sequence, offerProof, canonical]);
}

export function webRtcRestartProofInput(room: string, attempt: string, generation: number, offerProof: string): string {
  return JSON.stringify([WEBRTC_CHANNEL_LABEL, WEBRTC_ICE_PROTOCOL, 'restart-request', room, attempt, generation, offerProof]);
}

export function normalizeWebRtcSignalingUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== 'wss:' || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('WebRTC signaling requires a wss:// address without credentials or query parameters');
  }
  if (url.pathname === '/') url.pathname = '/webrtc';
  return url.href;
}

export function webRtcRemoteOrigin(room: string): string {
  return `https://${room}.webrtc.invalid`;
}

export function webRtcSignalProofInput(
  role: 'offer' | 'answer',
  room: string,
  attempt: string,
  sdp: string,
  offerProof = '',
): string {
  return JSON.stringify([WEBRTC_CHANNEL_LABEL, role, room, attempt, offerProof, sdp]);
}

export function sameWebRtcProof(a: string, b: string): boolean {
  if (a.length !== 64 || b.length !== 64) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

export interface RtcDataChannel {
  readonly readyState: string;
  readonly bufferedAmount: number;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}

export type WebRtcFrame =
  | { kind: 'http'; id: number; path: string; method: 'GET' | 'POST'; authorization?: string; body?: string; acceptEncoding?: string }
  | { kind: 'response'; id: number; status: number; body: string }
  | { kind: 'open'; path: string }
  | { kind: 'opened' }
  | { kind: 'message'; data: string }
  | { kind: 'close'; code?: number; reason?: string };

const CHUNK_CHARS = 12 * 1024;
const BUFFER_HIGH_WATER = 256 * 1024;
const SEND_IDLE_TIMEOUT_MS = 20_000;
const SEND_BUFFER_WAIT_MAX_MS = 120_000;

export interface WebRtcFrameCodec {
  encode?(data: string): string;
  decode?(data: string): string;
}

/** Stable diagnostic codes, never payload fragments or native exception text. */
export function webRtcFailureCode(error: Error): string {
  switch (error.message) {
    case 'WebRTC send stalled': return 'send-stalled';
    case 'WebRTC send buffer wait timed out': return 'send-buffer-timeout';
    case 'WebRTC session startup timed out': return 'session-startup-timeout';
    case 'WebRTC data channel failed': return 'data-channel-failed';
    case 'WebRTC send queue exceeded limit': return 'send-queue-limit';
    case 'WebRTC receive frame exceeded limit': return 'receive-frame-limit';
    default: return 'transport-failed';
  }
}

/** Ordered, bounded framing for both browser and React Native data channels. */
export function createWebRtcFrames(
  channel: RtcDataChannel,
  onFrame: (frame: WebRtcFrame) => void,
  onClose: (error?: Error) => void,
  onReceiveProgress?: () => void,
  codec?: WebRtcFrameCodec,
): { send(frame: WebRtcFrame): void; close(error?: Error): void } {
  const maxFrameChars = REMOTE_MAX_MESSAGE_BYTES * 2 + 1_024;
  let remaining: string[] = [];
  let receivedChars = 0;
  let queuedChars = 0;
  let sending = Promise.resolve();
  let closed = false;
  const finish = (error?: Error) => {
    if (closed) return;
    closed = true;
    remaining = [];
    onClose(error);
  };
  const close = (error?: Error) => {
    if (closed) return;
    finish(error);
    channel.close();
  };

  channel.addEventListener('message', (event) => {
    if (closed) return;
    const chunk = event.data;
    if (
      typeof chunk !== 'string' ||
      chunk.length < 2 ||
      chunk.length > CHUNK_CHARS + 1 ||
      (chunk[0] !== '+' && chunk[0] !== '.')
    ) {
      close(new Error('Invalid WebRTC chunk'));
      return;
    }
    receivedChars += chunk.length - 1;
    if (receivedChars > maxFrameChars) {
      close(new Error('WebRTC receive frame exceeded limit'));
      return;
    }
    remaining.push(chunk.slice(1));
    onReceiveProgress?.();
    if (chunk[0] === '+') return;
    const message = remaining.join('');
    remaining = [];
    receivedChars = 0;
    try {
      const decoded = codec?.decode ? codec.decode(message) : message;
      if (decoded.length > maxFrameChars) throw new Error('WebRTC receive frame exceeded limit');
      const frame = JSON.parse(decoded) as WebRtcFrame;
      if (!frame || typeof frame.kind !== 'string') throw new Error('Invalid WebRTC frame');
      onFrame(frame);
    } catch (error) {
      close(error instanceof Error && !(error instanceof SyntaxError) ? error : new Error('Invalid WebRTC frame'));
    }
  });
  channel.addEventListener('close', () => finish());
  channel.addEventListener('error', () => close(new Error('WebRTC data channel failed')));

  return {
    close,
    send(frame) {
      if (closed) return;
      const data = JSON.stringify(frame);
      queuedChars += data.length;
      if (data.length > maxFrameChars || queuedChars > maxFrameChars * 2) {
        close(new Error('WebRTC send queue exceeded limit'));
        return;
      }
      sending = sending.then(async () => {
        if (closed) return;
        // Compression is negotiated independently of framing. Keep queue limits
        // based on the original payload and preserve ordering across all frames.
        const wire = codec?.encode ? codec.encode(data) : data;
        if (wire.length > maxFrameChars) throw new Error('WebRTC encoded frame exceeded limit');
        for (let offset = 0; offset < wire.length && !closed;) {
          const started = Date.now();
          let lastProgressAt = started;
          let previousBuffered = channel.bufferedAmount;
          while (!closed) {
            const buffered = channel.bufferedAmount;
            if (buffered <= BUFFER_HIGH_WATER) break;
            const now = Date.now();
            // A slow relay can keep the buffer above the high-water mark while
            // still draining. Only a lack of progress is a stalled send.
            if (buffered < previousBuffered) lastProgressAt = now;
            previousBuffered = buffered;
            if (now - lastProgressAt >= SEND_IDLE_TIMEOUT_MS) throw new Error('WebRTC send stalled');
            // Bound each continuous wait, not the duration of a healthy large frame.
            if (now - started >= SEND_BUFFER_WAIT_MAX_MS) throw new Error('WebRTC send buffer wait timed out');
            await new Promise<void>((resolve) => setTimeout(resolve, 20));
          }
          if (closed) return;
          const limit = Math.min(offset + CHUNK_CHARS, wire.length);
          const last = wire.charCodeAt(limit - 1);
          // Keep a UTF-16 surrogate pair together when sending through native UTF-8 encoders.
          const end = limit < wire.length && last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
          channel.send((end === wire.length ? '.' : '+') + wire.slice(offset, end));
          offset = end;
        }
      }).catch((error: unknown) => {
        close(error instanceof Error ? error : new Error('WebRTC send failed'));
      }).finally(() => { queuedChars -= data.length; });
    },
  };
}

export interface IceGatheringPeer {
  readonly iceGatheringState: string;
  addEventListener(type: 'icegatheringstatechange', listener: () => void): void;
  removeEventListener(type: 'icegatheringstatechange', listener: () => void): void;
}

export function gatherWebRtcCandidates(peer: IceGatheringPeer): Promise<void> {
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (peer.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(finish, 5_000);
    peer.addEventListener('icegatheringstatechange', onChange);
    onChange();
  });
}

/** Returns the selected ICE candidate types as reported by Chromium or libwebrtc. */
export function webRtcPathFromStats(stats: ReadonlyMap<string, unknown>): 'direct' | 'relay' | undefined {
  for (const raw of stats.values()) {
    const item = raw as Record<string, unknown>;
    if (item.type !== 'transport' || typeof item.selectedCandidatePairId !== 'string') continue;
    const pair = stats.get(item.selectedCandidatePairId) as Record<string, unknown> | undefined;
    if (!pair || typeof pair.localCandidateId !== 'string' || typeof pair.remoteCandidateId !== 'string') continue;
    const local = stats.get(pair.localCandidateId) as Record<string, unknown> | undefined;
    const remote = stats.get(pair.remoteCandidateId) as Record<string, unknown> | undefined;
    if (local?.candidateType && remote?.candidateType) {
      return local.candidateType === 'relay' || remote.candidateType === 'relay' ? 'relay' : 'direct';
    }
  }
  return undefined;
}
