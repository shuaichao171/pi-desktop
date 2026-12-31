import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const stubs = {
  electron: `
    export const BrowserWindow = {
      fromWebContents: (wc) => globalThis.__guardWindows.get(wc) ?? null,
      getAllWindows: () => [],
    };
    export const ipcMain = { handle: (channel, handler) => globalThis.__guardHandlers.set(channel, handler) };
  `,
  '@earendil-works/pi-coding-agent': `export const getAgentDir = () => globalThis.__guardAgentDir;`,
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (stubs[specifier]) return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
    if (specifier.startsWith('./') && context.parentURL && new URL(context.parentURL).pathname.endsWith('.ts') && !/\.[cm]?[jt]s$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { registerInputAttachmentIpc } = await import('../packages/desktop/src/main/inputAttachmentIpc.ts');
const { acquireWriterLease } = await import('../packages/agent/src/sessionWriter.ts');
// Same file the package specifier resolves to, so the channel constants share one instance.
const { INPUT_FEATURE_CHANNELS: CH } = await import('../packages/shared/src/index.ts');

// A live main-frame renderer sender that satisfies requireRendererSender.
const sender = { mainFrame: {}, isDestroyed: () => false };
globalThis.__guardWindows = new Map([[sender, { isDestroyed: () => false, webContents: sender }]]);
globalThis.__guardHandlers = new Map();
const event = { sender, senderFrame: sender.mainFrame };
const invoke = (channel, ...args) => globalThis.__guardHandlers.get(channel)(event, ...args);

function setupAgentDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  globalThis.__guardAgentDir = dir;
  t.after(() => {
    delete globalThis.__guardAgentDir;
    rmSync(dir, { recursive: true, maxRetries: 3 });
  });
}

test('a transient writer lock retries asynchronously without bypassing version or deletion checks', async t => {
  setupAgentDir(t, 'pi-input-handoff-');
  const scope = { cwd: globalThis.__guardAgentDir, sessionPath: join(globalThis.__guardAgentDir, 'one.jsonl') };
  let live = [scope];
  const features = registerInputAttachmentIpc(() => live);
  t.after(() => features.dispose());
  const save = async (text, expectedVersion) => invoke(CH.saveInputDraft, { ...scope, text, expectedVersion, attachmentIds: [] });
  const put = async () => invoke(CH.putInputAttachment, scope, { kind: 'text', name: 'test', text: 'staged', mimeType: 'text/plain' });

  let unlock = features.storage.reserveDraftWrite(scope);
  const first = save('first', 0);
  unlock();
  assert.equal((await first).version, 1);

  const saveDraft = t.mock.method(features.storage, 'saveDraft');
  unlock = features.storage.reserveDraftWrite(scope);
  try {
    await assert.rejects(save('still locked', 1), /正在写入/);
    assert.equal(saveDraft.mock.callCount(), 4, 'a real writer cannot cause unlimited retries');
  } finally { unlock(); }
  assert.equal(features.storage.getDraft(scope).text, 'first');

  unlock = features.storage.reserveDraftWrite(scope);
  const stale = save('stale', 1);
  unlock();
  features.storage.saveDraft({ ...scope, expectedVersion: 1, text: 'newer', attachmentIds: [] });
  await assert.rejects(stale, /已被其他窗口修改/);
  assert.equal(features.storage.getDraft(scope).text, 'newer');

  unlock = features.storage.reserveDraftWrite(scope);
  const late = Promise.allSettled([put(), save('after deletion', 2)]);
  live = [];
  features.forgetScope(scope);
  features.storage.releaseScope(scope);
  unlock();
  for (const result of await late) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /已变化/);
  }
  assert.equal(features.storage.getDraft(scope).version, 0);
});

