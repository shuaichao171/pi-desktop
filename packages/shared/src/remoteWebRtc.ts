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
  | { kind: 'http'; id: number; path: string; method: 'GET' | 'POST'; authorization?: string; body?: string }
  | { kind: 'response'; id: number; status: number; body: string }
  | { kind: 'open'; path: string }
  | { kind: 'opened' }
  | { kind: 'message'; data: string }
  | { kind: 'close'; code?: number; reason?: string };

const CHUNK_CHARS = 12 * 1024;
const BUFFER_HIGH_WATER = 256 * 1024;

/** Ordered, bounded framing for both browser and React Native data channels. */
export function createWebRtcFrames(
  channel: RtcDataChannel,
  onFrame: (frame: WebRtcFrame) => void,
  onClose: () => void,
  onReceiveProgress?: () => void,
): { send(frame: WebRtcFrame): void; close(): void } {
  const maxFrameChars = REMOTE_MAX_MESSAGE_BYTES * 2 + 1_024;
  let remaining: string[] = [];
  let receivedChars = 0;
  let queuedChars = 0;
  let sending = Promise.resolve();
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    remaining = [];
    onClose();
  };
  const close = () => {
    finish();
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
      close();
      return;
    }
    receivedChars += chunk.length - 1;
    if (receivedChars > maxFrameChars) {
      close();
      return;
    }
    remaining.push(chunk.slice(1));
    onReceiveProgress?.();
    if (chunk[0] === '+') return;
    const message = remaining.join('');
    remaining = [];
    receivedChars = 0;
    try {
      const frame = JSON.parse(message) as WebRtcFrame;
      if (!frame || typeof frame.kind !== 'string') throw new Error('Invalid WebRTC frame');
      onFrame(frame);
    } catch {
      close();
    }
  });
  channel.addEventListener('close', finish);
  channel.addEventListener('error', close);

  return {
    close,
    send(frame) {
      if (closed) return;
      const data = JSON.stringify(frame);
      queuedChars += data.length;
      if (data.length > maxFrameChars || queuedChars > maxFrameChars * 2) {
        close();
        return;
      }
      sending = sending.then(async () => {
        for (let offset = 0; offset < data.length && !closed;) {
          const started = Date.now();
          while (!closed && channel.bufferedAmount > BUFFER_HIGH_WATER) {
            if (Date.now() - started > 20_000) throw new Error('WebRTC send stalled');
            await new Promise<void>((resolve) => setTimeout(resolve, 20));
          }
          if (closed) return;
          const limit = Math.min(offset + CHUNK_CHARS, data.length);
          const last = data.charCodeAt(limit - 1);
          // Keep a UTF-16 surrogate pair together when sending through native UTF-8 encoders.
          const end = limit < data.length && last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
          channel.send((end === data.length ? '.' : '+') + data.slice(offset, end));
          offset = end;
        }
      }).catch(close).finally(() => { queuedChars -= data.length; });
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
