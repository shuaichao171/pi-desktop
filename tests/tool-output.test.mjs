import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { SessionManager, createBashToolDefinition } from '@earendil-works/pi-coding-agent';
import { sessionOutput, sessionRecords, exportOutput } from '../packages/agent/src/sessionRecords.ts';
import { withShellRunTracking } from '../packages/agent/src/shellInterrupt.ts';
import { repeatToolGuardExtension } from '../packages/agent/src/repeatToolGuard.ts';
import { createToolOutputReader, previewToolOutput, toolOutputBudget, toolOutputExtension } from '../packages/agent/src/toolOutput.ts';

const text = value => [{ type: 'text', text: value }];
const result = (value, patch) => ({
  type: 'tool_result', toolName: 'mcp_test_logs', toolCallId: 'call', input: {}, details: { serverId: 'local' },
  content: text(value), isError: false, ...patch,
});
const current = () => true;
const body = page => page.content[0].text.slice(page.content[0].text.indexOf('\n') + 1);

async function fixture(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'pi-tool-preview-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), parent);
    assert.equal((await lstat(root)).isSymbolicLink(), false);
    await rm(root, { recursive: true, maxRetries: 3 });
  });
  const manager = SessionManager.inMemory(root);
  const reader = createToolOutputReader(root);
  const load = (params, sessionManager = manager, signal) => reader.execute('retrieve', params, signal, undefined, {
    sessionManager, model: { contextWindow: 16384 },
  });
  const append = (preview, sessionManager = manager) => sessionManager.appendMessage({
    role: 'toolResult', toolCallId: 'call', toolName: 'mcp_test_logs', ...preview, timestamp: Date.now(), isError: false,
  });
  return { root, manager, load, append, preview: event => previewToolOutput(event, root, manager.getSessionId(), 16384) };
}

test('tool budgets track the window and leave small, nested, multimodal and structured results intact', async t => {
  const { root, manager, preview } = await fixture(t);
  assert.equal(toolOutputBudget(32768), 4096);
  assert.equal(toolOutputBudget(1), 2048);
  assert.equal(toolOutputBudget(1000000), 24000);
  assert.equal(toolOutputBudget(NaN), toolOutputBudget());
  const big = 'X'.repeat(6000);
  assert.equal(await preview(result(big.slice(0, 2048))), undefined);
  for (const patch of [
    { toolName: 'read' }, { toolName: 'read_tool_output' }, { parentToolCallId: 'nested' },
    { content: [...text(big), { type: 'image', mimeType: 'image/png', data: 'AA==' }] },
    { details: 'opaque' }, { structuredContent: { value: 1 } }, { details: { truncation: { truncated: true } } },
  ]) assert.equal(await preview(result(big, patch)), undefined);
  let handler;
  toolOutputExtension(root)({ on: (name, cb) => { assert.equal(name, 'tool_result'); handler = cb; }, getActiveTools: () => ['bash'] });
  assert.equal(await handler(result(big), { sessionManager: manager }), undefined, 'no locator when retrieval is disabled');
  assert.deepEqual(await readdir(root), []);
});

test('bounded pages preserve Unicode, multi-block lines, long single lines and literal search across chunk boundaries', async t => {
  const { root, manager, load, append, preview } = await fixture(t);
  const source = ['start', 'a'.repeat(65527) + '中[AB].x🌲' + '🐬'.repeat(1250), 'second match [ab].X', 'end'];
  const original = source.join('\n');
  const event = result('', { content: source.flatMap(text) });
  const saved = await preview(event);
  const { desktopLog: { id }, desktopSpill } = saved.details;
  assert.equal(saved.details.serverId, 'local');
  assert.equal(event.details.desktopLog, undefined, 'original extension details remain untouched');
  assert.ok(saved.content[0].text.isWellFormed());
  assert.ok(saved.content[0].text.length <= 2048);
  assert.equal(desktopSpill.savedTokens, Math.ceil(original.length / 4) - Math.ceil(saved.content[0].text.length / 4));
  const entryId = append(saved);
  assert.equal(body(await load({ id, line: 3, limit: 1 })), source[2] + '\n');
  assert.equal(body(await load({ id, line: 5 })), 'End of output.');
  const match = await load({ id, query: '[ab].X' });
  assert.equal(match.details.match, original.indexOf('[AB]'));
  assert.ok(body(match).includes('[AB].x🌲'));
  assert.equal((await load({ id, query: '[ab].X', offset: match.details.match + 6 })).details.match, original.lastIndexOf('[ab]'));
  assert.equal(body(await load({ id, query: '.*' })), 'No match.');
  let offset = 0, output = '';
  do {
    const page = await load({ id, offset });
    assert.ok(page.content[0].text.length <= 2048);
    assert.equal(body(page).isWellFormed(), true);
    output += body(page);
    offset = page.details.next;
    if (offset !== undefined) assert.equal(offset, output.length);
  } while (offset !== undefined);
  assert.equal(output, original);
  const destination = join(root, 'export.txt');
  await exportOutput(manager, root, { entryId }, destination);
  assert.equal(await readFile(destination, 'utf8'), original);
  assert.deepEqual((await sessionRecords(manager, root, { kind: 'outputs', query: '[AB].x' }, current)).rows.map(row => row.entryId), [entryId]);
});

