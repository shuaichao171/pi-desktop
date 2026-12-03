export default async function composerRecoveryScenarios(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.reducedMotion(true);
  await review.evaluate(String.raw`(() => {
    const fixture = window.__modelReview;
    const state = window.__composerRecovery = { sends: [], pasted: '可编辑正文\n'.repeat(3000), drafts: new Map(), attachmentData: new Map(), saves: [] };
    const scopeKey = scope => JSON.stringify([scope.cwd, scope.sessionPath]);
    const draft = scope => {
      const key = scopeKey(scope);
      if (!state.drafts.has(key)) state.drafts.set(key, { version: 0, text: '', attachments: [], missing: [] });
      return state.drafts.get(key);
    };
    window.piDesktop.getInputDraft = async scope => structuredClone(draft(scope));
    window.piDesktop.putInputAttachment = async (scope, attachment) => {
      const id = crypto.randomUUID();
      const ref = { id, version: 1, kind: attachment.kind, name: attachment.name, mimeType: attachment.mimeType, size: attachment.kind === 'text' ? new TextEncoder().encode(attachment.text).length : attachment.data.length };
      state.attachmentData.set(scopeKey(scope) + ':' + id, { ref, attachment: structuredClone(attachment) });
      draft(scope).version++;
      return structuredClone(ref);
    };
    window.piDesktop.readInputAttachment = async (scope, id) => {
      const stored = state.attachmentData.get(scopeKey(scope) + ':' + id);
      if (!stored) throw new Error('Attachment not found in this draft');
      return structuredClone(stored.attachment);
    };
    window.piDesktop.saveInputDraft = async request => {
      const current = draft(request);
      if (request.expectedVersion !== current.version) throw new Error('草稿已被其他窗口修改');
      const attachments = request.attachmentIds.map(id => {
        const stored = state.attachmentData.get(scopeKey(request) + ':' + id);
        if (!stored) throw new Error('Attachment not found in this draft');
        return stored.ref;
      });
      const saved = { version: current.version + 1, text: request.text, attachments, missing: [] };
      state.drafts.set(scopeKey(request), saved);
      state.saves.push(structuredClone(request));
      return structuredClone(saved);
    };
    state.ready = path => {
      Object.assign(fixture.snapshot, { sessionId: path, sessionPath: path, messages: [], activities: [], error: null, historyTotal: 0 });
      fixture.emitAgent({ ...fixture.snapshot, type: 'ready' });
      fixture.emitAgent({ type: 'status', status: 'idle' });
    };
    state.upload = names => {
      const transfer = new DataTransfer();
      names.forEach(name => transfer.items.add(new File([name], name, { type: 'text/plain' })));
      const input = document.querySelector('.pd-composer-file-input');
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    window.piDesktop.submitInput = async request => { state.sends.push(structuredClone(request)); return { id: request.id, state: 'accepted' }; };
    state.ready('composer-recovery-main');
  })()`);
  const editor = '.pd-composer-shell textarea';
  await review.settle();
  await review.fill(editor, 'Before selected after');
  await review.evaluate(`(() => {
    const editor = document.querySelector('${editor}');
    editor.setSelectionRange(7, 15);
    const data = new DataTransfer();
    data.setData('text/plain', window.__composerRecovery.pasted);
    editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  })()`);
  await review.waitFor('document.querySelectorAll(".pd-composer-attachment").length === 1');
  await review.assert(`document.querySelector('${editor}').value === 'Before selected after'`, 'Long paste becomes an attachment without replacing the selected draft text');
  await review.click('.pd-composer-attachment button[aria-label^="插回输入框"]');
  await review.waitFor(`document.querySelector('${editor}').value === 'Before ' + window.__composerRecovery.pasted + ' after'`);
  await review.assert(`!document.querySelector('.pd-composer-attachment') && document.activeElement === document.querySelector('${editor}') && document.activeElement.selectionStart === 7 + window.__composerRecovery.pasted.length && document.activeElement.selectionStart === document.activeElement.selectionEnd`, 'Restore inserts exact text at the saved selection, removes the attachment, and restores the caret');
  await review.screenshot('composer-long-paste-restored');
  await review.fill(editor, 'Editable draft');
  await review.evaluate('window.__composerRecovery.upload(["first.txt", "second.txt", "third.txt"])');
  await review.waitFor('document.querySelectorAll(".pd-composer-attachment").length === 3');
  await review.evaluate('window.__composerRecovery.originalOrder = Array.from(document.querySelectorAll(".pd-composer-attachment-name")).map(node => node.firstChild.textContent).join(",")');
  await review.click('.pd-composer-attachment button[aria-label="移除附件 second.txt"]');
  await review.waitFor('document.querySelectorAll(".pd-composer-attachment").length === 2');
  await review.key('End');
  await review.key('x');
  await review.key('z', { ctrl: true });
  await review.assert(`document.querySelector('${editor}').value === 'Editable draft' && document.querySelectorAll('.pd-composer-attachment').length === 2`, 'Native text undo remains independent from attachment undo');
  await review.click('.pd-composer-attachment-history button[aria-label="撤销移除 second.txt"]');
  await review.waitFor('document.querySelectorAll(".pd-composer-attachment").length === 3');
  await review.assert('Array.from(document.querySelectorAll(".pd-composer-attachment-name")).map(node => node.firstChild.textContent).join(",") === window.__composerRecovery.originalOrder', 'Undo restores original attachment order');
  await review.click('.pd-composer-attachment-history button[aria-label="重新移除 second.txt"]');
  await review.waitFor('document.querySelectorAll(".pd-composer-attachment").length === 2');
  await review.assert(`document.querySelector('${editor}').value === 'Editable draft'`, 'Attachment history never rewrites the editor text');
  await review.viewport(700, 900);
  await review.screenshot('composer-attachment-undo-narrow');
  await review.click('.pd-send-button');
  await review.waitFor(`document.querySelector('${editor}').value === '' && !document.querySelector('.pd-composer-attachment-history')`);
  await review.assert('window.__composerRecovery.sends.at(-1).text === "Editable draft" && window.__composerRecovery.sends.at(-1).attachments.length === 2', 'Sending submits the current attachments and clears their undo history');
  await review.evaluate('window.__composerRecovery.upload(["draft-only.txt"])');
  await review.waitFor('document.querySelectorAll(".pd-composer-attachment").length === 1');
  await review.click('.pd-composer-attachment button[aria-label="移除附件 draft-only.txt"]');
  await review.waitFor('Boolean(document.querySelector(".pd-composer-attachment-history"))');
  await review.evaluate('window.__composerRecovery.ready("composer-recovery-other")');
  await review.waitFor('!document.querySelector(".pd-composer-attachment-history")');
  await review.assert('!document.querySelector(".pd-composer-attachment")', 'An attachment removed in one conversation cannot be restored into another conversation');
}
