import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { test } from 'node:test';
import {
  createWebRtcDownlinkCodec,
  decodeWebRtcFrame,
  encodeWebRtcFrame,
  WEBRTC_FRAME_ENCODING,
} from '../packages/shared/src/remoteWebRtcCompression.ts';

function envelope(bytes, declared = bytes.length) {
  return `~1:${declared}:${deflateRawSync(bytes).toString('base64')}`;
}

test('legacy JSON and small WebRTC frames remain unchanged', () => {
  const plain = JSON.stringify({ kind: 'message', data: '中文 😀 "quoted" \\ escaped\nline' });
  assert.equal(encodeWebRtcFrame(plain), plain);
  assert.equal(decodeWebRtcFrame(plain), plain);
});

test('WebRTC compression exactly round-trips a large Unicode hello', () => {
  const plain = JSON.stringify({ kind: 'message', data: JSON.stringify({
    type: 'hello',
    snapshot: { messages: Array.from({ length: 100 }, (_, id) => ({
      id, text: '工具调用完成：中文繁體日本語한국어😀🧑🏽‍💻𠮷\n路径\\文件 "引号" '.repeat(30),
    })) },
  }) });
  const encoded = encodeWebRtcFrame(plain);
  assert.ok(encoded.startsWith('~1:'));
  assert.equal(Number(encoded.split(':', 3)[1]), Buffer.byteLength(plain));
  assert.ok(Buffer.byteLength(encoded) <= Buffer.byteLength(plain) * 0.9);
  assert.equal(decodeWebRtcFrame(encoded), plain);
  const leadingBom = '\ufeff\ufeff' + plain;
  assert.equal(decodeWebRtcFrame(encodeWebRtcFrame(leadingBom)), leadingBom);
});

test('incompressible attachment text does not increase WebRTC wire size', () => {
  const plain = JSON.stringify({ image: randomBytes(24_000).toString('base64') });
  assert.equal(encodeWebRtcFrame(plain), plain);
});

test('compression threshold uses UTF-8 bytes and oversized legacy frames keep their existing limits', () => {
  const small = '界'.repeat(2_730);
  assert.equal(encodeWebRtcFrame(small), small);
  const eligible = small + '界';
  assert.equal(decodeWebRtcFrame(encodeWebRtcFrame(eligible)), eligible);
  assert.ok(encodeWebRtcFrame(eligible).startsWith('~1:'));
  const beyondCompressionLimit = '界'.repeat(Math.floor(32 * 1024 * 1024 / 3) + 1);
  assert.equal(encodeWebRtcFrame(beyondCompressionLimit), beyondCompressionLimit);
});

test('representative tool-log snapshot substantially reduces initial transfer bytes', () => {
  const plain = JSON.stringify({ kind: 'message', data: JSON.stringify({
    type: 'hello',
    snapshot: {
      messages: Array.from({ length: 40 }, (_, index) => ({
        id: `message-${index}`, role: 'assistant', text: '正在检查文件并验证连接状态。'.repeat(120),
      })),
      activities: Array.from({ length: 80 }, (_, index) => ({
        id: `tool-${index}`, toolName: 'read_file', status: 'completed',
        detail: Array.from({ length: 80 }, (_, line) => `${line + 1}: export const item${index} = { enabled: true, status: 'ready' };`).join('\n'),
      })),
    },
  }) });
  const encoded = encodeWebRtcFrame(plain);
  assert.ok(Buffer.byteLength(plain) > 100_000);
  assert.ok(Buffer.byteLength(encoded) < Buffer.byteLength(plain) * 0.35);
  assert.equal(decodeWebRtcFrame(encoded), plain);
});

