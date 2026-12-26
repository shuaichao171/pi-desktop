import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, realpath, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { SessionManager, createBashToolDefinition } from '@earendil-works/pi-coding-agent';
import { withShellRunTracking } from '../packages/agent/src/shellInterrupt.ts';
import { exportOutput, retainShellOutput, sessionOutput, sessionRecords } from '../packages/agent/src/sessionRecords.ts';
import { presentationWorkspace } from '../packages/agent/src/presentFiles.ts';
import { autoResumeEnabled, dismissInterruption, interruptionDismissed, pendingInterrupted, rememberInterrupted, storeAutoResume } from '../packages/ui/src/recordPanel.ts';

async function workspace(t) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-output-review-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), temp);
    for (const name of await readdir(root, { recursive: true })) {
      assert.equal((await lstat(join(root, name))).isSymbolicLink(), false);
    }
    await rm(root, { recursive: true });
  });
  const manager = SessionManager.inMemory(root);
  const append = (id, text, details, toolName = 'bash') => manager.appendMessage({
    role: 'toolResult', toolName, toolCallId: id, content: [{type:'text', text}], details, isError: false, timestamp: Date.now(),
  });
  return { root, manager, append };
}
const current = () => true;
const outputs = { sessionPath: 'fixture', kind: 'outputs' };

test('built-in Pi shell truncation copies the SDK file before returning the result', async t => {
  const { manager, root, append } = await workspace(t);
  const log = 'first line\n' + 'sample line\n'.repeat(8000) + 'last line\n';
  const definition = createBashToolDefinition(root, { operations: {
    async exec(_cmd, _cwd, options) {
      options.onData(Buffer.from(log));
      return {exitCode: 0};
    },
  }});
  const wrapped = withShellRunTracking(definition, root);
  const result = await wrapped.execute('ci-build', {command:'fixture'});
  const temp = result.details.fullOutputPath;
  assert.equal(dirname(temp), tmpdir());
  assert.match(temp, /pi-bash-[a-f0-9]{16}\.log$/);
  assert.equal(await readFile(temp, 'utf8'), log);
  await unlink(temp);
  assert.equal(result.details.desktopLog.bytes, Buffer.byteLength(log));
  assert.ok(!result.content[0].text.includes('first line'));
  append('ci-build', result.content[0].text, result.details);
  const records = await sessionRecords(manager, root, { ...outputs, query:'first line' }, current);
  assert.equal(records.rows[0].match, 0);
  assert.equal(records.partialCount, 0);
});

test('full shell output survives temp cleanup and searchable chunks do not lose split matches or Unicode', async t => {
  const { manager, root, append } = await workspace(t);
  const file = join(tmpdir(), 'pi-bash-' + randomBytes(8).toString('hex') + '.log');
  const text = 'a'.repeat(32767) + '🔥' + 'x'.repeat(32760) + 'End[42].Z' + '报告'.repeat(18000);
  await writeFile(file, text, { flag: 'wx' });
  let result;
  try {
    result = await retainShellOutput({ details: { fullOutputPath: file, truncation: { truncated: true } } }, root);
  } finally { await unlink(file); }
  const entryId = append('old', 'SDK tail', JSON.parse(JSON.stringify(result.details)));
  for (let i = 0; i < 435; i++) append('call' + i, 'no match');
  const page = await sessionRecords(manager, root, { ...outputs, query: 'end[42].z' }, current);
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0].entryId, entryId);
  assert.equal(page.rows[0].match, text.indexOf('End'));
  assert.equal(page.partialCount, 0);
  let offset = 0, collected = '';
  do {
    const part = await sessionOutput(manager, root, {entryId, offset}, current);
    assert.ok(part.text.length <= 32768);
    assert.equal(part.text.isWellFormed(), true);
    collected += part.text;
    offset = part.next;
  } while (offset !== undefined);
  assert.equal(collected, text);
  const destination = join(root, 'export.txt');
  await exportOutput(manager, root, {entryId}, destination);
  assert.equal(await readFile(destination, 'utf8'), text);
  await assert.rejects(exportOutput(manager, root, {entryId}, destination), {code:'EEXIST'});
  await unlink(join(root, 'desktop-tool-outputs', result.details.desktopLog.id + '.log'));
  const stillFull = {entryId, expectedPartial:false};
  await assert.rejects(sessionOutput(manager, root, stillFull, current), /副本已变化/);
  const partialPath = join(root, 'incomplete.txt');
  await assert.rejects(exportOutput(manager, root, stillFull, partialPath), /副本已变化/);
  await assert.rejects(lstat(partialPath), {code:'ENOENT'});
  const fallback = await sessionOutput(manager, root, {entryId}, current);
  assert.equal(fallback.partial, true);
  assert.equal(fallback.text, 'SDK tail');
});

