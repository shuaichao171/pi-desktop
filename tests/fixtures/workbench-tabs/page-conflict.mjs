// node tests/fixtures/model-settings/run.mjs --run --scenario=../workbench-tabs/page-conflict.mjs
// The renderer edits a restored Markdown tab against an entirely in-memory disk.
import { IncompletePageWriteError } from '../../../packages/desktop/src/main/exclusivePageFile.ts';

function installPageFixture() {
  const { snapshot } = window.__modelReview;
  const path = '迭代计划.md';
  const tab = { id: 'plan', kind: 'page', title: path, path, pathSaved: true, dirty: false };
  localStorage.setItem('pi-desktop.workbench-tabs.v1', JSON.stringify([[snapshot.cwd, { activeId: tab.id, tabs: [tab] }]]));
  localStorage.setItem('pi-desktop.workbench-width', '420');

  const state = window.__pageReview = { files: {}, writes: [], busy: false, copies: [] };
  state.externalEdit = (content, version) => { state.files[path] = { content, revision: version.repeat(64) }; };
  state.externalEdit('# 迭代计划\n\n周一整理反馈。', 'a');
  window.piDesktop.readWorkspaceFileSnapshot = async name => structuredClone(state.files[name]);
  window.piDesktop.readWorkspaceFile = async name => state.files[name].content;
  window.piDesktop.exportWorkspacePage = async (title, content) => {
    state.copies.push({ title, content });
    if (state.copies.length === 1) return { exported: false, reason: 'exists' };
    return { exported: true, path: '/exports/计划副本.md' };
  };
  window.piDesktop.writeWorkspaceFile = async (name, content, options = {}) => {
    state.writes.push({ name, ...options });
    const current = state.files[name]?.revision ?? null;
    if (current && state.busy) return { saved: false, reason: 'save-as' };
    if (current && options.overwrite === false) return { saved: false, reason: 'exists', revision: current };
    if (options.expectedRevision !== undefined && options.expectedRevision !== current) {
      return { saved: false, reason: 'conflict', revision: current };
    }
    const revision = state.writes.length.toString(16).padStart(64, '0');
    state.files[name] = { content, revision };
    return { saved: true, revision };
  };
}

