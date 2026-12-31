import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AttachmentStore } from '../packages/agent/src/attachmentStore.ts';
import { draftStorageKey, forgetDeletedDrafts, PersistedComposerDrafts } from '../packages/ui/src/persistedDrafts.ts';

test('undo re-stages a removed attachment after its temporary ownership expired', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-draft-undo-'));
  t.after(() => rmSync(root, { recursive: true }));
  const store = new AttachmentStore(root);
  const scope = { cwd: root, sessionPath: join(root, 'draft.jsonl') };
  const picture = { kind: 'image', name: 'one.png', mimeType: 'image/png', data: 'YQ==' };
  const ref = store.put(scope, picture);
  store.saveDraft({ ...scope, text: 'original', attachmentIds: [ref.id], expectedVersion: 0 });
  store.collect(Date.now() + 2 * 86400000);
  const drafts = new PersistedComposerDrafts({
    getInputDraft: async scope => store.getDraft(scope),
    readInputAttachment: async (scope, id) => store.read(scope, id),
    putInputAttachment: async (scope, item) => store.put(scope, item),
    saveInputDraft: async request => store.saveDraft(request),
  });
  const { draft } = await drafts.load(scope);
  await drafts.save(scope, { text: 'removed', attachments: [] });
  assert.throws(() => store.read(scope, ref.id), /已[经]?移除/);
  await drafts.save(scope, { ...draft, text: 'restored' });
  assert.equal(store.getDraft(scope).text, 'restored');
  assert.deepEqual(store.read(scope, store.getDraft(scope).attachments[0].id), picture);
});

test('a transient save failure does not strand an edit already waiting behind it', async () => {
  const scope = { cwd: 'project', sessionPath: 'draft' };
  const started = Promise.withResolvers(), first = Promise.withResolvers();
  const writes = [];
  const drafts = new PersistedComposerDrafts({
    getInputDraft: async () => ({ version: 0, text: '', attachments: [], missing: [] }),
    saveInputDraft: async request => {
      writes.push(request.text);
      if (writes.length === 1) { started.resolve(); return first.promise; }
      return { version: 1 };
    },
  });
  const pending = drafts.save(scope, { text: 'first', attachments: [] });
  await started.promise;
  const latest = drafts.save(scope, { text: 'latest', attachments: [] });
  first.reject(new Error('Disk temporarily unavailable'));
  await Promise.allSettled([pending, latest]);
  assert.deepEqual(writes, ['first', 'latest']);
  await latest;
});

test('permanent deletion retires pending writes by full path without blocking a fresh draft at the same path', async () => {
  const scope = { cwd: 'old', sessionPath: 'C:/old/a:b%20.jsonl' };
  const writes = [];
  const drafts = new PersistedComposerDrafts({
    getInputDraft: async () => ({ version: 0, text: '', attachments: [], missing: [] }),
    saveInputDraft: async request => { writes.push(request.text); return { version: 1 }; },
  });
  const save = (target, text) => drafts.save(target, { text, attachments: [] });
  const pending = [
    save(scope, 'deleted'),
    save({ ...scope, cwd: 'renamed' }, 'deleted too'),
    save({ ...scope, sessionPath: 'D:/other/a:b%20.jsonl' }, 'same basename'),
    save({ ...scope, sessionPath: null }, 'new session'),
  ];
  forgetDeletedDrafts(new Set([scope.sessionPath]), matches => drafts.forgetMatching(matches));
  await Promise.all([...pending, save(scope, 'recreated')]);
  assert.deepEqual(writes.sort(), ['new session', 'recreated', 'same basename']);
});

test('draft hydration reports missing attachments and retries read errors without silently committing a shortened draft', async () => {
  const scope = { cwd: 'project', sessionPath: 'session' }, picture = { kind: 'image', name: 'one.png', mimeType: 'image/png', data: 'YQ==' };
  let fail = true, reads = 0; const writes = [];
  const bridge = {
    getInputDraft: async () => { if (fail) throw new Error('Disk unavailable'); return { version: 7, text: 'saved', attachments: [{ id: 'one', ...picture }, { id: 'missing', name: 'lost.png', kind: 'image', mimeType: 'image/png' }], missing: ['missing'] }; },
    readInputAttachment: async (_scope, id) => { reads++; if (id === 'missing') throw new Error('Missing'); return picture; },
    saveInputDraft: async request => { writes.push(request); return { version: request.expectedVersion + 1 }; },
    putInputAttachment: async () => { throw new Error('Hydrated attachment should reuse its ID'); },
  };
  const drafts = new PersistedComposerDrafts(bridge);
  await assert.rejects(drafts.load(scope), /Disk unavailable/); fail = false;
  const loaded = await drafts.load(scope); assert.equal(loaded.draft.text, 'saved'); assert.deepEqual(loaded.draft.attachments, [picture]); assert.equal(loaded.missing[0].id, 'missing');
  assert.deepEqual(writes, [], 'hydration alone never removes missing refs');
  await drafts.save(scope, loaded.draft); assert.deepEqual(writes[0].attachmentIds, ['one']); assert.equal(writes[0].expectedVersion, 7); assert.equal(reads, 2);
});

