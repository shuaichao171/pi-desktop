import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compilePanel } from './helpers/settings-panel.mjs';
import * as attachmentPolicy from '../packages/shared/src/attachmentPolicy.ts';
import * as composerDrafts from '../packages/ui/src/composerDrafts.ts';
import * as composerContext from '../packages/ui/src/composerContext.ts';
import * as composerSlash from '../packages/ui/src/composerSlash.ts';
import * as transfer from '../packages/ui/src/workspaceContextTransfer.ts';
import * as composerAttachmentRecovery from '../packages/ui/src/composerAttachmentRecovery.ts';
import * as persistedDrafts from '../packages/ui/src/persistedDrafts.ts';
import * as promptHistory from '../packages/ui/src/promptHistory.ts';

const mount = compilePanel('Composer');
const tick = () => new Promise(resolve => setImmediate(resolve));
const file = name => ({ kind: 'text', name, text: name, mimeType: 'text/plain' });

function fixture({ navigating = false, retry = false } = {}) {
  const read = Promise.withResolvers(), saves = [], sends = [];
  let retryRead;
  const state = {
    cwd: 'workspace', sessionId: 'session', sessionPath: 'session.jsonl', status: 'idle',
    messages: [], queuedMessages: [], backgroundDraftTransfers: [], navigationPending: navigating,
    send: async (...args) => sends.push(args),
    bridge: {
      getInputDraft: () => {
        if (retry) { retry = false; return Promise.reject(new Error('Try again')); }
        return read.promise;
      },
      readInputAttachment: async (_scope, id) => {
        if (id === 'missing.txt') throw new Error('Missing file');
        return file(id);
      },
      putInputAttachment: async (_scope, item) => ({ id: item.name }),
      saveInputDraft: async request => { saves.push(request); return { version: request.expectedVersion + 1 }; },
    },
  };
  const store = { getState: () => state, setState: patch => Object.assign(state, patch) }, window = new EventTarget();
  const render = mount(state, {
    '../store': { useChatStoreInstance: () => store },
    '@pidesktop/shared': { agentCapabilities: () => ({ steer: true }) },
    '@pidesktop/shared/attachmentPolicy': attachmentPolicy,
    '../composerDrafts': composerDrafts,
    '../composerContext': composerContext,
    '../composerSlash': composerSlash,
    '../workspaceContextTransfer': transfer,
    '../composerAttachmentRecovery': composerAttachmentRecovery,
    '../persistedDrafts': persistedDrafts,
    '../promptHistory': promptHistory,
    '../useDraftPrewarm': { useDraftPrewarm() {} },
    '../useNextInputSuggestion': { useNextInputSuggestion: () => null },
    '../conversationCopy': { useConversationCopy: () => key => key },
    '../busyInputBehavior': { useBusyInputBehavior: () => ['followUp'] },
  }, { window, clearTimeout, setTimeout: callback => { retryRead = callback; }, requestAnimationFrame: callback => callback() });
  const editor = () => render().find(node => node.type === 'textarea').props;
  const send = () => render().find(node => node.props['data-action'] === 'send').props;
  const paste = async () => {
    editor().onPaste({ preventDefault() {}, clipboardData: { files: [new File(['new'], 'new.txt', { type: 'text/plain' })] } });
    await tick();
    render();
  };
  const restore = async (...names) => {
    read.resolve({ version: 1, text: 'Old draft', attachments: names.map(name => ({ id: name, name })), missing: names.filter(name => name === 'missing.txt') });
    await tick();
    render();
    await tick();
  };
  render();
  const reconnectWithText = async (text, ...names) => {
    state.bridge = { ...state.bridge, getInputDraft: async () => ({
      version: 3, text, attachments: names.map(name => ({ id: name, name })), missing: names.filter(name => name === 'missing.txt'),
    }) };
    render();
    await tick();
    render();
    await tick();
  };
  const reconnect = (...names) => reconnectWithText('Old draft', ...names);
  const edit = async value => {
    editor().onChange({ target: { value } });
    render();
    await tick();
  };
  return { editor, edit, send, state, paste, restore, saves, sends, render, reconnect, reconnectWithText, window, retryRead: () => retryRead() };
}

