import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { ed25519, x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import {
  RELAY_KEY_PATTERN, RELAY_PROTOCOL, RELAY_ROOM_PATTERN, RELAY_SIGNATURE_PATTERN,
  type RemoteRelayRoute,
} from './remoteRelay.ts';

// A framing chunk is at most 12 Ki UTF-16 units (36 KiB UTF-8). The bound also
// keeps the base64 ciphertext comfortably below the relay's 100 KiB packet limit.
export const RELAY_MAX_CHUNK_BYTES = 40 * 1024;
const MAX_SEQUENCE = 0xffff_ffff;
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const MAX_CIPHERTEXT_BYTES = RELAY_MAX_CHUNK_BYTES + 16;

export interface RelayClientHello {
  readonly kind: 'client-hello';
  readonly publicKey: string;
  readonly nonce: string;
  readonly proof: string;
}

export interface RelayHostHello {
  readonly kind: 'host-hello';
  readonly publicKey: string;
  readonly nonce: string;
  readonly signature: string;
}

export interface RelaySealedChunk {
  readonly kind: 'sealed';
  readonly seq: number;
  /** Canonical RFC 4648 base64, including required padding. */
  readonly data: string;
}

export interface RelayCipher {
  seal(text: string): RelaySealedChunk;
  open(payload: unknown): string;
  destroy(): void;
}

/** Cryptographic randomness is supplied by Node crypto or the mobile native API. */
export type RelayRandom32 = () => Uint8Array;

function invalid(): Error { return new Error('Invalid encrypted relay message'); }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireHex(value: unknown, pattern = RELAY_KEY_PATTERN): asserts value is string {
  if (typeof value !== 'string' || !pattern.test(value)) throw invalid();
}

function requireContext(room: string, id: string): void {
  requireHex(room, RELAY_ROOM_PATTERN);
  requireHex(id, RELAY_ROOM_PATTERN);
}

function randomBytes(random32: RelayRandom32): Uint8Array {
  const value = random32();
  if (!(value instanceof Uint8Array) || value.length !== 32) throw new Error('Relay requires 32 secure random bytes');
  return new Uint8Array(value);
}

// Hermes does not provide TextEncoder/TextDecoder on all supported runtimes.
// Preserve emoji and BOMs, replace lone UTF-16 surrogates, reject invalid UTF-8.
function utf8(text: string): Uint8Array {
  const output: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let point = text.codePointAt(i)!;
    if (point > 0xffff) i++;
    else if (point >= 0xd800 && point <= 0xdfff) point = 0xfffd;
    if (point < 0x80) output.push(point);
    else if (point < 0x800) output.push(0xc0 | (point >> 6), 0x80 | (point & 63));
    else if (point < 0x10000) output.push(0xe0 | (point >> 12), 0x80 | ((point >> 6) & 63), 0x80 | (point & 63));
    else output.push(0xf0 | (point >> 18), 0x80 | ((point >> 12) & 63), 0x80 | ((point >> 6) & 63), 0x80 | (point & 63));
  }
  return Uint8Array.from(output);
}

function fromUtf8(bytes: Uint8Array): string {
  const output: string[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const first = bytes[i]!;
    if (first < 0x80) { output.push(String.fromCharCode(first)); continue; }
    const extra = first >= 0xc2 && first <= 0xdf ? 1 : first >= 0xe0 && first <= 0xef ? 2
      : first >= 0xf0 && first <= 0xf4 ? 3 : 0;
    if (!extra || i + extra >= bytes.length) throw invalid();
    let point = first & (extra === 1 ? 31 : extra === 2 ? 15 : 7);
    for (let offset = 1; offset <= extra; offset++) {
      const next = bytes[i + offset]!;
      if (next < 0x80 || next > 0xbf) throw invalid();
      point = point * 64 + (next & 63);
    }
    if (point < (extra === 1 ? 0x80 : extra === 2 ? 0x800 : 0x10000)
      || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) throw invalid();
    output.push(String.fromCodePoint(point));
    i += extra;
  }
  return output.join('');
}

function canonical(parts: readonly unknown[]): Uint8Array { return utf8(JSON.stringify(parts)); }

function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  let part = '';
  for (let offset = 0; offset < bytes.length; offset += 3) {
    const first = bytes[offset]!;
    const second = bytes[offset + 1] ?? 0;
    const third = bytes[offset + 2] ?? 0;
    part += BASE64[first >> 2]! + BASE64[((first & 3) << 4) | (second >> 4)]!
      + (offset + 1 < bytes.length ? BASE64[((second & 15) << 2) | (third >> 6)]! : '=')
      + (offset + 2 < bytes.length ? BASE64[third & 63]! : '=');
    if (part.length >= 16_384) { parts.push(part); part = ''; }
  }
  parts.push(part);
  return parts.join('');
}

