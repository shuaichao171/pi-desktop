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
