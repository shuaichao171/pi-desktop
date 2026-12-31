import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs, { mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AttachmentStore, inputScopeKey } from '../packages/agent/src/attachmentStore.ts';

test('staged uploads share the main draft writer lease with deletion and transfer', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-retire-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = new AttachmentStore(root), second = new AttachmentStore(root);
  const scope = { cwd: root, sessionPath: join(root, 'one.jsonl') };
  const file = { kind: 'text', name: 'note', text: 'late', mimeType: 'text/plain' };
  const release = first.reserveDraftWrite(scope);
  try {
    assert.throws(() => second.put(scope, file), /其他窗口/);
    assert.deepEqual(fs.readdirSync(first.owners), []);
    assert.deepEqual(fs.readdirSync(first.blobs), []);
  } finally { release(); }
  assert.deepEqual(second.read(scope, first.put(scope, file).id), file);
});

test('staging, repeated draft files and known queue rows do not rescan unrelated owners', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-index-'));
  const store = new AttachmentStore(root);
  const scope = { cwd: root, sessionPath: 'active' };
  let scans = 0, blobs = 0;
  const list = fs.readdirSync, read = fs.readFileSync;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(fs, 'readdirSync', (path, ...args) => {
    if (path === store.owners) scans++;
    return list(path, ...args);
  });
  t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (typeof path === 'string' && dirname(path) === store.blobs) blobs++;
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  const file = { kind: 'text', name: 'note', text: 'hello', mimeType: 'text/plain' };
  const ids = Array.from({ length: 6 }, (_, i) => store.put(scope, { ...file, text: String(i) }).id);
  assert.ok(scans <= 1, 'avoid a full owner scan per upload');
  const queueId = 'queue-test';
  const queued = store.put(scope, file, 'queue:' + inputScopeKey(scope) + ':' + queueId);
  scans = blobs = 0;
  const saved = store.saveDraft({ ...scope, text: 'draft', attachmentIds: [...ids, ...ids], expectedVersion: 0 });
  assert.deepEqual(saved.attachments.map(row => row.id), [...ids, ...ids]);
  assert.equal(blobs, ids.length);
  for (const [i, id] of ids.entries()) assert.equal(store.read(scope, id).text, String(i));
  assert.equal(store.read(scope, queued.id, queueId).text, 'hello');
  assert.equal(scans, 0);
  assert.equal(store.read(scope, queued.id).text, 'hello', 'older callers can still read a queue-only attachment');
  assert.throws(() => store.read({ ...scope, sessionPath: 'other' }, queued.id, queueId), /不属于/);
});

test('different drafts cannot spend the same remaining capacity before a blob is published', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-quota-'));
  const file = { kind: 'text', name: 'note', text: 'one', mimeType: 'text/plain' };
  const size = Buffer.byteLength(JSON.stringify(file));
  const first = new AttachmentStore(root, size), second = new AttachmentStore(root, size);
  const scope = { cwd: root, sessionPath: 'one' }, other = { ...scope, sessionPath: 'two' };
  const rename = fs.renameSync;
  let competed = false, conflict;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!competed && dirname(to) === first.blobs) {
      competed = true;
      try { second.put(other, { ...file, text: 'two' }); }
      catch (error) { conflict = error; }
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  const ref = first.put(scope, file);
  assert.equal(competed, true);
  assert.match(conflict?.message ?? '', /正忙|写入|存储已满/);
  assert.deepEqual(fs.readdirSync(first.blobs), [ref.id + '.json']);
  assert.throws(() => second.put(other, { ...file, text: 'two' }), /存储已满/);
  assert.equal(second.put(other, file).id, ref.id, 'identical blobs may still be shared');
});