async function visit(f, id) {
  f.state.sessionId = 'session-' + id;
  f.state.sessionPath = id + '.jsonl';
  f.render(); await tick();
  f.render(); await tick();
  return f.editor().value;
}

test('navigation drops old confirmed drafts, reads the current host version and keeps recent rows warm', async () => {
  const f = fixture();
  const storage = new Map(), reads = new Map();
  f.window.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  };
  f.state.bridge.getInputDraft = async ({ sessionPath }) => {
    const version = (reads.get(sessionPath) ?? 0) + 1;
    reads.set(sessionPath, version);
    return { version, text: sessionPath + '-' + version, attachments: [{ id: sessionPath }], missing: [] };
  };
  for (let i = 0; i < 50; i++) assert.equal(await visit(f, i), i + '.jsonl-1');
  assert.equal(await visit(f, 48), '48.jsonl-1');
  assert.equal(await visit(f, 0), '0.jsonl-2');
  assert.equal(reads.get('0.jsonl'), 2);
  assert.equal(f.saves.length, 0, 'revisiting must not overwrite newer remote text from the legacy cache');
});

test('cache pressure preserves unconfirmed input, missing attachments and conflicted local edits', async () => {
  const f = fixture(), reads = [], writes = [];
  const pending = Promise.withResolvers();
  f.state.bridge.getInputDraft = async ({ sessionPath }) => {
    reads.push(sessionPath);
    const missing = sessionPath === 'missing.jsonl';
    return { version: 1, text: '', attachments: missing ? [{ id: 'missing.txt', name: 'missing.txt' }] : [], missing: missing ? ['missing.txt'] : [] };
  };
  f.state.bridge.saveInputDraft = async ({ sessionPath }) => {
    writes.push(sessionPath);
    if (sessionPath === 'busy.jsonl') return pending.promise;
    if (sessionPath === 'offline.jsonl') throw new Error('offline');
    throw new Error('草稿已被其他窗口修改');
  };
  for (const key of ['busy', 'offline', 'conflict']) {
    await visit(f, key);
    await f.edit('local ' + key);
  }
  await visit(f, 'missing');
  for (let i = 0; i < 40; i++) await visit(f, i);
  for (const key of ['busy', 'offline', 'conflict']) assert.equal(await visit(f, key), 'local ' + key);
  await visit(f, 'missing');
  assert.equal(f.send().disabled, true);
  assert.deepEqual(writes.filter(path => !['busy.jsonl', 'offline.jsonl', 'conflict.jsonl'].includes(path)), []);
  assert.equal(reads.filter(path => path === 'missing.jsonl').length, 1);
  pending.resolve({ version: 2 }); await tick();
});

test('missing-file warnings remain bounded and old partial drafts rehydrate without a write', async () => {
  const f = fixture(), reads = new Map();
  f.state.bridge.getInputDraft = async ({ sessionPath }) => {
    const version = (reads.get(sessionPath) ?? 0) + 1;
    reads.set(sessionPath, version);
    const missing = version === 1 ? ['missing.txt'] : [];
    return { version, text: 'version ' + version, missing,
      attachments: ['kept.txt', ...missing].map(name => ({ id: name, name })) };
  };
  for (let i = 0; i < 40; i++) await visit(f, i);
  assert.equal(await visit(f, 38), 'version 1');
  assert.equal(f.send().disabled, true);
  assert.equal(await visit(f, 0), 'version 2');
  assert.equal(f.send().disabled, false);
  assert.equal(f.saves.length, 0);
});

test('slow reads for abandoned conversations do not retain old drafts or replace text after a fresh visit', async () => {
  const f = fixture(), old = Promise.withResolvers();
  let reads = 0;
  f.state.bridge.getInputDraft = async ({ sessionPath }) => {
    if (sessionPath === 'slow.jsonl' && ++reads === 1) return old.promise;
    return { version: 2, text: 'newer', attachments: [], missing: [] };
  };
  await visit(f, 'slow');
  for (let n = 0; n < 32; n++) await visit(f, n);
  const latest = await visit(f, 'slow');
  old.resolve({ version: 1, text: 'stale', attachments: [], missing: [] });
  await tick(); f.render();
  assert.equal(reads, 2);
  assert.equal(latest, 'newer');
  assert.equal(f.editor().value, 'newer');
});