test('partial drafts can leave the cache only when text, readable files and missing occurrences still match', async () => {
  const scope = { cwd: 'project', sessionPath: 'partial' }, key = draftStorageKey(scope.cwd, scope.sessionPath);
  const files = ['a', 'lost', 'b', 'lost'].map(id => ({ id, kind: 'text', name: id, mimeType: 'text/plain' }));
  let repaired = false, loads = 0, writes = 0;
  const drafts = new PersistedComposerDrafts({
    getInputDraft: async () => {
      loads++;
      return { version: loads, text: repaired ? 'other window' : 'saved', attachments: files, missing: repaired ? [] : ['lost'] };
    },
    readInputAttachment: async (_scope, id) => {
      if (!repaired && id === 'lost') throw new Error('missing');
      return { kind: 'text', name: id, mimeType: 'text/plain', text: id };
    },
    saveInputDraft: async request => { writes++; return { version: request.expectedVersion + 1 }; },
  });
  const { draft, missing } = await drafts.load(scope);
  assert.equal(missing.length, 2);
  assert.equal(drafts.canRelease(key, draft, missing), true);
  assert.equal(drafts.canRelease(key, { ...draft, text: 'typing' }, missing), false);
  assert.equal(drafts.canRelease(key, { ...draft, attachments: draft.attachments.toReversed() }, missing), false);
  assert.equal(drafts.canRelease(key, { ...draft, attachments: [...draft.attachments, draft.attachments[0]] }, missing), false);
  assert.equal(drafts.canRelease(key, draft, missing.slice(1)), false);
  assert.equal(drafts.canRelease(key, draft, [missing[0], { ...missing[1], id: 'different' }]), false);
  assert.equal(drafts.canRelease(key, draft, []), false);
  assert.equal(writes, 0);
  drafts.forgetKey(key);
  repaired = true;
  const latest = await drafts.load(scope);
  assert.equal(latest.draft.text, 'other window');
  assert.equal(latest.missing.length, 0);
  assert.equal(latest.draft.attachments.length, 4);
  assert.equal(drafts.canRelease(key, latest.draft), true);
  assert.equal(loads, 2);
  assert.equal(writes, 0);
});

test('draft saves coalesce pending edits, reuse immutable attachment identities, and preserve scope/version isolation', async () => {
  const scope = { cwd: 'A', sessionPath: 'one' }, other = { cwd: 'B', sessionPath: 'two' }, picture = { kind: 'image', name: 'same.png', mimeType: 'image/png', data: 'YQ==' };
  const writes = [], puts = []; let unlock; let started;
  const ready = new Promise(resolve => { started = resolve; });
  const drafts = new PersistedComposerDrafts({
    getInputDraft: async () => ({ version: 0, text: '', attachments: [], missing: [] }),
    putInputAttachment: async (_scope, attachment) => { puts.push(attachment); return { id: 'image-' + puts.length }; },
    saveInputDraft: async request => { writes.push(request); if (writes.length === 1) await new Promise(resolve => { unlock = resolve; started(); }); return { version: request.expectedVersion + 1 }; },
  });
  const first = drafts.save(scope, { text: 'first', attachments: [picture] }); await ready;
  const middle = drafts.save(scope, { text: 'middle', attachments: [picture] });
  const last = drafts.save(scope, { text: 'last', attachments: [picture] });
  await drafts.save(other, { text: 'separate', attachments: [] }); unlock(); await Promise.all([first, middle, last]);
  assert.deepEqual(writes.filter(write => write.cwd === 'A').map(write => [write.text, write.expectedVersion]), [['first', 0], ['last', 1]]);
  assert.equal(puts.length, 1); assert.equal(writes.find(write => write.cwd === 'B').expectedVersion, 0);
});