test('expiry cannot collect an attachment between verification and publication of its first draft', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-collect-'));
  const store = new AttachmentStore(root), cleaner = new AttachmentStore(root);
  const scope = { cwd: root, sessionPath: 'one' };
  const file = { kind: 'text', name: 'note', text: 'one', mimeType: 'text/plain' };
  const ref = store.put(scope, file);
  const rename = fs.renameSync;
  const later = Date.now() + 2 * 86400000;
  let competed = false;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!competed && dirname(to) === store.owners) {
      competed = true;
      try { cleaner.collect(later); }
      catch (error) { assert.match(error.message, /正忙/); }
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  store.saveDraft({ ...scope, expectedVersion: 0, text: 'saved', attachmentIds: [ref.id] });
  assert.equal(competed, true);
  assert.equal(cleaner.collect(later).removed, 0);
  assert.deepEqual(store.getDraft(scope).missing, []);
  assert.deepEqual(store.read(scope, ref.id), file);
});

test('quota pressure still reclaims expired stages and protects saved drafts', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-expiry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const one = { kind: 'text', name: 'note', text: 'a', mimeType: 'text/plain' };
  const two = { ...one, text: 'b' };
  const store = new AttachmentStore(root, Buffer.byteLength(JSON.stringify(one)));
  const scope = { cwd: root, sessionPath: 'one' };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const first = store.put(scope, one);
  assert.throws(() => store.put(scope, two), /存储已满/);
  now += 2 * 86400000;
  const second = store.put(scope, two);
  assert.equal(fs.existsSync(join(store.blobs, first.id + '.json')), false);
  store.saveDraft({ ...scope, expectedVersion: 0, text: '', attachmentIds: [second.id] });
  now += 2 * 86400000;
  assert.throws(() => store.put(scope, one), /存储已满/);
  assert.deepEqual(store.read(scope, second.id), two);
});