test('only an explicit recognized capability enables desktop compression', () => {
  const plain = JSON.stringify({ data: 'hello world'.repeat(4_000) });
  const codec = createWebRtcDownlinkCodec();
  assert.equal(codec.encode(plain), plain);
  for (const encoding of [undefined, null, true, ['deflate-base64-v1'], 'deflate-base64-v2']) {
    codec.accept(encoding);
    assert.equal(codec.encode(plain), plain);
  }
  codec.accept(WEBRTC_FRAME_ENCODING);
  const encoded = codec.encode(plain);
  assert.ok(encoded.startsWith('~1:'));
  assert.equal(decodeWebRtcFrame(encoded), plain);
  codec.accept(undefined);
  codec.accept('unknown');
  assert.equal(codec.encode(plain), encoded);
});

test('compressed WebRTC headers reject unknown versions and invalid sizes', () => {
  for (const value of [
    '~2:1:cwQA', '~1:', '~1:0:cwQA', '~1:-1:cwQA', '~1:1.5:cwQA',
    '~1:1e3:cwQA', '~1:01:cwQA', '~1:33554433:cwQA', '~1:999999999:cwQA',
  ]) assert.throws(() => decodeWebRtcFrame(value), /Invalid compressed WebRTC frame/);
});

test('compressed WebRTC frames reject malformed and noncanonical base64', () => {
  for (const value of ['', 'a', '!!!!', 'cwQA\n', 'cw=Q', 'cwQ_', 'cwQ===', 'cwQB=', 'AB==', 'AAB=']) {
    assert.throws(() => decodeWebRtcFrame(`~1:1:${value}`), /Invalid compressed WebRTC frame/);
  }
});

test('corrupt or truncated DEFLATE payloads cannot produce accepted WebRTC frames', () => {
  const original = Buffer.from('hello world'.repeat(2_000));
  const compressed = deflateRawSync(original);
  assert.throws(() => decodeWebRtcFrame(`~1:${original.length}:////`));
  assert.throws(() => decodeWebRtcFrame(`~1:${original.length}:${compressed.subarray(0, -1).toString('base64')}`));
  assert.throws(() => decodeWebRtcFrame(`~1:${original.length}:${compressed.subarray(0, 3).toString('base64')}`));
});

test('decompressed lengths must exactly match their declarations', () => {
  const bytes = Buffer.from('size is checked exactly');
  assert.throws(() => decodeWebRtcFrame(envelope(bytes, bytes.length - 1)), /exceeds declaration/);
  assert.throws(() => decodeWebRtcFrame(envelope(bytes, bytes.length + 1)), /differs from declaration/);
});

test('compressed bombs stop when expanded data first exceeds the bounded declaration', () => {
  const bomb = deflateRawSync(Buffer.alloc(4 * 1024 * 1024, 65));
  assert.ok(bomb.length < 8_192);
  assert.throws(() => decodeWebRtcFrame(`~1:64:${bomb.toString('base64')}`), /exceeds declaration/);
});

test('compressed frames reject invalid UTF-8 instead of replacing it silently', () => {
  for (const bytes of [
    [0xff], [0xc0, 0xaf], [0xc2], [0xe0, 0x80, 0x80], [0xed, 0xa0, 0x80],
    [0xf0, 0x80, 0x80, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xe2, 0x82], [0xe2, 0x82, 0x41],
  ]) assert.throws(() => decodeWebRtcFrame(envelope(Buffer.from(bytes))), /invalid UTF-8/);
});

test('WebRTC codec works without browser or Node-specific text and base64 globals', () => {
  const url = new URL('../packages/shared/src/remoteWebRtcCompression.ts', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    delete globalThis.TextEncoder;
    delete globalThis.TextDecoder;
    delete globalThis.atob;
    delete globalThis.btoa;
    const { encodeWebRtcFrame, decodeWebRtcFrame } = await import(${JSON.stringify(url)});
    const input = '\\ufeff\\ufeff' + JSON.stringify({ text: '中文 😀🧑🏽‍💻𠮷\\n'.repeat(2000) });
    const encoded = encodeWebRtcFrame(input);
    if (!encoded.startsWith('~1:') || decodeWebRtcFrame(encoded) !== input) process.exit(1);
  `], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