test('a busy attachment quota yields to IPC before retrying uploads and draft publication', async t => {
  setupAgentDir(t, 'pi-input-quota-');
  const root = globalThis.__guardAgentDir;
  const scopes = ['one', 'two'].map(name => ({ cwd: root, sessionPath: join(root, name + '.jsonl') }));
  const features = registerInputAttachmentIpc(() => scopes);
  t.after(() => features.dispose());
  const lock = join(features.storage.root, 'writers', 'attachments.sqlite');
  const whileBusy = work => {
    const release = acquireWriterLease(lock, 'held by another writer');
    try { return work(); }
    finally { release(); }
  };
  // The release can run only after each initial IPC handler returns control.
  let preparations = 0;
  const uploads = whileBusy(() => Promise.all(scopes.map(async (scope, i) =>
    invoke(CH.putInputAttachment, scope, {
      kind: 'text', name: 'note.txt', mimeType: 'text/plain',
      get text() { preparations++; return 'doc-' + i; },
    }))));
  assert.equal(preparations, 0, 'do not prepare payloads before the busy lease is released');
  const refs = await uploads;
  assert.ok(preparations > 0);
  const save = async i => invoke(CH.saveInputDraft, { ...scopes[i], text: 'new', expectedVersion: 0, attachmentIds: [refs[i].id] });
  const reads = t.mock.method(features.storage, 'read');
  const pending = whileBusy(() => save(0));
  assert.equal(reads.mock.callCount(), 0);
  const saved = await pending;
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(saved.version, 1);
  assert.equal(saved.attachments[0].id, refs[0].id);
  const stale = whileBusy(() => save(1));
  features.storage.saveDraft({ ...scopes[1], text: 'other window', expectedVersion: 0, attachmentIds: [] });
  await assert.rejects(stale, /已被其他窗口修改/);
  assert.equal(features.storage.getDraft(scopes[1]).text, 'other window');
});

test('long navigation bounds old handoffs without evicting a pending retry or deleting its draft', async t => {
  setupAgentDir(t, 'pi-input-history-');
  const cwd = globalThis.__guardAgentDir;
  const scope = i => ({ cwd, sessionPath: join(cwd, 'session-' + i + '.jsonl') });
  const active = scope('active'), pending = scope('pending'), old = scope('old'), recent = scope('recent');
  let live = [active, old, pending];
  const features = registerInputAttachmentIpc(() => live);
  t.after(() => features.dispose());
  const save = target => invoke(CH.saveInputDraft, { ...target, text: 'draft', attachmentIds: [], expectedVersion: 0 });
  await save(old);
  const unlock = features.storage.reserveDraftWrite(pending);
  let saving;
  try {
    saving = save(pending);
    live = [active];
    features.rememberScope(recent);
    for (let i = 0; i < 10_000; i++) {
      features.rememberScope(scope(i));
      if (i % 1000 === 0) invoke(CH.getInputDraft, recent);
    }
  } finally { unlock(); }
  assert.equal((await saving).text, 'draft');
  await assert.rejects(async () => invoke(CH.getInputDraft, old), /已变化/);
  assert.equal((await invoke(CH.getInputDraft, active)).version, 0);
  assert.equal((await invoke(CH.getInputDraft, recent)).version, 0);
  live = [old];
  assert.equal((await invoke(CH.getInputDraft, old)).text, 'draft', 'reopening restores access to the saved data');
});

test('a delayed write cannot follow a removed draft into a new handoff at the same path', async t => {
  setupAgentDir(t, 'pi-input-reused-');
  const cwd = globalThis.__guardAgentDir;
  const scope = { cwd, sessionPath: join(cwd, 'reused.jsonl') };
  const features = registerInputAttachmentIpc(() => []);
  t.after(() => features.dispose());
  const save = text => invoke(CH.saveInputDraft, { ...scope, text, attachmentIds: [], expectedVersion: 0 });
  for (const allowRollbackCheck of [false, true]) {
    features.rememberScope(scope);
    const release = features.storage.reserveDraftWrite(scope);
    let pending;
    try {
      pending = save('obsolete edit');
      features.forgetScope(scope, { allowRollbackCheck });
      features.rememberScope(scope);
    } finally { release(); }
    await assert.rejects(pending, /已变化/);
    assert.equal(features.storage.getDraft(scope).version, 0);
  }
  assert.equal((await save('new draft')).version, 1);
});

