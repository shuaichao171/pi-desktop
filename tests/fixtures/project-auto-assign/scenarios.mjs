// 识别项目目录：设置「对话」页的开关默认开启；临时对话的第一条消息写了目录时，输入框上方出现横幅，
// 选择「转移」后横幅立即消失、前台立即移入目标项目，后台等本轮结束再落盘迁移。全部为模拟 bridge。
// node tests/fixtures/model-settings/run.mjs --run --scenario=../project-auto-assign/scenarios.mjs
function installFixture(retry = false) {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const state = window.__projectOfferReview = { resolved: [], registered: [], submitted: [] };
  const { cwd, sessionPath, sessionId, messages } = fixture.snapshot;
  const target = { cwd: 'D:\\work\\new-app', sessionPath: 'D:\\sessions\\session.jsonl', sessionId };
  bridge.getDefaultWorkspace = async () => cwd;
  bridge.listWorkspaces = async () => [cwd, ...state.registered];
  bridge.listSessionsPage = async () => ({ sessions: [], total: 0, hasMore: false, revision: 1 });
  bridge.resolveProjectDirectory = async candidates => { state.resolved.push(candidates); return target.cwd; };
  bridge.registerProjectWorkspace = async dir => { state.registered.push(dir); return dir; };
  bridge.listSessionGroups = async () => {
    if (state.staged) state.groupsRefreshed = true;
    const paths = state.deletedSource ? [] : [sessionPath];
    if (state.staged) paths.push(target.sessionPath);
    return [{ id: 'review', name: '审查', sessionPaths: paths }];
  };
  bridge.moveSessionToWorkspace = async () => {
    state.staged = true;
    return { cwd: target.cwd, path: target.sessionPath, moveId: 'move-test' };
  };
  bridge.deleteSession = async path => { state.deletedSource = path === sessionPath; };
  state.open = name => {
    const scope = name === 'moved' ? target : { cwd, sessionId: 'other', sessionPath: 'C:\\renderer-review\\other.jsonl' };
    const history = name === 'moved' ? messages : [];
    Object.assign(fixture.snapshot, scope, { status: 'idle', messages: history, historyTotal: history.length });
    fixture.emitAgent({ ...fixture.snapshot, type: 'ready' });
    fixture.emitAgent({ type: 'status', status: 'idle' });
  };
  state.finishReply = () => fixture.emitAgent({ type: 'session-runtime', cwd, path: sessionPath, runtime: { phase: 'idle' } });

  const key = scope => JSON.stringify([scope.cwd, scope.sessionPath]);
  const drafts = new Map(), files = new Map();
  if (retry) {
    const storageKey = scope => 'pi-desktop:draft:' + encodeURIComponent(scope.cwd) + ':' + encodeURIComponent(scope.sessionPath);
    localStorage.removeItem(storageKey(fixture.snapshot));
    localStorage.removeItem(storageKey(target));
    state.finishRead = () => {};
    state.targetDraft = () => drafts.get(key(target));
    state.cachedTarget = () => localStorage.getItem(storageKey(target));
    bridge.switchWorkspace = async folder => {
      if (folder !== target.cwd || state.failFirstOpen) return;
      await new Promise(resolve => { state.failFirstOpen = resolve; });
      throw new Error('Folder unavailable');
    };
    bridge.switchSession = async path => {
      const scope = path === target.sessionPath ? target : { cwd, sessionId, sessionPath };
      Object.assign(fixture.snapshot, scope, { status:'idle' });
      fixture.emitAgent({ ...fixture.snapshot, type:'ready' });
      fixture.emitAgent({ type:'status', status:'idle' });
    };
    bridge.deleteSession = async (path, cleanup) => {
      if (path === target.sessionPath && cleanup.action === 'rollback') {
        drafts.delete(key(target));
        state.staged = false;
        state.rolledBack = true;
      } else if (path === sessionPath && cleanup.action === 'commit') state.deletedSource = true;
    };
  }
  bridge.putInputAttachment = async (scope, file) => {
    const id = crypto.randomUUID();
    const ref = { id, version: 1, kind: file.kind, name: file.name, mimeType: file.mimeType, size: file.text.length };
    files.set(id, { owner: key(scope), file: structuredClone(file), ref });
    return ref;
  };
  bridge.saveInputDraft = async request => {
    const saved = { version: request.expectedVersion + 1, text: request.text, attachments: request.attachmentIds.map(id => files.get(id).ref), missing: [] };
    drafts.set(key(request), saved);
    return structuredClone(saved);
  };
  bridge.getInputDraft = async scope => {
    const saved = drafts.get(key(scope));
    if (key(scope) === key(target) && saved?.attachments.length === 1) state.targetRead = saved.text;
    return structuredClone(saved ?? { version: 0, text: '', attachments: [], missing: [] });
  };
  bridge.readInputAttachment = async (scope, id) => {
    const stored = files.get(id);
    if (stored?.owner !== key(scope)) throw new Error('Attachment belongs to another draft');
    if (key(scope) === key(target) && !state.finishRead) {
      state.fileRead = stored.file.text;
      await new Promise(resolve => { state.finishRead = resolve; });
    }
    return structuredClone(stored.file);
  };
  bridge.submitInput = async request => {
    state.submitted.push(request.text);
    const message = { id: 'entry-' + request.id, order: 0, role: 'user', text: request.text, attachments: [], status: 'done' };
    fixture.snapshot.messages.push(message);
    fixture.snapshot.historyTotal = 1;
    fixture.snapshot.status = 'busy';
    fixture.emitAgent({ type: 'user-message', ...message });
    fixture.emitAgent({ type: 'status', status: 'busy' });
    return { id: request.id, state: 'accepted' };
  };
}