test('an edit arriving as the previous save settles is persisted instead of stranded on the completed worker', async () => {
  const scope = { cwd: 'A', sessionPath: 'one' }, writes = [];
  let finish, started;
  const ready = new Promise(resolve => { started = resolve; });
  const drafts = new PersistedComposerDrafts({
    getInputDraft: async () => ({ version: 0, text: '', attachments: [], missing: [] }),
    saveInputDraft: request => {
      writes.push(request);
      if (writes.length === 1) return new Promise(resolve => { finish = resolve; started(); });
      return Promise.resolve({ version: request.expectedVersion + 1 });
    },
  });
  const first = drafts.save(scope, { text: 'first', attachments: [] });
  await ready;
  finish({ version: 1 });
  let last;
  // The original worker consumes the first result before this edit, but its
  // returned promise has not completed its external handlers yet.
  await Promise.resolve().then(() => { last = drafts.save(scope, { text: 'last edit', attachments: [] }); });
  await Promise.all([first, last]);
  assert.deepEqual(writes.map(write => [write.text, write.expectedVersion]), [['first', 0], ['last edit', 1]]);
});

for (const blocked of ['load', 'upload', 'conflict', 'resync']) test(`a rolled-back draft cannot overwrite a retry after a delayed ${blocked}`, async () => {
  const scope = { cwd: 'project', sessionPath: 'copy' };
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const writes = [];
  let conflict = false;
  async function delay(step) {
    if (blocked !== step || delay.started) return;
    delay.started = true;
    started.resolve();
    await resume.promise;
  }
  const drafts = new PersistedComposerDrafts({
    getInputDraft: async () => {
      await delay(conflict ? 'resync' : 'load');
      return { version: writes.length, text: '', attachments: [], missing: [] };
    },
    putInputAttachment: async () => {
      await delay('upload');
      return { id: 'old-file' };
    },
    saveInputDraft: async request => {
      if (!conflict && (blocked === 'conflict' || blocked === 'resync')) {
        conflict = true;
        await delay('conflict');
        throw new Error('草稿已被其他窗口修改');
      }
      writes.push(request.text);
      return { version: writes.length };
    },
  });
  const old = drafts.save(scope, { text: 'discarded', attachments: blocked === 'upload' ? [{ name: 'old.txt' }] : [] });
  await started.promise;
  drafts.forget(scope);
  await drafts.save(scope, { text: 'revised', attachments: [] });
  resume.resolve();
  await old;
  assert.deepEqual(writes, ['revised']);
});

test('a failed draft save releases its worker and lets a later edit retry', async () => {
  const scope = { cwd: 'A', sessionPath: 'one' }, writes = [];
  const drafts = new PersistedComposerDrafts({
    getInputDraft: async () => ({ version: 0, text: '', attachments: [], missing: [] }),
    saveInputDraft: async request => {
      writes.push(request);
      if (writes.length === 1) throw new Error('Disk temporarily unavailable');
      return { version: request.expectedVersion + 1 };
    },
  });
  await assert.rejects(drafts.save(scope, { text: 'first', attachments: [] }), /Disk temporarily unavailable/);
  await drafts.save(scope, { text: 'retry', attachments: [] });
  assert.deepEqual(writes.map(write => [write.text, write.expectedVersion]), [['first', 0], ['retry', 0]]);
});