test('a locator requires the current branch and session, and never falls back to a supplied path', async t => {
  const { root, manager, load, append, preview } = await fixture(t);
  const before = manager.appendMessage({ role: 'user', content: 'shared parent', timestamp: Date.now() });
  const saved = await preview(result('start\n' + 'x'.repeat(4000) + '\nend'));
  const { id } = saved.details.desktopLog;
  const entryId = append(saved);
  const other = SessionManager.inMemory(root);
  append(saved, other);
  await assert.rejects(load({ id }, other), /不可用/);
  for (const params of [{ id: '../outside' }, { id, line: 0 }, { id, limit: -1 }, { id, offset: -1 }, { id, query: 'x', limit: 2 },
    { id, query: '' }, { id, line: 1, offset: 3 }, { id, query: 'x'.repeat(257) }]) {
    await assert.rejects(load(params), /输出 ID/);
  }
  await assert.rejects(load({ id: randomUUID() }), /分支/);
  await assert.rejects(load({ id }, manager, AbortSignal.abort()), { name: 'AbortError' });
  const reading = load({ id });
  manager.branch(before);
  await assert.rejects(reading, /分支/);
  await assert.rejects(load({ id }), /分支/);
  manager.branch(entryId);
  const folder = join(root, 'desktop-tool-outputs');
  const [owner] = await readdir(folder);
  await unlink(join(folder, owner, id + '.log'));
  await assert.rejects(load({ id }), /不可用/);
  const fallback = await sessionOutput(manager, root, { entryId }, current);
  assert.equal(fallback.partial, true);
  assert.equal(fallback.text, saved.content[0].text);
});

test('a failed archive preserves the original tool result', async t => {
  const { root, preview } = await fixture(t);
  await writeFile(join(root, 'desktop-tool-outputs'), 'not a directory');
  const event = result('large report'.repeat(900));
  assert.equal(await preview(event), undefined);
  assert.equal(event.content[0].text, 'large report'.repeat(900));
});

test('a new archive ID does not defeat repeated-call reminders, but a change in the omitted middle resets them', async t => {
  const { preview } = await fixture(t);
  const handlers = {};
  repeatToolGuardExtension({ on: (name, callback) => { handlers[name] = callback; } });
  async function step(middle) {
    const event = result('a'.repeat(4000) + middle + 'b'.repeat(4000));
    const message = { role: 'toolResult', ...event, ...await preview(event) };
    handlers.message_end({ message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call', arguments: {} }] } });
    handlers.message_end({ message });
    return handlers.context({ messages: [message] })?.messages[0].content.at(-1).text;
  }
  for (const middle of ['one', 'one', 'two', 'two']) assert.equal(await step(middle), undefined);
  assert.match(await step('two'), /连续 3 次/);
});

test('a shell result truncated by line count keeps a durable locator even when its bytes fit the model window', async t => {
  const { root, manager, append, load } = await fixture(t);
  const log = 'first diagnostic\n' + 'x\n'.repeat(2100) + 'last diagnostic';
  const definition = createBashToolDefinition(root, { operations: {
    async exec(_, _cwd, { onData }) { onData(Buffer.from(log)); return { exitCode: -1 }; },
  } });
  const original = await withShellRunTracking(definition, root).execute('call', { command: 'fixture' }, undefined, undefined, { sessionManager: manager });
  assert.equal(dirname(original.details.fullOutputPath), tmpdir());
  await unlink(original.details.fullOutputPath);
  assert.equal(original.details.truncation.truncatedBy, 'lines');
  assert.ok(!original.content[0].text.includes('first diagnostic'));
  const saved = await previewToolOutput(result('', { ...original, toolName: 'bash' }), root, manager.getSessionId(), 128000);
  const { id } = original.details.desktopLog;
  assert.ok(saved?.content[0].text.includes(id));
  assert.ok(!saved.content[0].text.includes(tmpdir()));
  assert.equal(saved.content[0].text.split('…]\n\n').at(-1), original.details.truncation.content + '\n\nCommand exited with code -1');
  append(saved);
  assert.equal(body(await load({ id, line: 1, limit: 1 })), 'first diagnostic\n');
});

test('a truncated Pi shell result reuses its original log, including the head, exit status and omitted lines', async t => {
  const { root, manager, preview, append, load } = await fixture(t);
  const log = 'HEAD\n' + 'build log\n'.repeat(5000) + 'middle marker\n' + 'more log\n'.repeat(5000) + 'TAIL\n';
  const definition = createBashToolDefinition(root, { operations: {
    async exec(_, _cwd, { onData }) { onData(Buffer.from(log)); return { exitCode: 3 }; },
  } });
  const wrapped = withShellRunTracking(definition, root);
  const original = await wrapped.execute('call', { command: 'fixture' }, undefined, undefined, { sessionManager: manager });
  assert.equal(original.isError, true);
  assert.equal(dirname(original.details.fullOutputPath), tmpdir());
  await unlink(original.details.fullOutputPath);
  const redacted = result('REDACTED'.repeat(900), { toolName: 'bash', details: original.details });
  assert.equal(await preview(redacted), undefined, 'do not reintroduce raw shell output after an extension replaced it');
  assert.equal(await preview(result('', { ...original, toolName: 'bash', details: structuredClone(original.details) })), undefined);
  const saved = await preview(result('', { ...original, toolName: 'bash' }));
  assert.deepEqual(saved.details.desktopLog, original.details.desktopLog);
  assert.match(saved.content[0].text, /^HEAD\n/);
  assert.match(saved.content[0].text, /TAIL\n+Command exited with code 3$/);
  assert.ok(!saved.content[0].text.includes(tmpdir()));
  assert.ok(saved.content[0].text.length <= 2048);
  append(saved);
  assert.equal(body(await load({ id: saved.details.desktopLog.id, line: 5002, limit: 1 })), 'middle marker\n');
});
