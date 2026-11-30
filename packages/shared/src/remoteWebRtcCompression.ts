import { deflateSync, Inflate, strFromU8 } from 'fflate';

export const WEBRTC_FRAME_ENCODING = 'deflate-base64-v1';

const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const COMPRESS_MIN_BYTES = 8 * 1024;
const INFLATE_INPUT_CHUNK_BYTES = 1024;
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function invalidFrame(reason: string): Error {
  return new Error(`Invalid compressed WebRTC frame: ${reason}`);
}

function toUtf8(data: string): Uint8Array | undefined {
  let size = 0;
  for (let i = 0; i < data.length; i++) {
    const point = data.codePointAt(i)!;
    size += point < 0x80 ? 1 : point < 0x800 ? 2 : point <= 0xffff ? 3 : 4;
    if (size > MAX_FRAME_BYTES) return undefined;
    if (point > 0xffff) i++;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (let i = 0; i < data.length; i++) {
    let point = data.codePointAt(i)!;
    if (point > 0xffff) i++;
    // Match TextEncoder for lone surrogates. JSON.stringify already escapes them.
    else if (point >= 0xd800 && point <= 0xdfff) point = 0xfffd;
    if (point < 0x80) bytes[offset++] = point;
    else if (point < 0x800) {
      bytes[offset++] = 0xc0 | (point >> 6);
      bytes[offset++] = 0x80 | (point & 63);
    } else if (point <= 0xffff) {
      bytes[offset++] = 0xe0 | (point >> 12);
      bytes[offset++] = 0x80 | ((point >> 6) & 63);
      bytes[offset++] = 0x80 | (point & 63);
    } else {
      bytes[offset++] = 0xf0 | (point >> 18);
      bytes[offset++] = 0x80 | ((point >> 12) & 63);
      bytes[offset++] = 0x80 | ((point >> 6) & 63);
      bytes[offset++] = 0x80 | (point & 63);
    }
  }
  return bytes;
}

function toBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  let chunk = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const first = bytes[i]!;
    const second = bytes[i + 1] ?? 0;
    const third = bytes[i + 2] ?? 0;
    chunk += BASE64[first >> 2]! + BASE64[((first & 3) << 4) | (second >> 4)]!
      + (i + 1 < bytes.length ? BASE64[((second & 15) << 2) | (third >> 6)]! : '=')
      + (i + 2 < bytes.length ? BASE64[third & 63]! : '=');
    if (chunk.length >= 16_384) {
      chunks.push(chunk);
      chunk = '';
    }
  }
  chunks.push(chunk);
  return chunks.join('');
}

