import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { SessionManager, createBashToolDefinition } from '@earendil-works/pi-coding-agent';
import { withShellRunTracking } from '../packages/agent/src/shellInterrupt.ts';
import { exportOutput, retainShellOutput, sessionOutput, sessionRecords } from '../packages/agent/src/sessionRecords.ts';
import { presentationWorkspace } from '../packages/agent/src/presentFiles.ts';
import { autoResumeEnabled, pendingInterrupted, rememberInterrupted, storeAutoResume } from '../packages/ui/src/recordPanel.ts';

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
  rememberInterrupted([], [entry]);
  assert.deepEqual(pendingInterrupted(), []);
});