/** Bounded canonical decoding; permissive platform decoders accept ambiguous encodings. */
function fromBase64(value: string): Uint8Array {
  if (value.length < 24 || value.length % 4 || value.length > Math.ceil(MAX_CIPHERTEXT_BYTES / 3) * 4) throw invalid();
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const size = value.length / 4 * 3 - padding;
  if (size < 16 || size > MAX_CIPHERTEXT_BYTES) throw invalid();
  const bytes = new Uint8Array(size);
  let written = 0;
  for (let offset = 0; offset < value.length; offset += 4) {
    const last = offset + 4 === value.length;
    const a = BASE64.indexOf(value[offset]!);
    const b = BASE64.indexOf(value[offset + 1]!);
    const c = last && padding === 2 ? 0 : BASE64.indexOf(value[offset + 2]!);
    const d = last && padding ? 0 : BASE64.indexOf(value[offset + 3]!);
    if (a < 0 || b < 0 || c < 0 || d < 0
      || (last && padding === 2 && (b & 15) !== 0)
      || (last && padding === 1 && (c & 3) !== 0)) throw invalid();
    bytes[written++] = (a << 2) | (b >> 4);
    if (written < size) bytes[written++] = (b << 4) | (c >> 2);
    if (written < size) bytes[written++] = (c << 6) | d;
  }
  return bytes;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i]! ^ b[i]!;
  return difference === 0;
}

function clientProofInput(room: string, id: string, hello: Pick<RelayClientHello, 'publicKey' | 'nonce'>): Uint8Array {
  return canonical([RELAY_PROTOCOL, 'client-hello', room, id, hello.publicKey, hello.nonce]);
}

function transcript(room: string, id: string, client: RelayClientHello, host: Pick<RelayHostHello, 'publicKey' | 'nonce'>): Uint8Array {
  return canonical([RELAY_PROTOCOL, 'handshake', room, id, client.publicKey, client.nonce, client.proof, host.publicKey, host.nonce]);
}

function clientHello(value: unknown): RelayClientHello {
  if (!record(value) || value.kind !== 'client-hello'
    || Object.keys(value).some((key) => !['kind', 'publicKey', 'nonce', 'proof'].includes(key))) throw invalid();
  requireHex(value.publicKey); requireHex(value.nonce); requireHex(value.proof);
  return { kind: 'client-hello', publicKey: value.publicKey, nonce: value.nonce, proof: value.proof };
}

function hostHello(value: unknown): RelayHostHello {
  if (!record(value) || value.kind !== 'host-hello'
    || Object.keys(value).some((key) => !['kind', 'publicKey', 'nonce', 'signature'].includes(key))) throw invalid();
  requireHex(value.publicKey); requireHex(value.nonce); requireHex(value.signature, RELAY_SIGNATURE_PATTERN);
  return { kind: 'host-hello', publicKey: value.publicKey, nonce: value.nonce, signature: value.signature };
}

/** This capability is safe to send to the relay; it cannot derive the pairing key. */
export function relayJoinToken(key: string): string {
  requireHex(key);
  const secret = hexToBytes(key);
  try { return bytesToHex(hmac(sha256, secret, canonical([RELAY_PROTOCOL, 'join-authorization']))); }
  finally { secret.fill(0); }
}

