import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { seedTestModel } from './helpers/testModel.mjs';

// Minimal 8-bit RGBA PNG encoder (filter 0 per row, zlib deflate). Random
// pixels stay incompressible, so the image exceeds the thumbnail limits.
const CRC_TABLE = Int32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc32 = buffer => {
  let crc = -1;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
};
const pngChunk = (type, data) => {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
};
const noisyPng = (width, height) => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  const rowBytes = width * 4 + 1;
  const raw = randomBytes(height * rowBytes);
  for (let row = 0; row < height; row++) raw[row * rowBytes] = 0; // filter: None
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
};

test('tool thumbnails and lazy reads use the same image indices after malformed result blocks', async t => {
  const temp = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(temp, 'pi-tool-images-'));
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent');
  mkdirSync(cwd);
  seedTestModel(agentDir);
  const previous = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_OFFLINE = '1';
  const { AgentService } = await import('../packages/agent/src/index.ts');
  const service = new AgentService();
  t.after(async () => {
    await service.dispose();
    for (const [key, value] of previous) value === undefined ? delete process.env[key] : process.env[key] = value;
    assert.ok(resolve(root).startsWith(temp + sep), 'cleanup stays inside the fixture temp directory');
    rmSync(root, { recursive: true, force: true });
  });
  await service.init({ cwd });
  const context = service.active;
  const session = context.runtime.session;
  const sessionPath = service.getSnapshot().sessionPath;
  const first = { type: 'image', data: 'Zmlyc3Q=', mimeType: 'image/png' };
  const second = { type: 'image', data: 'c2Vjb25k', mimeType: 'image/webp' };
  const result = { content: [
    { type: 'text', text: 'Read image file [image/png]' },
    { type: 'image', data: '', mimeType: 'image/png' },
    { type: 'image', data: 'invalid-without-type' },
    first,
    { type: 'image', data: 'invalid-empty-type', mimeType: '' },
    { type: 'image', data: 7, mimeType: 'image/png' },
    second,
  ] };
  context.onSessionEvent({ type: 'tool_execution_start', toolCallId: 'images', toolName: 'read', args: { path: 'screenshot.png' } });
  context.onSessionEvent({ type: 'tool_execution_end', toolCallId: 'images', toolName: 'read', result, isError: false });
  const metadata = service.getSnapshot().activities.find(activity => activity.id === 'images').images;
  assert.deepEqual(metadata, [
    { mimeType: first.mimeType, approxBytes: 6 },
    { mimeType: second.mimeType, approxBytes: 6 },
  ]);
  session.sessionManager.appendMessage({ role: 'toolResult', toolCallId: 'images', toolName: 'read', ...result, isError: false, timestamp: Date.now() });
  context.fireReady();
  assert.deepEqual(service.getSnapshot().activities.find(activity => activity.id === 'images').images, metadata, 'history replay uses the live metadata indices');
  assert.deepEqual(service.getToolResultImage(sessionPath, 'images', 0), { kind: 'image', name: 'read-0.png', mimeType: first.mimeType, data: first.data });
  assert.deepEqual(service.getToolResultImage(sessionPath, 'images', 1), { kind: 'image', name: 'read-1.webp', mimeType: second.mimeType, data: second.data });
  assert.throws(() => service.getToolResultImage(sessionPath, 'images', 2), /图片不存在/);
  for (const index of [-1, 1.5, 100]) assert.throws(() => service.getToolResultImage(sessionPath, 'images', index), /图片索引无效/);
  assert.throws(() => service.getToolResultImage(sessionPath, 'other-tool', 0), /当前分支未找到/);
  await assert.rejects(service.getToolResultThumbnail(sessionPath, 'images', 0), /无法生成/,
    'malformed image bytes never fall back to an original image response');
  for (const index of [-1, 1.5, 100]) await assert.rejects(service.getToolResultThumbnail(sessionPath, 'images', index), /图片索引无效/);
  await assert.rejects(service.getToolResultThumbnail(sessionPath, 'other-tool', 0), /当前分支未找到/);

  // A reused call id shadows its older result, even before a new result exists.
  session.sessionManager.appendMessage({ role: 'assistant', stopReason: 'toolUse', timestamp: Date.now(),
    content: [{ type: 'toolCall', id: 'images', name: 'read', arguments: { path: 'new.webp' } }] });
  assert.throws(() => service.getToolResultImage(sessionPath, 'images', 0), /当前分支未找到/);
  session.sessionManager.appendMessage({ role: 'toolResult', toolCallId: 'images', toolName: 'read',
    content: [second], isError: false, timestamp: Date.now() });
  context.fireReady();
  assert.deepEqual(service.getSnapshot().activities.find(activity => activity.id === 'images').images, [metadata[1]]);
  assert.equal(service.getToolResultImage(sessionPath, 'images', 0).data, second.data);
  assert.equal(service.getRemoteToolResultImage(sessionPath, 'images', 0).data, second.data);
  assert.throws(() => service.getToolResultImage(sessionPath, 'images', 1), /图片不存在/);
  session.sessionManager.appendMessage({ role: 'toolResult', toolCallId: 'images', toolName: 'read',
    content: [{ type: 'text', text: 'Updated without images' }], isError: false, timestamp: Date.now() });
  assert.throws(() => service.getToolResultImage(sessionPath, 'images', 0), /图片不存在/);

  // Valid shape does not bypass the endpoint's supported-media check.
  session.sessionManager.appendMessage({ role: 'toolResult', toolCallId: 'unsupported', toolName: 'mcp-image',
    content: [{ type: 'image', data: 'PHN2Zy8+', mimeType: 'image/svg+xml' }], isError: false, timestamp: Date.now() });
  assert.throws(() => service.getToolResultImage(sessionPath, 'unsupported', 0), /不支持的图片类型/);
  await assert.rejects(service.getToolResultThumbnail(sessionPath, 'unsupported', 0), /不支持的图片类型/);

  // A real noisy screenshot exceeds both thumbnail limits before decoding.
  const { resizeImage } = await import('@earendil-works/pi-coding-agent');
  const source = { data: noisyPng(1024, 512).toString('base64'), mimeType: 'image/png' };
  assert.ok(source.data.length > 128 * 1024);
  const beforeImage = session.sessionManager.getLeafId();
  session.sessionManager.appendMessage({ role: 'toolResult', toolCallId: 'large-image', toolName: 'read',
    content: [{ type: 'image', data: source.data, mimeType: source.mimeType }], isError: false, timestamp: Date.now() });
  const imageLeaf = session.sessionManager.getLeafId();
  const thumbnail = await service.getToolResultThumbnail(sessionPath, 'large-image', 0);
  assert.equal(thumbnail.kind, 'image');
  assert.ok(thumbnail.data.length <= 128 * 1024);
  assert.notEqual(thumbnail.data, source.data, 'only a resized payload crosses IPC for the timeline');
  const decoded = await resizeImage(Buffer.from(thumbnail.data, 'base64'), thumbnail.mimeType);
  assert.equal(decoded.originalWidth, 256);
  assert.equal(decoded.originalHeight, 128);
  assert.equal(service.getToolResultImage(sessionPath, 'large-image', 0).data, source.data, 'the viewer still receives the original');
  assert.deepEqual(await service.getRemoteToolResultThumbnail(sessionPath, 'large-image', 0), thumbnail);

  const obsoleteBranch = assert.rejects(service.getToolResultThumbnail(sessionPath, 'large-image', 0), /当前分支未找到/);
  session.sessionManager.branch(beforeImage);
  await obsoleteBranch;
  session.sessionManager.branch(imageLeaf);

  const obsoleteRemote = assert.rejects(service.getRemoteToolResultThumbnail(sessionPath, 'large-image', 0), /会话.*切换/);
  await service.remoteNewSession(cwd);
  await obsoleteRemote;
  const obsoleteLocal = assert.rejects(service.getToolResultThumbnail(sessionPath, 'large-image', 0), /会话.*切换/);
  await service.newSession();
  await obsoleteLocal;
  assert.throws(() => service.getToolResultImage(sessionPath, 'images', 0), /会话已切换/);
  await assert.rejects(service.getToolResultThumbnail(sessionPath, 'images', 0), /会话已切换/);
});
