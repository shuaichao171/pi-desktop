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