function cipher(shared: Uint8Array, pairingKey: Uint8Array, handshake: Uint8Array, role: 'client' | 'host'): RelayCipher {
  const transcriptHash = bytesToHex(sha256(handshake));
  const salt = hmac(sha256, pairingKey, handshake);
  const key = (direction: string) => hkdf(sha256, shared, salt, canonical([RELAY_PROTOCOL, 'key', transcriptHash, direction]), 32);
  const clientToHost = key('client-to-host');
  const hostToClient = key('host-to-client');
  salt.fill(0);
  const sendKey = role === 'client' ? clientToHost : hostToClient;
  const receiveKey = role === 'client' ? hostToClient : clientToHost;
  const sendDirection = role === 'client' ? 'client-to-host' : 'host-to-client';
  const receiveDirection = role === 'client' ? 'host-to-client' : 'client-to-host';
  let sendSequence = 0;
  let receiveSequence = 0;
  let destroyed = false;
  const destroy = () => { destroyed = true; sendKey.fill(0); receiveKey.fill(0); };
  const nonce = (seq: number) => {
    const value = new Uint8Array(12);
    new DataView(value.buffer).setUint32(8, seq, false);
    return value;
  };
  const aad = (direction: string, seq: number) => canonical([RELAY_PROTOCOL, 'data', transcriptHash, direction, seq]);
  return {
    destroy,
    seal(text) {
      if (destroyed) throw new Error('Relay cipher is closed');
      let plaintext: Uint8Array | undefined;
      try {
        if (typeof text !== 'string' || text.length > RELAY_MAX_CHUNK_BYTES || sendSequence > MAX_SEQUENCE) throw invalid();
        plaintext = utf8(text);
        if (plaintext.length > RELAY_MAX_CHUNK_BYTES) throw invalid();
        const seq = sendSequence++;
        const encrypted = chacha20poly1305(sendKey, nonce(seq), aad(sendDirection, seq)).encrypt(plaintext);
        return { kind: 'sealed', seq, data: toBase64(encrypted) };
      } catch (error) { destroy(); throw error; }
      finally { plaintext?.fill(0); }
    },
    open(payload) {
      if (destroyed) throw new Error('Relay cipher is closed');
      let plaintext: Uint8Array | undefined;
      try {
        if (!record(payload) || payload.kind !== 'sealed' || payload.seq !== receiveSequence
          || !Number.isSafeInteger(payload.seq) || receiveSequence > MAX_SEQUENCE
          || Object.keys(payload).some((key) => !['kind', 'seq', 'data'].includes(key))
          || typeof payload.data !== 'string') throw invalid();
        plaintext = chacha20poly1305(receiveKey, nonce(receiveSequence), aad(receiveDirection, receiveSequence))
          .decrypt(fromBase64(payload.data));
        const text = fromUtf8(plaintext);
        receiveSequence++;
        return text;
      } catch { destroy(); throw invalid(); }
      finally { plaintext?.fill(0); }
    },
  };
}

export function createRelayClientHandshake(route: RemoteRelayRoute, id: string, random32: RelayRandom32): {
  readonly hello: RelayClientHello;
  finish(value: unknown): RelayCipher;
  destroy(): void;
} {
  requireContext(route.room, id); requireHex(route.key); requireHex(route.hostPublicKey);
  // Capture the scanned identity and context before waiting for network input.
  const room = route.room;
  const pinnedPublicKey = route.hostPublicKey;
  const pairingKey = hexToBytes(route.key);
  const secret = randomBytes(random32);
  let finished = false;
  const destroy = () => { finished = true; secret.fill(0); pairingKey.fill(0); };
  let hello: RelayClientHello;
  try {
    const publicKey = bytesToHex(x25519.getPublicKey(secret));
    const nonce = bytesToHex(randomBytes(random32));
    const proof = bytesToHex(hmac(sha256, pairingKey, clientProofInput(room, id, { publicKey, nonce })));
    hello = Object.freeze({ kind: 'client-hello', publicKey, nonce, proof });
  } catch (error) { destroy(); throw error; }
  return {
    hello,
    destroy,
    finish(value) {
      if (finished) throw new Error('Relay handshake is closed');
      let shared: Uint8Array | undefined;
      try {
        const host = hostHello(value);
        const input = transcript(room, id, hello, host);
        if (!ed25519.verify(host.signature, input, pinnedPublicKey, { zip215: false })) throw invalid();
        // Noble rejects low-order public keys whose X25519 shared secret is zero.
        shared = x25519.getSharedSecret(secret, host.publicKey);
        return cipher(shared, pairingKey, input, 'client');
      } catch { throw invalid(); }
      finally { shared?.fill(0); destroy(); }
    },
  };
}

export function createRelayHostHandshake(
  config: { readonly room: string; readonly key: string; readonly sign: (message: Uint8Array) => Uint8Array },
  id: string,
  value: unknown,
  random32: RelayRandom32,
): { readonly hello: RelayHostHello; readonly cipher: RelayCipher } {
  requireContext(config.room, id); requireHex(config.key);
  const client = clientHello(value);
  const pairingKey = hexToBytes(config.key);
  let secret: Uint8Array | undefined;
  let shared: Uint8Array | undefined;
  try {
    const expected = hmac(sha256, pairingKey, clientProofInput(config.room, id, client));
    if (!equalBytes(expected, hexToBytes(client.proof))) throw invalid();
    secret = randomBytes(random32);
    shared = x25519.getSharedSecret(secret, client.publicKey);
    const unsigned = { publicKey: bytesToHex(x25519.getPublicKey(secret)), nonce: bytesToHex(randomBytes(random32)) };
    const input = transcript(config.room, id, client, unsigned);
    const signature = config.sign(input);
    if (!(signature instanceof Uint8Array) || signature.length !== 64) throw invalid();
    return {
      hello: Object.freeze({ kind: 'host-hello', ...unsigned, signature: bytesToHex(signature) }),
      cipher: cipher(shared, pairingKey, input, 'host'),
    };
  } finally { secret?.fill(0); shared?.fill(0); pairingKey.fill(0); }
}