test('a version-only change during attachment storage or a concurrent save still allows a retry', async () => {
  const scope = { cwd: 'A', sessionPath: 'one' }, picture = { kind: 'image', name: 'x.png', mimeType: 'image/png', data: 'YQ==' };
  const writes = [], puts = [];
  // Simulate a host that advances the version even for a staged upload.
  let version = 0, text = '', attachments = [];
  const drafts = new PersistedComposerDrafts({
    getInputDraft: async () => ({ version, text, attachments, missing: [] }),
    putInputAttachment: async () => { puts.push(1); version += 1; return { id: 'image-' + puts.length }; },
    saveInputDraft: async request => {
      writes.push(request);
      if (request.expectedVersion !== version) throw new Error('草稿已被其他窗口修改，请重新读取后合并');
      text = request.text;
      attachments = request.attachmentIds.map(id => ({ id }));
      return { version: ++version };
    },
  });
  await drafts.load(scope);

  // Regression: storing a new attachment advanced the version behind the cache,
  // so the very first save conflicted and every retry kept failing forever.
  await drafts.save(scope, { text: 'with picture', attachments: [picture] });
  assert.deepEqual(writes.map(write => write.text), ['with picture']);

  // A second window's save between ours recovers through the one-shot resync
  // retry: the failed attempt is logged, then the retry lands with the fresh version.
  version += 5;
  await drafts.save(scope, { text: 'after other window', attachments: [picture] });
  assert.equal(writes.length, 3, 'exactly one failed attempt plus the successful retry');
  assert.equal(writes[1].expectedVersion, 2, 'the failed attempt used the version from our own previous save');
  assert.equal(writes[2].text, 'after other window');
  assert.equal(writes[2].expectedVersion, 7, 'the retry re-synced to the stored version');

  // Later saves stay healthy on the re-synced version.
  await drafts.save(scope, { text: 'stable', attachments: [] });
  assert.equal(writes.length, 4);
  assert.equal(writes[3].text, 'stable');
});

function sharedDraft(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-shared-draft-'));
  t.after(() => rmSync(root, { recursive: true }));
  const store = new AttachmentStore(root);
  const scope = { cwd: root, sessionPath: join(root, 'draft.jsonl') };
  store.saveDraft({ ...scope, text: 'original', attachmentIds: [], expectedVersion: 0 });
  const bridge = {
    getInputDraft: async scope => store.getDraft(scope),
    readInputAttachment: async (scope, id) => store.read(scope, id),
    putInputAttachment: async (scope, item) => store.put(scope, item),
    saveInputDraft: async request => store.saveDraft(request),
  };
  return { scope, bridge, store };
}

const attachment = name => ({ kind: 'text', mimeType: 'text/plain', name, text: name });

for (const uploading of [false, true]) test(`a stale window cannot erase another window's ${uploading ? 'attachments during upload' : 'text during conflict recovery'}`, async t => {
  const { scope, bridge, store } = sharedDraft(t);
  const other = new PersistedComposerDrafts(bridge);
  const external = uploading
    ? { text: 'original', attachments: [attachment('other.txt')] }
    : { text: 'new text in other window', attachments: [] };
  const conflicts = [];
  const stale = new PersistedComposerDrafts({
    ...bridge,
    putInputAttachment: async (scope, item) => {
      const ref = await bridge.putInputAttachment(scope, item);
      await other.save(scope, external);
      return ref;
    },
  }, key => conflicts.push(key));
  await Promise.all([stale.load(scope), other.load(scope)]);
  if (!uploading) await other.save(scope, external);
  const local = { text: 'local edit', attachments: uploading ? [attachment('local.txt')] : [] };
  await assert.rejects(stale.save(scope, local), /已被其他窗口修改/);
  await assert.rejects(stale.save(scope, { ...local, text: 'another keystroke' }), /已被其他窗口修改/);
  assert.deepEqual(conflicts, [draftStorageKey(scope.cwd, scope.sessionPath)], 'typing through a conflict marks only the affected draft once');
  assert.equal(store.getDraft(scope).version, 2);
  const fresh = new PersistedComposerDrafts(bridge);
  assert.deepEqual((await fresh.load(scope)).draft, external);
});

test('a lost acknowledgment still allows an intentional revert of the exact saved text and attachments', async t => {
  const { scope, bridge, store } = sharedDraft(t);
  const written = Promise.withResolvers(), reply = Promise.withResolvers();
  const drafts = new PersistedComposerDrafts({
    ...bridge,
    saveInputDraft: async request => {
      const result = await bridge.saveInputDraft(request);
      if (result.version === 2) { written.resolve(); return reply.promise; }
      return result;
    },
  });
  const { draft } = await drafts.load(scope);
  const pending = drafts.save(scope, { text: 'temporary', attachments: [attachment('one.txt')] });
  await written.promise;
  assert.equal(drafts.committedText(draftStorageKey(scope.cwd, scope.sessionPath)), undefined, 'a reconnect cannot discard an in-flight revert');
  reply.reject(new Error('Lost acknowledgment'));
  await assert.rejects(pending, /Lost acknowledgment/);
  assert.equal(store.getDraft(scope).version, 2);
  await drafts.save(scope, draft);
  assert.deepEqual(store.getDraft(scope), { text: 'original', attachments: [], missing: [], version: 3 });
});
