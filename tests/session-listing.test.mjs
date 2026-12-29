import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = await mkdtemp(join(tmpdir(), 'pi-session-listing-'));
process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
process.env.PI_OFFLINE = '1';
const { SessionManager } = await import('@earendil-works/pi-coding-agent');
const { SessionListing } = await import('../packages/agent/src/sessionListing.ts');
test.after(() => rm(root, { recursive: true, force: true }));

const T0 = Date.parse('2026-05-01T00:00:00Z');
const iso = (offset) => new Date(T0 + offset).toISOString();
const header = (id, cwd, extra = {}) => ({ type: 'session', version: 3, id, timestamp: iso(0), cwd, ...extra });
let entryId = 0;
const entry = (type, fields, offset = 0) => ({ type, id: `e${++entryId}`, parentId: null, timestamp: iso(offset), ...fields });
const message = (value, offset) => entry('message', { message: value }, offset);
const user = (text, offset) => message({ role: 'user', content: [{ type: 'text', text }], timestamp: T0 + offset }, offset);
const reply = (offset, extra = {}, content = [{ type: 'text', text: 'ok' }]) => message({ role: 'assistant', content, usage: { input: 1, cost: { total: 0 } }, stopReason: 'stop', timestamp: T0 + offset, ...extra }, offset + 5);
const lines = (...values) => values.map((value) => typeof value === 'string' ? value : JSON.stringify(value)).join('\n') + '\n';

async function workspace(name) {
  const cwd = join(root, name);
  await mkdir(cwd, { recursive: true });
  // The SDK decides where the sessions of a workspace live; the listing must look there.
  const directory = SessionManager.create(cwd).getSessionDir();
  return { cwd, directory, write: async (file, content) => { const path = join(directory, file); await writeFile(path, content); return path; } };
}
const shape = (rows) => rows.map((row) => ({ path: row.path, id: row.id, cwd: row.cwd, name: row.name, created: row.created.getTime(), modified: row.modified.getTime(), messageCount: row.messageCount, firstMessage: row.firstMessage }));

test('rows match the SDK listing for every line layout, without relying on the usual one', async () => {
  const { cwd, write } = await workspace('Layouts');
  const nested = [{ type: 'toolCall', id: 't', name: 'x', arguments: { timestamp: T0 + 9e9, text: '"timestamp":99999999999999}}' } }];
  await write('a-plain.jsonl', lines(header('a', cwd), user('第一条\n消息', 10), reply(20), message({ role: 'toolResult', content: [{ type: 'text', text: 'x'.repeat(5000) }], timestamp: T0 + 1e9 }, 30), entry('session_info', { name: ' 名称 ' }), entry('compaction', { summary: '{"type":"message"}' }), entry('custom', { data: { role: 'user' } })));
  await write('b-nested-time.jsonl', lines(header('b', cwd), user('b', 10), reply(20, {}, nested), message({ role: 'assistant', timestamp: T0 + 40, content: nested }, 41), message({ role: 'assistant', content: nested }, 60)));
  await write('c-errors.jsonl', lines(header('c', cwd), user('c', 10), reply(70, { errorMessage: 'quoted "timestamp":1}} \\ text' }), reply(50, { errorMessage: 'e'.repeat(6000) })));
  await write('d-key-order.jsonl', lines(header('d', cwd), JSON.stringify({ message: { timestamp: T0 + 90, content: 'reordered', role: 'user' }, id: 'z', type: 'message', timestamp: iso(90) }), JSON.stringify({ id: 'y', type: 'message', timestamp: iso(95), message: { content: 'r', role: 'assistant', timestamp: T0 + 95 } })));
  await write('e-names.jsonl', lines(header('e', cwd), entry('session_info', { name: 'old' }), entry('session_info', { name: '' })));
  await write('f-damaged.jsonl', lines('damaged prefix', header('f', cwd), '', '{"type":"message","id":"x"', user('f', 5)).replaceAll('\n', '\r\n') + '{"type":"message","id":"q","parentId":null,"timestamp":"t","message":{"role":"toolResult","content":[');
  await write('g-no-newline.jsonl', lines(header('g', cwd), user('g', 5), reply(6)).trimEnd());
  await write('h-long.jsonl', lines(header('h', cwd), user('长'.repeat(900_000), 5), message({ role: 'toolResult', content: 'y'.repeat(2_500_000), timestamp: 1 }, 6), reply(7)));
  await write('i-not-a-session.jsonl', lines(user('no header', 1), header('i', cwd)));
  await write('j-empty.jsonl', '');
  await write('k-header-only.jsonl', lines(header('k', cwd, { timestamp: iso(500) })));
  await write('notes.txt', 'ignored');

  const rows = shape(await SessionListing.list(cwd));
  assert.deepEqual(rows, shape(await SessionManager.list(cwd)));
  assert.deepEqual(shape(await SessionListing.list(cwd)), rows, 'the cached listing is the same');
  const by = (id) => rows.find((row) => row.id === id);
  assert.equal(rows.length, 9);
  assert.deepEqual([by('a').name, by('a').messageCount, by('a').firstMessage, by('a').modified], ['名称', 3, '第一条\n消息', T0 + 20]);
  assert.equal(by('b').modified, T0 + 60, 'a timestamp inside tool arguments is not the reply time');
  assert.equal(by('c').modified, T0 + 70);
  assert.equal(by('f').messageCount, 1, 'an unfinished last line is not counted');
});

