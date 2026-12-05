import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { seedTestModel } from './helpers/testModel.mjs';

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

  // Valid shape does not bypass the endpoint's supported-media check.
  session.sessionManager.appendMessage({ role: 'toolResult', toolCallId: 'unsupported', toolName: 'mcp-image',
    content: [{ type: 'image', data: 'PHN2Zy8+', mimeType: 'image/svg+xml' }], isError: false, timestamp: Date.now() });
  assert.throws(() => service.getToolResultImage(sessionPath, 'unsupported', 0), /不支持的图片类型/);
  await assert.rejects(service.getToolResultThumbnail(sessionPath, 'unsupported', 0), /不支持的图片类型/);

  // A real noisy screenshot exceeds both thumbnail limits before decoding.
  const { encodeImage } = await import('../packages/agent/src/cua/imageEncode.ts');
  const { resizeImage } = await import('@earendil-works/pi-coding-agent');
  const source = encodeImage(randomBytes(1024 * 512 * 4), 1024, 512, { maxWidth: 1024 });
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