function fromBase64(value: string): Uint8Array {
  if (!value.length || value.length % 4 !== 0 || value.length > Math.ceil(MAX_FRAME_BYTES / 3) * 4) {
    throw invalidFrame('invalid base64 length');
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const size = value.length / 4 * 3 - padding;
  if (size > MAX_FRAME_BYTES) throw invalidFrame('compressed data exceeds size limit');
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (let i = 0; i < value.length; i += 4) {
    const last = i + 4 === value.length;
    const a = BASE64.indexOf(value[i]!);
    const b = BASE64.indexOf(value[i + 1]!);
    const c = last && padding === 2 ? 0 : BASE64.indexOf(value[i + 2]!);
    const d = last && padding ? 0 : BASE64.indexOf(value[i + 3]!);
    if (a < 0 || b < 0 || c < 0 || d < 0
      || (last && padding === 2 && (b & 15) !== 0)
      || (last && padding === 1 && (c & 3) !== 0)) {
      throw invalidFrame('invalid base64 encoding');
    }
    bytes[offset++] = (a << 2) | (b >> 4);
    if (offset < size) bytes[offset++] = (b << 4) | (c >> 2);
    if (offset < size) bytes[offset++] = (c << 6) | d;
  }
  return bytes;
}

// TextDecoder is not available on every React Native runtime, and its default
// replacement mode would hide corrupt UTF-8. Validate before fflate's decoder.
function requireUtf8(bytes: Uint8Array): void {
  for (let i = 0; i < bytes.length; i++) {
    const first = bytes[i]!;
    if (first < 0x80) continue;
    let extra: number;
    let secondMin = 0x80;
    let secondMax = 0xbf;
    if (first >= 0xc2 && first <= 0xdf) extra = 1;
    else if (first >= 0xe0 && first <= 0xef) {
      extra = 2;
      if (first === 0xe0) secondMin = 0xa0;
      if (first === 0xed) secondMax = 0x9f;
    } else if (first >= 0xf0 && first <= 0xf4) {
      extra = 3;
      if (first === 0xf0) secondMin = 0x90;
      if (first === 0xf4) secondMax = 0x8f;
    } else throw invalidFrame('invalid UTF-8');
    if (i + extra >= bytes.length || bytes[i + 1]! < secondMin || bytes[i + 1]! > secondMax) {
      throw invalidFrame('invalid UTF-8');
    }
    for (let j = 2; j <= extra; j++) {
      if (bytes[i + j]! < 0x80 || bytes[i + j]! > 0xbf) throw invalidFrame('invalid UTF-8');
    }
    i += extra;
  }
}

/** Compress only when the complete wire envelope saves at least ten percent. */
export function encodeWebRtcFrame(data: string): string {
  // UTF-8 uses at most three bytes per UTF-16 code unit. Avoid allocating for
  // small control frames, and leave legacy size limits to the framing layer.
  if (data.length * 3 < COMPRESS_MIN_BYTES || data.length > MAX_FRAME_BYTES) return data;
  // fflate's native-free encoder does not preserve every surrogate pair. Keep
  // the same wire bytes on Hermes and Chromium without requiring TextEncoder.
  const bytes = toUtf8(data);
  if (!bytes || bytes.length < COMPRESS_MIN_BYTES) return data;
  const compressed = deflateSync(bytes, { level: 1 });
  const prefix = `~1:${bytes.length}:`;
  if (prefix.length + Math.ceil(compressed.length / 3) * 4 > bytes.length * 0.9) return data;
  return prefix + toBase64(compressed);
}

/** Accepts both legacy JSON and the explicitly negotiated compressed envelope. */
export function decodeWebRtcFrame(data: string): string {
  if (!data.startsWith('~')) return data;
  const headerEnd = data.indexOf(':', 3);
  if (!data.startsWith('~1:') || headerEnd < 4 || headerEnd > 11) throw invalidFrame('invalid header');
  const declared = data.slice(3, headerEnd);
  if (!/^[1-9][0-9]*$/.test(declared)) throw invalidFrame('invalid size');
  const size = Number(declared);
  if (size > MAX_FRAME_BYTES) throw invalidFrame('declared size exceeds limit');
  const compressed = fromBase64(data.slice(headerEnd + 1));
  const output = new Uint8Array(size);
  let written = 0;
  const inflater = new Inflate((chunk) => {
    if (chunk.length > size - written) throw invalidFrame('decompressed size exceeds declaration');
    output.set(chunk, written);
    written += chunk.length;
  });
  // A single inflateSync, even with a fixed output buffer, still processes all
  // bomb output. Small input pushes bound scratch space and let us stop early.
  for (let offset = 0; offset < compressed.length; offset += INFLATE_INPUT_CHUNK_BYTES) {
    const end = Math.min(offset + INFLATE_INPUT_CHUNK_BYTES, compressed.length);
    inflater.push(compressed.subarray(offset, end), end === compressed.length);
  }
  if (written !== size) throw invalidFrame('decompressed size differs from declaration');
  requireUtf8(output);
  // Native TextDecoder strips an initial BOM, while the native-free decoder
  // preserves it. Treat it as data so both runtimes round-trip identical strings.
  let bomBytes = 0;
  while (output[bomBytes] === 0xef && output[bomBytes + 1] === 0xbb && output[bomBytes + 2] === 0xbf) bomBytes += 3;
  return '\ufeff'.repeat(bomBytes / 3) + strFromU8(output.subarray(bomBytes));
}

/** New desktops keep sending ordinary JSON until a phone opts in. */
export function createWebRtcDownlinkCodec(): { accept(encoding: unknown): void; encode(data: string): string } {
  let enabled = false;
  return {
    accept(encoding) { if (encoding === WEBRTC_FRAME_ENCODING) enabled = true; },
    encode(data) { return enabled ? encodeWebRtcFrame(data) : data; },
  };
}