test('large draft attachments survive a store restart; ownership, versions and changed content remain distinct', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-attachments-'));
  try {
    const scope = { cwd: root, sessionPath: 'session-a' }; const store = new AttachmentStore(root);
    const image = { kind: 'image', name: 'design.png', mimeType: 'image/png', data: Buffer.alloc(7 * 1024 * 1024, 1).toString('base64') };
    const ref = store.put(scope, image); assert.ok(ref.size > 8 * 1024 * 1024);
    store.saveDraft({ ...scope, text: 'draft', attachmentIds: [ref.id], expectedVersion: 0 });
    const restarted = new AttachmentStore(root), draft = restarted.getDraft(scope);
    assert.equal(draft.text, 'draft'); assert.equal(restarted.read(scope, ref.id).data, image.data);
    assert.throws(() => restarted.read({ ...scope, sessionPath: 'session-b' }, ref.id), /不属于/);
    const changed = restarted.put(scope, { ...image, data: 'Yg==' }); assert.notEqual(changed.id, ref.id);
    assert.throws(() => restarted.saveDraft({ ...scope, text: 'stale', attachmentIds: [], expectedVersion: 0 }), /其他窗口/);
    unlinkSync(join(root, 'blobs', ref.id + '.json'));
    assert.deepEqual(restarted.getDraft(scope).missing, [ref.id]);
    assert.throws(() => restarted.read(scope, ref.id), /缺失/);
    restarted.saveDraft({ ...scope, text: '', attachmentIds: [], expectedVersion: 1 });
    const old = Date.now() - 3 * 86400000; utimesSync(join(root, 'blobs', changed.id + '.json'), old / 1000, old / 1000);
    assert.equal(restarted.collect(Date.now() + 2 * 86400000).removed, 1, 'expired staging references release otherwise unused blobs');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('rollback releases only a staged draft and preserves intervening edits across a restart', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-draft-rollback-'));
  t.after(() => rmSync(root, { recursive: true }));
  const scope = { cwd: root, sessionPath: join(root, 'copy.jsonl') };
  const moveId = crypto.randomUUID();
  const store = new AttachmentStore(root);
  store.saveDraft({ ...scope, moveId, expectedVersion: 0, text: 'staged', attachmentIds: [] });
  const reopened = new AttachmentStore(root);
  const cancel = reopened.reserveDraftRollback(scope, moveId);
  const edit = { ...scope, expectedVersion: 1, text: 'new text', attachmentIds: [] };
  try {
    for (const writer of [reopened, store]) assert.throws(() => writer.saveDraft(edit), /回滚|正在写入/);
  } finally { cancel(false); }
  assert.equal(store.getDraft(scope).text, 'staged');
  reopened.saveDraft(edit);
  assert.throws(() => store.reserveDraftRollback(scope, moveId), /独立草稿/);
  assert.equal(store.getDraft(scope).text, 'new text');
  const ref = store.put(scope, { kind: 'text', name: 'notes.txt', text: 'data', mimeType: 'text/plain' });
  store.saveDraft({ ...scope, text: '', attachmentIds: [ref.id], expectedVersion: 2 });
  assert.throws(() => reopened.reserveDraftRollback(scope, moveId), /独立草稿/);
  assert.equal(reopened.read(scope, ref.id).text, 'data');
});

test('commit checks the original draft under its writer lock and retires only a verified copy', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-draft-commit-'));
  t.after(() => rmSync(root, { recursive: true }));
  const store = new AttachmentStore(root), other = new AttachmentStore(root);
  const from = { cwd: root, sessionPath: join(root, 'source.jsonl') };
  const to = { cwd: root, sessionPath: join(root, 'target.jsonl') };
  const files = ['one', 'two'].map(text => ({ kind: 'text', name: text + '.txt', mimeType: 'text/plain', text }));
  const ids = files.map(file => store.put(from, file).id);
  for (const file of files) store.put(to, file);
  const moveId = crypto.randomUUID();
  const draft = { text: 'same', expectedVersion: 0, attachmentIds: ids };
  store.saveDraft({ ...to, ...draft, moveId });
  other.saveDraft({ ...from, ...draft, attachmentIds: [...ids].reverse() });
  assert.throws(() => store.reserveDraftCommit(from, to, 0), /原会话草稿/);
  other.saveDraft({ ...from, ...draft, expectedVersion: 1 });
  const cancel = store.reserveDraftCommit(from, to, 0);
  try {
    assert.throws(() => other.saveDraft({ ...from, ...draft, expectedVersion: 2 }), /正在写入/);
    assert.throws(() => other.saveDraft({ ...to, ...draft, expectedVersion: 1, text: '', attachmentIds: [] }), /正在写入/);
  }
  finally { cancel(false); }
  assert.equal(store.getDraft(from).text, 'same');
  store.reserveDraftCommit(from, to, 0)(true);
  assert.equal(other.getDraft(from).text, '');
  assert.deepEqual(other.getDraft(to).attachments.map(ref => other.read(to, ref.id)), files);
});

test('commit rechecks copied attachment content before retiring the source and releases both locks on failure', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-draft-copy-'));
  t.after(() => rmSync(root, { recursive: true }));
  const store = new AttachmentStore(root);
  const from = { cwd: root, sessionPath: join(root, 'source.jsonl') };
  const to = { cwd: root, sessionPath: join(root, 'target.jsonl') };
  const file = { kind: 'text', name: 'draft.txt', mimeType: 'text/plain', text: 'original' };
  const id = store.put(from, file).id;
  store.put(to, file);
  const draft = { text: 'same', expectedVersion: 0, attachmentIds: [id] };
  store.saveDraft({ ...from, ...draft });
  store.saveDraft({ ...to, ...draft, moveId: crypto.randomUUID() });
  writeFileSync(join(root, 'blobs', id + '.json'), JSON.stringify({ ...file, text: 'replaced' }));
  assert.throws(() => store.reserveDraftCommit(from, to, 1)(false), /校验失败/);
  store.put(to, file);
  assert.deepEqual(store.read(from, id), file);
  store.reserveDraftCommit(from, to, 1)(false);
});