test('clearing text during navigation before the draft read starts does not resurrect it', async () => {
  const f = fixture({ navigating: true });
  f.editor().onChange({ target: { value: 'editing' } });
  f.editor().onChange({ target: { value: '' } });
  f.state.navigationPending = false;
  f.editor();
  await f.restore('old.txt');
  assert.equal(f.editor().value, '');
  assert.equal(f.saves.at(-1).text, '');
  assert.deepEqual(f.saves.at(-1).attachmentIds, ['old.txt']);
});

test('a paste during draft recovery keeps stored files ahead of the new one', async () => {
  const f = fixture();
  await f.paste();
  await f.restore('old.txt');
  assert.deepEqual(f.saves.at(-1).attachmentIds, ['old.txt', 'new.txt']);
  assert.equal(f.send().disabled, false);
});

test('a paste during recovery cannot silently dismiss a missing persisted file', async () => {
  const f = fixture();
  await f.paste();
  await f.restore('old.txt', 'missing.txt');
  assert.equal(f.send().disabled, true);
  assert.deepEqual(f.saves, []);
});

test('a background retry cannot add stale files after a send has been submitted', async () => {
  const f = fixture({ retry: true });
  await f.paste();
  const ack = Promise.withResolvers();
  f.state.send = () => ack.promise;
  assert.equal(f.send().disabled, false);
  f.send().onClick();
  f.retryRead();
  await f.restore('old.txt', 'missing.txt');
  assert.deepEqual(f.saves.at(-1).attachmentIds, ['new.txt']);
  ack.resolve();
  await tick();
  assert.equal(f.editor().value, '');
  assert.equal(f.render().some(node => node.props['aria-label'] === 'composer.removeAttachment'), false);
});

test('revisiting an unchanged draft never writes a stale snapshot over another window', async () => {
  const f = fixture();
  await f.restore('old.txt');
  assert.deepEqual(f.saves, []);
  await f.edit('Saved in this window');
  const writes = f.saves.length;
  f.state.navigationPending = true;
  f.render();
  f.state.navigationPending = false;
  f.render();
  await tick();
  assert.equal(f.saves.length, writes);
});

test('reverting to the last known text still saves after losing an acknowledgment', async () => {
  const f = fixture();
  await f.restore();
  const save = f.state.bridge.saveInputDraft;
  f.state.bridge.saveInputDraft = async request => {
    await save(request);
    throw new Error('Disconnected after save');
  };
  await f.edit('Changed');
  f.state.bridge.saveInputDraft = save;
  await f.edit('Old draft');
  assert.deepEqual(f.saves.map(write => write.text), ['Changed', 'Old draft']);
});

test('reconnecting adopts newer host text and clears once local edits have been committed', async () => {
  const f = fixture();
  await f.restore('old.txt');
  await f.edit('Saved in this window');
  assert.equal(f.saves.at(-1).text, 'Saved in this window');
  const writes = f.saves.length;
  await f.reconnectWithText('Revised elsewhere', 'later.txt');
  assert.equal(f.editor().value, 'Revised elsewhere');
  await f.reconnectWithText('');
  assert.equal(f.editor().value, '');
  assert.equal(f.saves.length, writes);
});

for (const text of ['Unsaved local edit', '']) test('reconnecting preserves an unsaved ' + (text ? 'edit' : 'clear'), async () => {
  const f = fixture();
  await f.restore('old.txt');
  const save = f.state.bridge.saveInputDraft;
  f.state.bridge.saveInputDraft = async () => { throw new Error('Disconnected'); };
  await f.edit(text);
  f.state.bridge.saveInputDraft = save;
  await f.reconnectWithText('Older on disk', 'later.txt');
  assert.equal(f.editor().value, text);
  assert.equal(f.saves.at(-1).text, text);
  assert.deepEqual(f.saves.at(-1).attachmentIds, ['later.txt']);
});

test('reconnecting after an empty attachment list still restores files saved on disk', async () => {
  const f = fixture();
  await f.restore();
  await f.reconnect('later.txt');
  await f.edit('New text');
  assert.deepEqual(f.saves.at(-1).attachmentIds, ['later.txt']);
});