test('only the selected branch is searched, pages do not overlap, and an imported tool cannot point at a local file', async t => {
  const { manager, root, append } = await workspace(t);
  const external = join(root, 'external.txt');
  await writeFile(external, 'unrelated');
  const first = append('duplicate', 'one', {fullOutputPath: external, desktopLog:{id:'../external', bytes:9}});
  const second = append('duplicate', 'z'.repeat(50000) + 'needle');
  assert.equal((await sessionRecords(manager, root, { ...outputs, query:'unrelated' }, current)).rows.length, 0);
  assert.equal((await sessionOutput(manager, root, {entryId:first}, current)).text, 'one');
  assert.equal((await sessionOutput(manager, root, {toolCallId:'duplicate', query:'needle'}, current)).match, 50000);
  manager.branch(first);
  await assert.rejects(sessionOutput(manager, root, {entryId:second}, current), /当前分支/);
  for (let i = 0; i < 47; i++) append('row' + i, 'item ' + i);
  const recent = await sessionRecords(manager, root, outputs, current);
  const older = await sessionRecords(manager, root, { ...outputs, before: recent.before }, current);
  assert.equal(recent.rows.length, 40);
  assert.equal(new Set([...recent.rows, ...older.rows].map(row => row.entryId)).size, 48);
  await assert.rejects(sessionRecords(manager, root, outputs, () => false), /会话已切换/);
});

test('an unfinished call reusing a tool id cannot open or export an earlier log', async t => {
  const { manager, root, append } = await workspace(t);
  const entryId = append('duplicate', 'previous output');
  const request = { toolCallId: 'duplicate' };
  const reading = sessionOutput(manager, root, request, current);
  manager.appendMessage({
    role: 'assistant', stopReason: 'toolUse', timestamp: Date.now(),
    content: [{ type: 'toolCall', name: 'bash', id: 'duplicate', arguments: { command: 'fixture' } }],
  });
  await assert.rejects(reading, /当前分支/);
  await assert.rejects(sessionOutput(manager, root, request, current), /当前分支/);
  const destination = join(root, 'stale.txt');
  await assert.rejects(exportOutput(manager, root, request, destination), /当前分支/);
  await assert.rejects(lstat(destination), { code: 'ENOENT' });
  assert.equal((await sessionOutput(manager, root, { entryId }, current)).text, 'previous output');
  append('duplicate', 'current output');
  assert.equal((await sessionOutput(manager, root, request, current)).text, 'current output');
});

test('delivery list preserves turn, flags missing or moved files and supports literal extension filters', async t => {
  const { manager, root, append } = await workspace(t);
  await writeFile(join(root, 'results.txt'), 'fresh');
  manager.appendMessage({role:'user', content:'test', timestamp:Date.now()});
  const details = { presentedFiles: [{path:'results.txt'}, {path:'missing.csv'}] };
  append('a', 'first', details, 'present');
  append('b', 'second', {...details, presentedWorkspace: presentationWorkspace(join(root, 'elsewhere'))}, 'present');
  const records = await sessionRecords(manager, root, {kind:'deliveries'}, current);
  assert.equal(records.rows[0].files[0].moved, true);
  assert.equal(records.rows[1].files[1].missing, true);
  assert.equal(records.rows[1].turn, 1);
  const filtered = await sessionRecords(manager, root, {kind:'deliveries', query:'.txt'}, current);
  assert.deepEqual(filtered.rows[1].files, [{path:'results.txt'}]);
  assert.equal((await sessionRecords(manager, root, {kind:'deliveries', turn:2}, current)).rows.length, 0);
  assert.equal((await sessionRecords(manager, root, {kind:'deliveries', turn:1}, current)).rows.length, 2);
});

test('an equally sized replacement cannot be spliced into an open log or exported as its original', async t => {
  const { manager, root, append } = await workspace(t);
  const file = join(tmpdir(), 'pi-bash-' + randomBytes(8).toString('hex') + '.log');
  await writeFile(file, 'a'.repeat(40000), {flag:'wx'});
  let result;
  try { result = await retainShellOutput({details:{fullOutputPath:file}}, root); }
  finally { await unlink(file); }
  const entryId = append('replace', 'tail', result.details);
  const [listed] = (await sessionRecords(manager, root, {...outputs, query:'aaa'}, current)).rows;
  const first = await sessionOutput(manager, root, {entryId}, current);
  const request = {entryId, expectedPartial:first.partial, expectedRevision:first.revision};
  const saved = join(root, 'desktop-tool-outputs', result.details.desktopLog.id + '.log');
  const destination = join(root, 'mixed.txt');
  await writeFile(saved, 'b'.repeat(40000));
  await utimes(saved, 100, 100); // Deterministic even on filesystems with coarse timestamps.
  await assert.rejects(sessionOutput(manager, root, {
    entryId:listed.entryId, expectedRevision:listed.revision, expectedPartial:listed.partial,
    offset:listed.match, query:'aaa',
  }, current), /副本已变化/);
  await assert.rejects(sessionOutput(manager, root, {...request, offset:first.next}, current), /副本已变化/);
  await assert.rejects(exportOutput(manager, root, request, destination), /副本已变化/);
  await assert.rejects(lstat(destination), {code:'ENOENT'});
  const fresh = await sessionOutput(manager, root, {entryId}, current);
  assert.notEqual(fresh.revision, first.revision);
  assert.equal(fresh.text[0], 'b');
  assert.ok(!fresh.revision.includes(root));
});