export default async function pageConflictScenario(review) {
  const state = 'window.__pageReview', disk = `${state}.files['迭代计划.md']`, writes = `${state}.writes`;
  const editor = '.pd-workbench-page-editor', title = '.pd-workbench-page-title';
  const save = '.pd-workbench-page-save', conflict = '.pd-workbench-page-status[data-save-conflict]';
  const overwrite = `${conflict} .pd-workbench-page-status-btn.is-danger`;
  const dirty = 'Boolean(document.querySelector(".pd-workbench-tab.is-active .pd-workbench-tab-dirty"))';
  const value = `document.querySelector('${editor}')?.value`;
  const draft = '# 迭代计划\n\n- 周一整理反馈\n- 周三评审原型\n- 周五发布更新';
  const waitForConflict = () => review.waitFor(`document.querySelector('${conflict}')?.textContent.includes('已在外部修改')`);

  await review.viewport(1360, 880);
  await review.reducedMotion(true);
  await review.reloadWithFixture(`(${installPageFixture.toString()})()`);
  await review.click('.pd-conversation-tabs-btn');
  await review.waitFor(`${value} === ${disk}.content && !${dirty}`);
  await review.fill(editor, draft);
  await review.evaluate(`${state}.externalEdit('同事的修改', 'b')`);
  await review.key('s', { ctrl: true });
  await waitForConflict();
  await review.assert(`${writes}.length === 1 && ${writes}[0].expectedRevision === 'a'.repeat(64) && ${disk}.content === '同事的修改'`, 'Ctrl+S checks the revision read on open and preserves the external edit');
  await review.assert(`${dirty} && ${value} === ${JSON.stringify(draft)}`, 'A conflict leaves the full draft in the editor and the tab marked unsaved');
  await review.screenshot('page-save-conflict');

  // A newer edit invalidates even an explicit confirmation of the preceding revision.
  await review.evaluate(`${state}.externalEdit('同事的第二次修改', 'c')`);
  await review.click(overwrite);
  await waitForConflict();
  await review.assert(`${writes}[1].expectedRevision === 'b'.repeat(64) && ${disk}.content === '同事的第二次修改' && ${dirty}`, 'The first confirmation cannot overwrite an unseen revision');
  await review.click(overwrite);
  await review.waitFor(`!${dirty} && !document.querySelector('${conflict}')`);
  await review.assert(`${writes}[2].expectedRevision === 'c'.repeat(64) && ${disk}.content === ${JSON.stringify(draft)}`, 'Confirming the latest conflict saves the original draft');

  const savedRevision = await review.evaluate(`${disk}.revision`);
  const copy = draft + '\n- 下周跟进反馈';
  await review.fill(editor, copy);
  await review.evaluate(`${state}.externalEdit('外部排期已更新', 'd')`);
  await review.click(save);
  await waitForConflict();
  await review.assert(`${writes}[3].expectedRevision === ${JSON.stringify(savedRevision)}`, 'Later edits are checked against the revision returned by the successful write');
  await review.evaluate(`${state}.busy = true`);
  await review.click(overwrite);
  await review.waitFor(`document.querySelector('${conflict}')?.textContent.includes('无法安全覆盖')`);
  await review.assert(`!document.querySelector('${overwrite}') && ${dirty} && ${value} === ${JSON.stringify(copy)} && ${disk}.content === '外部排期已更新'`, 'A busy file refuses even confirmed overwrites and keeps the draft intact');
  await review.screenshot('page-save-as-required');
  const exportCopy = 'button[data-action="export-page-copy"]';
  await review.click(exportCopy);
  await review.waitFor(`document.querySelector('.pd-workbench-page-status.is-error')?.textContent.includes('同名文件已存在')`);
  await review.click(exportCopy);
  await review.waitFor(`document.querySelector('.pd-workbench-page-status[role="status"]')?.textContent.includes('/exports/计划副本.md')`);
  await review.assert(`${state}.copies.length === 2 && ${state}.copies.every(c => c.title === '迭代计划.md' && c.content === ${JSON.stringify(copy)}) && ${dirty} && ${writes}.length === 5 && document.querySelector('${conflict}') !== null`, 'Exporting the draft preserves its workspace path, dirty state and pending conflict');
  await review.screenshot('page-export-copy');
  await review.click(`${conflict} [data-action="save-as"]`);
  await review.waitFor(`document.activeElement.matches('${title}')`);
  await review.fill(title, '迭代计划-草稿.md');
  await review.click(save);
  await review.waitFor(`!${dirty} && !document.querySelector('${conflict}')`);
  await review.assert(`${writes}.length === 6 && ${writes}[5].overwrite === false && ${disk}.content === '外部排期已更新' && ${state}.files['迭代计划-草稿.md']?.content === ${JSON.stringify(copy)}`, 'Save As creates a separate copy and preserves the external version');
  await review.screenshot('page-save-conflict-copy');

  // Only the error message survives IPC. Check both ways of creating a copy.
  await review.fill(title, '新计划.md');
  for (const [method, action, path] of [
    ['writeWorkspaceFile', save, '/project/新计划.md'],
    ['exportWorkspacePage', exportCopy, '/exports/新计划.md'],
  ]) {
    const message = new IncompletePageWriteError(path, new Error('ENOSPC')).message;
    await review.evaluate(`window.piDesktop.${method} = async () => { throw new Error(${JSON.stringify(message)}); }; true`);
    await review.click(action);
    const alert = `document.querySelector('.pd-workbench-page-status.is-error')?.textContent`;
    await review.waitFor(`${alert}?.includes(${JSON.stringify(path)})`);
    await review.assert(`${alert}.includes('请勿用作备份') && ${dirty} && ${value} === ${JSON.stringify(copy)}`, 'A partial write warns against using the copy as a backup and keeps the draft unsaved');
  }
  await review.screenshot('page-incomplete-copy');

  // A pending save outlives the editor on a workspace switch. A new editor
  // may already own the same tab again by the time the old write resolves.
  await review.reloadWithFixture(`(${installPageFixture.toString()})(); localStorage.setItem('pi-desktop.workbench-open', 'false');`);
  await review.evaluate(`(() => {
    const fixture = window.__modelReview, state = window.__pageReview;
    const origin = structuredClone(fixture.snapshot);
    state.switchProject = away => {
      const snapshot = away ? { ...origin, cwd: 'C:/renderer-review/another', sessionId: 'another', sessionPath: 'C:/renderer-review/another/chat.jsonl' } : origin;
      Object.assign(fixture.snapshot, snapshot);
      fixture.emitAgent({ type: 'reset', cwd: snapshot.cwd });
      fixture.emitAgent({ ...structuredClone(snapshot), type: 'ready' });
      fixture.emitAgent({ type: 'status', status: 'idle' });
    };
    const write = window.piDesktop.writeWorkspaceFile;
    window.piDesktop.writeWorkspaceFile = async (...args) => {
      const saved = await write(...args);
      await new Promise(resolve => { state.finishSave = resolve; });
      return saved;
    };
  })()`);
  await review.click('.pd-conversation-tabs-btn');
  await review.waitFor(`${value} === ${disk}.content`);
  await review.fill(editor, '保存时的内容');
  await review.click(save);
  await review.waitFor(`Boolean(${state}.finishSave)`);
  await review.evaluate(`${state}.switchProject(true)`);
  await review.waitFor(`!document.querySelector('${editor}')`);
  await review.evaluate(`${state}.switchProject(false)`);
  await review.waitFor(`${value} === '保存时的内容'`);
  await review.fill(editor, '切回之后的新内容');
  await review.evaluate(`${state}.finishSave()`);
  await review.settle();
  await review.assert(`${value} === '切回之后的新内容' && ${dirty} && localStorage.getItem('pi-desktop.workbench-tabs.v1').includes('切回之后的新内容')`, 'A stale save cannot overwrite or acknowledge changes made in a remounted tab');
}