test('a matching independent draft cannot be claimed by a move and erased on rollback', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-draft-existing-'));
  t.after(() => rmSync(root, { recursive: true }));
  const store = new AttachmentStore(root);
  const draft = { cwd: root, sessionPath: join(root, 'copy.jsonl'), text: 'same text', attachmentIds: [] };
  store.saveDraft({ ...draft, expectedVersion: 0 });
  const moveId = crypto.randomUUID();
  assert.throws(() => store.saveDraft({ ...draft, moveId, expectedVersion: 1 }), /独立草稿/);
  assert.throws(() => store.reserveDraftRollback(draft, moveId), /独立草稿/);
  assert.equal(store.getDraft(draft).version, 1);
});

test('permanent session deletion releases only its attachment owners and shared content survives other scopes', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-scope-'));
  try {
    const store = new AttachmentStore(root), scope = { cwd: root, sessionPath: 'one' }, other = { cwd: root, sessionPath: 'two' };
    const image = { kind: 'image', name: 'shared.png', mimeType: 'image/png', data: 'YQ==' };
    const ref = store.put(scope, image); store.saveDraft({ ...scope, text: 'one', attachmentIds: [ref.id], expectedVersion: 0 });
    const shared = store.put(other, image); store.saveDraft({ ...other, text: 'two', attachmentIds: [shared.id], expectedVersion: 0 });
    assert.equal(ref.id, shared.id); store.releaseScope(scope);
    assert.throws(() => store.read(scope, ref.id), /不属于/); assert.equal(store.read(other, shared.id).data, 'YQ==');
    const old = Date.now() - 3 * 86400000; utimesSync(join(root, 'blobs', ref.id + '.json'), old / 1000, old / 1000);
    assert.equal(store.collect(Date.now() + 2 * 86400000).removed, 0);
    store.releaseScope(other); assert.equal(store.collect(Date.now() + 2 * 86400000).removed, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('adding a damaged attachment again repairs its stored content', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-repair-'));
  try {
    const store = new AttachmentStore(root), scope = { cwd: root, sessionPath: 'one' };
    const image = { kind: 'image', name: 'photo.png', mimeType: 'image/png', data: 'YWJjZA==' };
    const ref = store.put(scope, image), path = join(root, 'blobs', ref.id + '.json'), original = readFileSync(path, 'utf8');
    for (const damaged of [original.slice(0, 10), original.replace('YWJj', 'YWJk')]) {
      writeFileSync(path, damaged);
      assert.throws(() => store.read(scope, ref.id), /校验失败/);
      assert.equal(store.put(scope, image).id, ref.id);
      assert.equal(store.read(scope, ref.id).data, image.data);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('saving text keeps owned attachments without reading them again, but still rejects missing or foreign ones', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-input-owned-'));
  try {
    const store = new AttachmentStore(root), scope = { cwd: root, sessionPath: 'one' };
    const ref = store.put(scope, { kind: 'image', name: 'photo.png', mimeType: 'image/png', data: 'YWJjZA==' });
    const first = store.saveDraft({ ...scope, text: 'a', attachmentIds: [ref.id], expectedVersion: 0 });
    let reads = 0; const read = store.read.bind(store);
    store.read = (...args) => { reads++; return read(...args); };
    const second = store.saveDraft({ ...scope, text: 'ab', attachmentIds: [ref.id], expectedVersion: 1 });
    assert.equal(reads, 0); assert.deepEqual(second.attachments, first.attachments); assert.equal(second.version, 2);
    assert.throws(() => store.saveDraft({ ...scope, sessionPath: 'two', text: '', attachmentIds: [ref.id], expectedVersion: 0 }), /不属于/);
    unlinkSync(join(root, 'blobs', ref.id + '.json'));
    assert.throws(() => store.saveDraft({ ...scope, text: 'abc', attachmentIds: [ref.id], expectedVersion: 2 }), /缺失/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
