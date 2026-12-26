import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { forkSessionFileFromDisk, writeForkedSessionFile } from '../packages/agent/src/sessionFork.ts';
import { archiveToolText, outputDirectory, sessionOutput } from '../packages/agent/src/sessionRecords.ts';
import { createToolOutputReader } from '../packages/agent/src/toolOutput.ts';
import { acquireTranscriptWrite } from '../packages/agent/src/sessionWriter.ts';

async function fixture(t) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-fork-output-'));
  const saved = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(root, 'agent'), cwd = join(root, 'project');
  t.after(async () => {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    assert.equal(dirname(await realpath(root)), temp);
    await rm(root, { recursive: true, maxRetries: 3 });
  });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await mkdir(cwd);
  const manager = SessionManager.create(cwd);
  manager.appendMessage({ role: 'user', content: 'Inspect', timestamp: Date.now() });
  const save = text => archiveToolText(agentDir, manager.getSessionId(), text);
  const add = (toolCallId, desktopLog, toolName = 'fixture') => manager.appendMessage({
    role: 'toolResult', toolName, toolCallId, timestamp: Date.now(), isError: false,
    content: [{ type: 'text', text: 'preview' }],
    details: { desktopLog, ...(toolName === 'fixture' && { desktopSpill: { savedTokens: 100 } }) },
  });
  const read = (session, entryId) => sessionOutput(session, agentDir, { entryId }, () => true);
  const files = async session => readdir(await outputDirectory(agentDir, session.getSessionId(), false));
  return { cwd, agentDir, manager, save, add, read, files };
}

test('a branch fork inherits only the selected tool logs and can read them again after a second fork', async t => {
  const { cwd, agentDir, manager, save, add, read, files } = await fixture(t);
  const retained = await save('original output\nselected line\n');
  const selected = add('selected', retained);
  add('later', await save('unselected output'));
  await save('orphaned archive');
  const original = await read(manager, selected);
  const path = await writeForkedSessionFile({
    targetCwd: cwd, sourcePath: manager.getSessionFile(), sourceHeader: manager.getHeader(),
    entries: manager.getBranch(selected),
  });
  const child = SessionManager.open(path);
  assert.notEqual(child.getSessionId(), manager.getSessionId());
  assert.equal((await read(manager, selected)).revision, original.revision);
  assert.equal((await read(child, selected)).text, 'original output\nselected line\n');
  assert.deepEqual(await files(child), [retained.id + '.log']);
  const grandchild = SessionManager.open(await forkSessionFileFromDisk(path, cwd));
  const result = await createToolOutputReader(agentDir).execute('read', {
    id: retained.id, line: 2, limit: 1,
  }, undefined, undefined, { sessionManager: grandchild });
  assert.ok(result.content[0].text.endsWith('selected line\n'));
  assert.deepEqual(await files(grandchild), [retained.id + '.log']);
});

test('an idle fork preserves shell and legacy logs and degrades invalid or missing references to previews', async t => {
  const { cwd, agentDir, manager, save, add, read, files } = await fixture(t);
  const otherId = randomUUID();
  const foreign = await archiveToolText(agentDir, otherId, 'another session');
  const badSize = await save('inconsistent size');
  const invalid = [
    add('foreign', { ...foreign, sessionId: otherId }),
    add('missing', { id: randomUUID(), bytes: 5, scoped: true }),
    add('wrong-size', { ...badSize, bytes: badSize.bytes + 1 }),
  ];
  const shell = await save('full shell output');
  const kept = add('shell', shell, 'bash');
  const legacy = { id: randomUUID(), bytes: 6 };
  await writeFile(join(await outputDirectory(agentDir, undefined, false), legacy.id + '.log'), 'legacy', { flag: 'wx' });
  const old = add('legacy', legacy, 'bash');
  const child = SessionManager.open(await forkSessionFileFromDisk(manager.getSessionFile(), cwd));
  assert.equal((await read(child, kept)).text, 'full shell output');
  assert.equal((await read(child, old)).text, 'legacy');
  for (const entryId of invalid) {
    const page = await read(child, entryId);
    assert.equal(page.partial, true);
    assert.equal(page.text, 'preview');
  }
  assert.deepEqual(await files(child), [shell.id + '.log']);
});

test('an idle fork never publishes a partial copy of a damaged or actively written transcript', async t => {
  const { cwd, manager, save, add } = await fixture(t);
  add('first', await save('full log'));
  const path = manager.getSessionFile();
  const original = await readFile(path, 'utf8');
  const files = await readdir(dirname(path));
  const release = acquireTranscriptWrite(path);
  try { await assert.rejects(forkSessionFileFromDisk(path, cwd), /正在写入/); }
  finally { release(); }

  const tail = JSON.parse(original.trimEnd().split('\n').at(-1));
  for (const row of ['{"type":', JSON.stringify(tail), JSON.stringify({ ...tail, id: 'broken', parentId: 'missing' })]) {
    await writeFile(path, original + row);
    await assert.rejects(forkSessionFileFromDisk(path, cwd), /检查会话文件/);
    assert.equal(await readFile(path, 'utf8'), original + row);
  }
  const damaged = Buffer.from(original);
  damaged[damaged.indexOf('preview')] = 0xff;
  await writeFile(path, damaged);
  await assert.rejects(forkSessionFileFromDisk(path, cwd), /检查会话文件/);
  assert.deepEqual(await readFile(path), damaged);
  assert.deepEqual(await readdir(dirname(path)), files);
});