test('an unchanged file is served from memory; appended, rewritten, new and deleted files are noticed', async () => {
  const { cwd, write } = await workspace('Changes');
  const path = await write('one.jsonl', lines(header('one', cwd), user('hello', 10)));
  const first = await SessionListing.list(cwd);
  assert.equal((await SessionListing.list(cwd))[0], first[0], 'not read again');
  await appendFile(path, lines(reply(20)));
  assert.equal((await SessionListing.list(cwd))[0].messageCount, 2);

  // Same size, different content: only the modification time tells.
  const { size } = await stat(path);
  await write('one.jsonl', lines(header('one', cwd), user('HELLO', 10), reply(20)));
  assert.equal((await stat(path)).size, size);
  await utimes(path, new Date(), new Date(Date.now() + 5000));
  assert.equal((await SessionListing.list(cwd))[0].firstMessage, 'HELLO');

  const two = await write('two.jsonl', lines(header('two', cwd), user('two', 99)));
  assert.deepEqual((await SessionListing.list(cwd)).map((row) => row.id), ['two', 'one']);
  await rm(two);
  assert.deepEqual((await SessionListing.list(cwd)).map((row) => row.id), ['one']);
});

test('the machine listing covers every workspace, in the SDK order, and survives a damaged header time', async () => {
  const other = await workspace('Other');
  await other.write('other.jsonl', lines(header('other', other.cwd), user('other', 5000)));
  assert.deepEqual(shape(await SessionListing.listAll()), shape(await SessionManager.listAll()));
  const broken = await workspace('Broken');
  await broken.write('broken.jsonl', lines(header('broken', broken.cwd, { timestamp: 'not a time' })));
  const [row] = await SessionListing.list(broken.cwd);
  assert.doesNotThrow(() => [row.created.toISOString(), row.modified.toISOString()]);
  assert.deepEqual(await SessionListing.list(join(root, 'never opened')), []);
});

test('a malformed message between valid turns does not hide a session from concurrent refreshes', async () => {
  const { cwd, write } = await workspace('Interrupted');
  await write('damaged.jsonl', lines(header('damaged', cwd), user('hello', 10), message('invalid', 20), reply(30)));
  const batches = await Promise.all(Array.from({ length: 8 }, () => SessionListing.list(cwd)));
  for (const rows of batches) {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].firstMessage, 'hello');
    assert.equal(rows[0].messageCount, 3);
    assert.equal(rows[0].modified.getTime(), T0 + 30);
  }
});