test('draft and attachment scopes authorize every live window, not just the main conversation', async t => {
  setupAgentDir(t, 'pi-input-guard-');
  const main = { cwd: 'C:\\main', sessionPath: 'C:\\sessions\\main.jsonl' };
  const pai = { cwd: 'C:\\pai-proj', sessionPath: 'C:\\sessions\\pai.jsonl' };
  let live = [main, pai];
  const features = registerInputAttachmentIpc(() => live);

  // The pai window's own scope passes the guard end to end. Regression: the
  // red banner "草稿无法保存到本机" came from get-draft rejecting this scope.
  assert.equal((await invoke(CH.getInputDraft, pai)).version, 0);
  const saved = await invoke(CH.saveInputDraft, { ...pai, expectedVersion: 0, text: 'pai note', attachmentIds: [] });
  assert.equal(saved.version, 1);
  assert.equal((await invoke(CH.getInputDraft, pai)).text, 'pai note');
  // Drafts stay isolated per scope.
  assert.equal((await invoke(CH.getInputDraft, main)).text, '');

  // A scope no live window owns is still refused.
  const stranger = { cwd: 'C:\\elsewhere', sessionPath: null };
  await assert.rejects(async () => invoke(CH.getInputDraft, stranger), /草稿所属工作区或会话已变化/);

  // rememberScope authorizes the deferred draft handoff after navigation.
  features.rememberScope(stranger);
  assert.equal((await invoke(CH.getInputDraft, stranger)).version, 0);

  // A scope that was live stays authorized after its window closes, matching
  // the original once-active semantics for the main conversation.
  live = [main];
  assert.equal((await invoke(CH.getInputDraft, pai)).text, 'pai note');
  features.forgetScope(pai);
  await assert.rejects(async () => invoke(CH.saveInputDraft, { ...pai, expectedVersion: 1, text: 'late', attachmentIds: [] }), /已变化/);
  await assert.rejects(async () => invoke(CH.putInputAttachment, pai, { kind: 'text', name: 'late', mimeType: 'text/plain', text: 'late' }), /已变化/);
  assert.equal((await invoke(CH.getInputDraft, stranger)).version, 0, 'other handoffs remain valid');
  live = [main, pai];
  assert.equal((await invoke(CH.getInputDraft, pai)).text, 'pai note', 'the host can explicitly reopen the same path');
  features.dispose();
  await assert.rejects(async () => invoke(CH.getInputDraft, main), /已关闭/);
  await assert.rejects(features.processPdf({}), /已关闭/);
});

test('a split pane may save the draft of the conversation it shows, and no other', async t => {
  const { registerPaneSlot, unregisterPaneSlot } = await import('../packages/desktop/src/main/paneRegistry.ts');
  setupAgentDir(t, 'pi-input-guard-pane-');
  globalThis.__guardHandlers = new Map();
  const features = registerInputAttachmentIpc(() => [{ cwd: 'C:\\main', sessionPath: 'C:\\sessions\\main.jsonl' }]);
  const paneSender = { mainFrame: {}, isDestroyed: () => false };
  const pane = { webContents: paneSender, parentWin: { isDestroyed: () => false }, cwd: 'C:\\pane', sessionPath: 'C:\\sessions\\pane.jsonl', liveSessionPath: null };
  registerPaneSlot(pane);
  const fromPane = (channel, ...args) => globalThis.__guardHandlers.get(channel)({ sender: paneSender, senderFrame: paneSender.mainFrame }, ...args);
  try {
    const scope = { cwd: pane.cwd, sessionPath: pane.sessionPath };
    assert.equal((await fromPane(CH.getInputDraft, scope)).version, 0, 'the requested conversation counts while the pane is loading');
    pane.liveSessionPath = pane.sessionPath;
    await fromPane(CH.saveInputDraft, { ...scope, expectedVersion: 0, text: 'pane note', attachmentIds: [] });
    assert.equal((await fromPane(CH.getInputDraft, scope)).text, 'pane note');
    await assert.rejects(async () => fromPane(CH.getInputDraft, { ...scope, sessionPath: 'C:\\sessions\\other.jsonl' }), /草稿所属工作区或会话已变化/);
    await assert.rejects(async () => fromPane(CH.getInputDraft, { cwd: 'C:\\other', sessionPath: pane.sessionPath }), /草稿所属工作区或会话已变化/);
  } finally {
    unregisterPaneSlot(paneSender);
    features.dispose();
  }
});