test('reconnecting keeps new host files without duplicating old files or reviving host removals', async () => {
  const f = fixture();
  await f.restore('old.txt', 'removed.txt');
  await f.reconnect('old.txt', 'later.txt');
  await f.edit('New text');
  assert.deepEqual(f.saves.at(-1).attachmentIds, ['old.txt', 'later.txt']);
});

test('reconnecting refreshes missing file warnings even with a non-empty composer', async () => {
  const f = fixture();
  await f.restore('old.txt');
  const count = f.saves.length;
  await f.reconnect('old.txt', 'missing.txt');
  assert.equal(f.send().disabled, true);
  assert.equal(f.saves.length, count);
  await f.reconnect('old.txt', 'fixed.txt');
  assert.equal(f.send().disabled, false);
  await f.edit('New text');
  assert.deepEqual(f.saves.at(-1).attachmentIds, ['old.txt', 'fixed.txt']);
});

test('reconnecting keeps unsaved local additions and removals while importing other new files', async () => {
  const f = fixture();
  await f.restore('old.txt', 'keep.txt');
  const save = f.state.bridge.saveInputDraft;
  f.state.bridge.saveInputDraft = async () => { throw new Error('Disconnected'); };
  f.render().find(node => node.props['aria-label'] === 'composer.removeAttachment').props.onClick();
  await f.paste();
  await tick();
  f.state.bridge.saveInputDraft = save;
  await f.reconnectWithText('Newer host text', 'old.txt', 'keep.txt', 'later.txt');
  assert.equal(f.saves.at(-1).text, 'Newer host text');
  assert.deepEqual(f.saves.at(-1).attachmentIds, ['keep.txt', 'later.txt', 'new.txt']);
});

test('a paste whose acknowledgment was lost is not added twice after reconnect', async () => {
  const f = fixture();
  await f.restore('old.txt');
  const save = f.state.bridge.saveInputDraft;
  f.state.bridge.saveInputDraft = async () => { throw new Error('Disconnected'); };
  await f.paste();
  await tick();
  f.state.bridge.saveInputDraft = save;
  await f.reconnect('old.txt', 'new.txt');
  await f.edit('New text');
  assert.deepEqual(f.saves.at(-1).attachmentIds, ['old.txt', 'new.txt']);
});

for (const first of ['context', 'draft']) test('fresh context survives a concurrent recovery when ' + first + ' arrives first', async () => {
  const f = fixture();
  const source = { kind: 'file', path: 'a.txt', workspace: 'workspace' };
  const context = Promise.withResolvers();
  f.state.bridge.readInputAttachment = async () => ({ ...file('old.txt'), source });
  f.state.bridge.readContext = () => context.promise;
  f.window.dispatchEvent(new CustomEvent(transfer.ADD_CONTEXT_EVENT, { detail: source }));
  if (first === 'draft') await f.restore('old.txt');
  context.resolve({ ...file('fresh.txt'), source });
  await tick();
  f.render();
  if (first === 'context') await f.restore('old.txt');
  await tick();
  assert.deepEqual(f.saves.at(-1).attachmentIds, ['fresh.txt']);
});

test('overlapping additions stay visible when they exceed the cap, until the user removes one', async () => {
  const f = fixture();
  await f.paste();
  const stored = Array.from({ length: attachmentPolicy.MAX_ATTACHMENTS }, (_, i) => i + '.txt');
  await f.restore(...stored);
  const buttons = f.render().filter(node => node.props['aria-label'] === 'composer.removeAttachment');
  assert.equal(buttons.length, stored.length + 1);
  assert.ok(f.render().some(node => node.props.role === 'alert' && node.props.children === 'composer.maxAttachments'));
  assert.equal(f.send().disabled, true);
  f.editor().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} });
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.saves, []);
  buttons[0].props.onClick();
  assert.equal(f.send().disabled, false);
  await tick();
  assert.deepEqual(f.saves.at(-1).attachmentIds, [...stored.slice(1), 'new.txt']);
});

test('merging a fresh context read supersedes that source only, even when an upload shares its name', () => {
  const old = { ...file('old'), source: { kind: 'file', path: 'a.txt', workspace: 'project' } };
  const fresh = { ...file('new'), source: { ...old.source } };
  const upload = file('new');
  assert.deepEqual(composerDrafts.mergeDraftAttachments([old, upload], [fresh]), [upload, fresh]);
});
