import {
  createWebRtcFrames,
  type RtcDataChannel,
  type WebRtcFrame,
  type WebRtcFrameCodec,
} from './remoteWebRtc.ts';
import type { RelayCipher } from './remoteRelayCrypto.ts';

export type RelayFrame = WebRtcFrame;
export type RelayFrameChannel = RtcDataChannel;
export type RelayFrameCodec = WebRtcFrameCodec;

export const RELAY_CHANNEL_MAX_PENDING = 16;
export const RELAY_CHANNEL_WINDOW_BYTES = 256 * 1024;
export const RELAY_CHANNEL_ACK_TIMEOUT_MS = 20_000;
const MAX_CHUNK_CHARS = 12 * 1024 + 1;
const MAX_CHUNK_ID = 0xffff_ffff;
type Listener = (event: { data?: unknown }) => void;

/**
 * Native React Native WebSocket does not implement bufferedAmount. Track chunks
 * acknowledged by the authenticated peer as well as native socket buffering so
 * a fast producer cannot fill the native send queue on a slow mobile network.
 * ACKs are encrypted and ordered along with data, but never reach the framer.
 */
export function createRelayChannel(options: {
  readonly cipher: RelayCipher;
  readonly send: (payload: unknown) => void;
  readonly bufferedAmount?: () => number;
  readonly onClose: (error?: Error) => void;
}): { readonly channel: RelayFrameChannel; receive(payload: unknown): void; close(error?: Error): void } {
  const listeners = new Map<string, Listener[]>();
  const pending = new Map<number, number>();
  let pendingBytes = 0;
  let nextSendId = 1;
  let nextReceiveId = 1;
  let nextAckId = 1;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = (error?: Error) => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    pending.clear();
    pendingBytes = 0;
    options.cipher.destroy();
    try { options.onClose(error); }
    finally {
      for (const listener of listeners.get('close') ?? []) listener({});
      listeners.clear();
    }
  };
  const resetDeadline = () => {
    clearTimeout(timer);
    if (!closed && pending.size) {
      timer = setTimeout(() => close(new Error('Relay acknowledgement stalled')), RELAY_CHANNEL_ACK_TIMEOUT_MS);
    }
  };
  const fail = () => close(new Error('Invalid relay channel packet'));
  const nativeBufferedAmount = () => {
    const value = options.bufferedAmount?.() ?? 0;
    return Number.isFinite(value) && value > 0 ? value : 0;
  };
  const channel: RelayFrameChannel = {
    get readyState() { return closed ? 'closed' : 'open'; },
    get bufferedAmount() {
      const amount = pendingBytes + nativeBufferedAmount();
      return pending.size >= RELAY_CHANNEL_MAX_PENDING ? Math.max(RELAY_CHANNEL_WINDOW_BYTES + 1, amount) : amount;
    },
    addEventListener(type, listener) {
      if (!closed) listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    close: () => close(),
    send(data) {
      if (closed) throw new Error('Relay channel closed');
      try {
        if (typeof data !== 'string' || data.length < 2 || data.length > MAX_CHUNK_CHARS
          || (data[0] !== '+' && data[0] !== '.') || nextSendId > MAX_CHUNK_ID) throw new Error('Invalid relay chunk');
        if (pending.size >= RELAY_CHANNEL_MAX_PENDING || pendingBytes > RELAY_CHANNEL_WINDOW_BYTES) {
          throw new Error('Relay send window exceeded');
        }
        const id = nextSendId++;
        const encrypted = options.cipher.seal(JSON.stringify({ kind: 'chunk', id, data }));
        // Base64 and the routing envelope are ASCII, so JSON length is its byte
        // length. Connection IDs always contain 32 hex digits. Include the
        // maximum masked WebSocket header instead of estimating from plaintext.
        const bytes = JSON.stringify({ type: 'packet', id: '0'.repeat(32), payload: encrypted }).length + 14;
        pending.set(id, bytes);
        pendingBytes += bytes;
        // Start before send: an in-process transport may synchronously receive ACK.
        if (pending.size === 1) resetDeadline();
        options.send(encrypted);
      } catch (error) {
        close(error instanceof Error ? error : new Error('Relay send failed'));
      }
    },
  };
  return {
    channel,
    close,
    receive(payload) {
      if (closed) return;
      try {
        const raw = options.cipher.open(payload);
        const envelope: unknown = JSON.parse(raw);
        if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) { fail(); return; }
        const item = envelope as Record<string, unknown>;
        if (!Number.isSafeInteger(item.id) || (item.id as number) < 1 || (item.id as number) > MAX_CHUNK_ID) { fail(); return; }
        if (item.kind === 'ack') {
          if (Object.keys(item).some((key) => !['kind', 'id'].includes(key)) || item.id !== nextAckId) { fail(); return; }
          const bytes = pending.get(nextAckId);
          if (bytes === undefined) { fail(); return; }
          pending.delete(nextAckId++);
          pendingBytes -= bytes;
          resetDeadline();
        } else if (item.kind === 'chunk') {
          if (Object.keys(item).some((key) => !['kind', 'id', 'data'].includes(key))
            || item.id !== nextReceiveId || typeof item.data !== 'string' || item.data.length < 2
            || item.data.length > MAX_CHUNK_CHARS || (item.data[0] !== '+' && item.data[0] !== '.')) { fail(); return; }
          nextReceiveId++;
          const messageListeners = listeners.get('message');
          if (!messageListeners?.length) { fail(); return; }
          for (const listener of messageListeners) {
            if (closed) break;
            listener({ data: item.data });
          }
          if (!closed) options.send(options.cipher.seal(JSON.stringify({ kind: 'ack', id: item.id })));
        } else fail();
      } catch { fail(); }
    },
  };
}

/**
 * Reuse the transport-independent bounded framing already used by remote access.
 * The channel adapter seals each chunk before sending it through the relay and
 * authenticates/decrypts it before delivering a message event here. Compression
 * therefore happens before encryption. No RTCPeerConnection is involved.
 */
export function createRelayFrames(
  channel: RelayFrameChannel,
  onFrame: (frame: RelayFrame) => void,
  onClose: (error?: Error) => void,
  onReceiveProgress?: () => void,
  codec?: RelayFrameCodec,
): { send(frame: RelayFrame): void; close(error?: Error): void } {
  return createWebRtcFrames(channel, onFrame, (error) => {
    onClose(error ? new Error(error.message.replaceAll('WebRTC', 'Relay')) : undefined);
  }, onReceiveProgress, codec);
}