test('backward pages end at the search window without losing a character next to a surrogate pair', async t => {
  const { manager, root, append } = await workspace(t);
  const text = 'lead😀' + 'a'.repeat(32766) + '!' + 'b'.repeat(64) + 'needle';
  const entryId = append('reverse', text);
  const hit = await sessionOutput(manager, root, {entryId, query:'needle'}, current);
  let before = hit.offset, reconstructed = hit.text;
  while (before > 0) {
    const previous = await sessionOutput(manager, root, {entryId, before}, current);
    assert.equal(previous.offset + previous.text.length, before);
    assert.equal(previous.next, before);
    assert.ok(previous.text.length > 0 && previous.text.length <= 32768);
    assert.ok(previous.text.isWellFormed());
    reconstructed = previous.text + reconstructed;
    before = previous.offset;
  }
  assert.equal(reconstructed, text);
});

test('search context and backwards navigation never start with half a UTF-16 character', async t => {
  const { manager, root, append } = await workspace(t);
  const entryId = append('unicode', '😀' + 'a'.repeat(63) + 'needle' + '字'.repeat(40000));
  const { rows } = await sessionRecords(manager, root, { ...outputs, query:'needle' }, current);
  assert.equal(rows[0].snippet.isWellFormed(), true);
  const hit = await sessionOutput(manager, root, {entryId, query:'needle'}, current);
  assert.equal(hit.text.isWellFormed(), true);
  assert.equal(hit.offset + hit.text.indexOf('needle'), hit.match);
  const previous = await sessionOutput(manager, root, {entryId, offset:1}, current);
  assert.equal(previous.text.isWellFormed(), true);
  assert.equal(previous.offset, 0);
});

test('log search treats braces literally and continues at the requested occurrence with context', async t => {
  const { manager, root, append } = await workspace(t);
  const query = 'a{2}';
  const text = 'aa … ' + query + ' … ' + query;
  const entryId = append('literal', text);
  const first = await sessionOutput(manager, root, {entryId, query}, current);
  assert.equal(first.match, text.indexOf(query));
  const second = await sessionOutput(manager, root, {entryId, query, offset:first.match + query.length}, current);
  assert.equal(second.match, text.lastIndexOf(query));
  assert.equal(second.text, text);
  const brace = await sessionRecords(manager, root, { ...outputs, query:'{' }, current);
  assert.equal(brace.rows[0].match, text.indexOf('{'));
});

test('reading sequential archived pages preserves the last character and backwards jumps across UTF-8 blocks', async t => {
  const { manager, root, append } = await workspace(t);
  const text = 'a'.repeat(65535) + '🔥' + '中文😺'.repeat(65000) + 'tail';
  const file = join(tmpdir(), 'pi-bash-' + randomBytes(8).toString('hex') + '.log');
  await writeFile(file, text, {flag:'wx'});
  let result;
  try { result = await retainShellOutput({details:{fullOutputPath:file}}, root); }
  finally { await unlink(file); }
  const entryId = append('many', 'tail', result.details);
  let offset = 0;
  do {
    const part = await sessionOutput(manager, root, { entryId, offset }, current);
    assert.equal(part.text.isWellFormed(), true);
    assert.equal(part.offset, offset);
    assert.ok(part.text === text.slice(offset, offset + part.text.length));
    if (!part.next) assert.equal(offset + part.text.length, text.length);
    offset = part.next;
  } while (offset !== undefined);
  for (const start of [text.length - 100, 65536, 40000, 0]) {
    const page = await sessionOutput(manager, root, {entryId,offset:start}, current);
    assert.equal(page.text.isWellFormed(), true);
    assert.ok(page.text === text.slice(page.offset, page.offset + page.text.length));
  }
});

test('manual recovery keeps unresolved conversations without automatically replaying or duplicating them', t => {
  const data = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable:true, value: { getItem: key=>data.get(key), setItem: (k,v)=>data.set(k,v) } });
  t.after(() => { delete globalThis.localStorage; });
  const entry = { cwd:'demo', path:'demo/one.jsonl' };
  assert.equal(autoResumeEnabled(), true);
  storeAutoResume(false);
  assert.equal(autoResumeEnabled(), false);
  rememberInterrupted([entry,entry]);
  assert.deepEqual(pendingInterrupted(), [entry]);
  dismissInterruption(entry, 'run-1');
  assert.deepEqual(pendingInterrupted(), []);
  assert.equal(interruptionDismissed('run-1', entry.path), true);
  assert.equal(interruptionDismissed('run-2', entry.path), false);
  assert.equal(interruptionDismissed('run-1', entry.path + '.copy'), false, 'closing a reminder in a recovery copy cannot hide the original interruption');
  data.set('pi.desktop.dismissedInterrupted.v1', JSON.stringify(['older']));
  assert.equal(interruptionDismissed('older', entry.path), true, 'existing dismissals survive the upgrade');
});