export default async function projectAutoAssignScenarios(review) {
  const toggle = '[data-setting="project-auto-assign"]';
  const textarea = '.pd-composer-shell textarea';
  await review.waitFor('window.__modelReview?.ready === true && Boolean(document.querySelector(".pd-activity-bar"))');
  await review.viewport(1440, 900);
  await review.reducedMotion(true);
  await review.reloadWithFixture(`(${installFixture.toString()})()`);
  await review.waitFor(`Boolean(document.querySelector(${JSON.stringify(textarea)}))`);

  // Settings: on by default.
  await review.click('.pd-settings-entry');
  await review.waitFor(`[...document.querySelectorAll('.pd-settings-nav button')].some(e => e.textContent.trim() === '对话')`);
  await review.clickText('.pd-settings-nav button', '对话');
  await review.waitFor(`Boolean(document.querySelector('${toggle}'))`);
  await review.assert(`document.querySelector('${toggle}').getAttribute('aria-checked') === 'true'`, 'The switch is on by default');
  await review.evaluate(`document.querySelector('${toggle}').scrollIntoView({ block: 'center' })`);
  await review.screenshot('auto-assign-01-settings');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-settings-dialog")');

  // The first message names a folder: it is sent as usual and the bar appears.
  await review.fill(textarea, 'D:\\work\\new-app 审查项目');
  await review.click(textarea);
  await review.key('Enter');
  await review.waitFor('Boolean(document.querySelector(".pd-project-offer"))');
  await review.assert(`window.__projectOfferReview.submitted.length === 1 && window.__projectOfferReview.submitted[0] === 'D:\\\\work\\\\new-app 审查项目'`, 'The message is sent unchanged without waiting for the bar');
  await review.assert(`window.__projectOfferReview.resolved[0]?.[0] === 'D:\\\\work\\\\new-app'`, 'The folder is checked by the main process');
  await review.assert(`document.querySelector('.pd-project-offer').textContent.includes('new-app') && Boolean(document.querySelector('.pd-project-offer-move'))`, 'The bar names the folder and offers to move');
  await review.screenshot('auto-assign-02-offer');

  // A second file can keep the same session ID after an interrupted handoff.
  await review.evaluate(`(() => {
    const fixture = window.__modelReview;
    fixture.emitAgent({ ...fixture.snapshot, type: 'ready', sessionPath: fixture.snapshot.sessionPath + '.copy' });
  })()`);
  await review.waitFor('!document.querySelector(".pd-project-offer")');
  await review.evaluate(`(() => {
    const fixture = window.__modelReview;
    fixture.emitAgent({ ...fixture.snapshot, type: 'ready' });
    fixture.emitAgent({ type: 'status', status: 'busy' });
  })()`);
  await review.waitFor('!!document.querySelector(".pd-project-offer-move")');

  // Accepting during a running reply dismisses the bar immediately and moves the conversation into the project in the UI.
  await review.click('.pd-project-offer-move');
  await review.waitFor('!document.querySelector(".pd-project-offer")');
  await review.assert(`window.__projectOfferReview.registered[0] === 'D:\\\\work\\\\new-app'`, 'The new project is registered immediately');
  await review.assert(`document.querySelector('.pd-workspace-open-label')?.textContent?.trim() === 'new-app'`, 'The conversation header switches to the target project immediately');
  await review.screenshot('auto-assign-03-moved-immediately');

  // Type a follow-up while the reply is still running, then leave this conversation.
  await review.fill(textarea, '下一条消息');
  await review.evaluate(`(() => {
    const data = new DataTransfer();
    data.items.add(new File(['pending content'], 'notes.txt', { type: 'text/plain' }));
    const input = document.querySelector('.pd-composer-file-input');
    input.files = data.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await review.waitFor('Boolean(document.querySelector(".pd-composer-attachment"))');
  await review.evaluate('window.__projectOfferReview.open("other")');
  await review.waitFor('!document.querySelector(".pd-composer-attachment")');
  await review.fill(textarea, '另一个会话的草稿');
  await review.evaluate('window.__projectOfferReview.finishReply()');
  await review.waitFor('Boolean(window.__projectOfferReview.finishRead)');
  await review.assert('window.__projectOfferReview.deletedSource === undefined', 'The original survives while attachment readback is pending');
  await review.evaluate('window.__projectOfferReview.finishRead()');
  await review.waitFor('window.__projectOfferReview.deletedSource === true');
  await review.waitFor('window.__projectOfferReview.groupsRefreshed === true');
  await review.assert('window.__projectOfferReview.targetRead === "下一条消息" && window.__projectOfferReview.fileRead === "pending content"', 'Both text and attachment are readable under the new scope');
  await review.assert('document.querySelector(".pd-composer-shell textarea").value === "另一个会话的草稿" && !document.querySelector(".pd-composer-attachment")', 'Background relocation leaves the current composer alone');
  await review.evaluate('window.__projectOfferReview.open("moved")');
  await review.waitFor('document.querySelector(".pd-composer-shell textarea").value === "下一条消息" && document.querySelector(".pd-composer-attachment-name")?.textContent.includes("notes.txt")');
  await review.screenshot('auto-assign-04-restored-draft');

  // A failed optimistic switch leaves the source editable. A second attempt
  // must not merge the retired copy back into the user's corrected draft.
  await review.reloadWithFixture(`(${installFixture.toString()})(true)`);
  await review.fill(textarea, 'D:\\work\\new-app 审查项目');
  await review.click(textarea);
  await review.key('Enter');
  await review.click('.pd-project-offer-move');
  await review.fill(textarea, '第一次草稿');
  await review.evaluate(`(() => {
    const data = new DataTransfer();
    data.items.add(new File(['obsolete'], 'old.txt', { type: 'text/plain' }));
    const input = document.querySelector('.pd-composer-file-input');
    input.files = data.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await review.waitFor('!!document.querySelector(".pd-composer-attachment")');
  await review.evaluate('window.__modelReview.emitAgent({type:"status",status:"idle"})');
  await review.waitFor('!!window.__projectOfferReview.failFirstOpen');
  await review.waitFor('document.querySelector(".pd-composer-shell textarea").value === "第一次草稿"');
  await review.evaluate('window.__projectOfferReview.failFirstOpen()');
  await review.waitFor('window.__projectOfferReview.rolledBack && !!document.querySelector(".pd-project-offer.is-failed")');
  await review.click('.pd-composer-attachment button[aria-label="移除附件 old.txt"]');
  await review.fill(textarea, '修订后的草稿');
  await review.assert('window.__projectOfferReview.cachedTarget() === null', 'Rollback clears the cached text of the removed copy');
  await review.click('.pd-project-offer-move');
  await review.waitFor('window.__projectOfferReview.deletedSource === true');
  await review.settle();
  await review.screenshot('auto-assign-05-retry');
  await review.assert('!document.querySelector(".pd-composer-attachment") && window.__projectOfferReview.targetDraft()?.attachments.length === 0', 'A removed file is not restored by retrying the move');
  await review.assert('document.querySelector(".pd-composer-shell textarea").value === "修订后的草稿" && window.__projectOfferReview.targetDraft()?.text === "修订后的草稿"', 'Retry keeps only the corrected draft in the editor and on disk');
}
