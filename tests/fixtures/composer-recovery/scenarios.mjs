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
    editor.setSelectionRange(7, 15, 'forward');
    const data = new DataTransfer();
    data.setData('text/plain', window.__composerRecovery.pasted);
    editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  })()`);
  await review.waitFor('document.querySelectorAll(".pd-composer-attachment").length === 1');
  await review.assert(`document.querySelector('${editor}').value === 'Before selected after'`, 'Long paste becomes an attachment without replacing the selected draft text');
  await review.click('.pd-composer-attachment button[aria-label^="插回输入框"]');
  await review.waitFor(`document.querySelector('${editor}').value === 'Before selected' + window.__composerRecovery.pasted + ' after'`);
  await review.assert(`!document.querySelector('.pd-composer-attachment') && document.activeElement === document.querySelector('${editor}') && document.activeElement.selectionStart === 15 + window.__composerRecovery.pasted.length && document.activeElement.selectionStart === document.activeElement.selectionEnd`, 'Restore preserves the selected draft, inserts at its active end, removes the attachment, and restores the caret');
  await review.waitFor(`window.__composerRecovery.saves.at(-1)?.text === 'Before selected' + window.__composerRecovery.pasted + ' after' && window.__composerRecovery.saves.at(-1)?.attachmentIds.length === 0`);
  await review.screenshot('composer-long-paste-restored');
  for (const selection of [
    { start: 7, end: 15, direction: 'backward', caret: 7 },
    { start: 0, end: 21, direction: 'forward', caret: 21 },
    { start: 0, end: 21, direction: 'backward', caret: 0 },
    { start: 7, end: 7, direction: 'none', caret: 7 },
    { start: 7, end: 15, direction: 'forward', caret: 15, keyboard: true },
  ]) {
    const draft = 'Before selected after';
    const attachment = 'insert.txt';
    const expected = draft.slice(0, selection.caret) + attachment + draft.slice(selection.caret);
    await review.fill(editor, draft);
    await review.evaluate(`window.__composerRecovery.upload([${JSON.stringify(attachment)}])`);
    await review.waitFor('document.querySelectorAll(".pd-composer-attachment").length === 1');
    await review.evaluate(`document.querySelector('${editor}').setSelectionRange(${selection.start}, ${selection.end}, ${JSON.stringify(selection.direction)})`);
    if (selection.keyboard) {
      await review.key('Tab', { shift: true });
      await review.key('Tab', { shift: true });
      await review.assert('document.activeElement.matches(\'.pd-composer-attachment button[aria-label^="插回输入框"]\')', 'Keyboard navigation reaches the restore button');
      await review.key('Enter');
    } else {
      await review.click('.pd-composer-attachment button[aria-label^="插回输入框"]');
    }
    await review.waitFor(`document.querySelector('${editor}').value === ${JSON.stringify(expected)}`);
    await review.assert(`!document.querySelector('.pd-composer-attachment') && document.activeElement === document.querySelector('${editor}') && document.activeElement.selectionStart === ${selection.caret + attachment.length} && document.activeElement.selectionStart === document.activeElement.selectionEnd`, `Restore preserves the draft for ${selection.direction} selection ${selection.start}:${selection.end}`);
  }
  await review.screenshot('composer-selection-preserved');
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

  // Keep one PDF pending and one failed while moving between conversations.
  await review.evaluate(`(() => {
    const state = window.__composerRecovery;
    state.pdf = new Map();
    state.cancelled = [];
    window.piDesktop.processPdfInput = ({ requestId, name }) => new Promise((resolve, reject) => {
      if (name === 'failed.pdf' && !state.retry) { reject(new Error('PDF read failed')); return; }
      state.pdf.set(name, { requestId, reject, finish: () => resolve({ attachment: {
        kind: 'text', name, mimeType: 'text/x-pi-pdf-extract', text: 'Extracted'
      } }) });
    });
    window.piDesktop.cancelPdfInput = async id => {
      state.cancelled.push(id);
      for (const job of state.pdf.values()) if (job.requestId === id) job.reject(new Error('Cancelled'));
    };
    state.upload(['slow.pdf', 'failed.pdf']);
  })()`);
  await review.waitFor('window.__composerRecovery.pdf.has("slow.pdf") && !!document.querySelector(".pd-composer-attachment-job.is-failed")');
  await review.evaluate('window.__composerRecovery.ready("composer-recovery-separate")');
  await review.settle();
  await review.fill(editor, 'Independent draft');
  await review.assert('!document.querySelector(".pd-composer-attachment-job") && !document.querySelector(".pd-composer-attachment-hint button") && !document.querySelector(".pd-send-button").disabled', 'Other conversations can send while a PDF is pending or failed elsewhere');
  await review.evaluate('window.__composerRecovery.upload(["cancel.pdf", "queued.pdf", "waiting.pdf", "fourth.pdf"])');
  await review.waitFor('window.__composerRecovery.pdf.has("cancel.pdf") && !!document.querySelector(".pd-composer-attachment-hint button")');
  await review.click('.pd-composer-attachment-hint button');
  await review.waitFor('!document.querySelector(".pd-composer-attachment-job") || window.__composerRecovery.pdf.has("queued.pdf")');
  await review.assert('!document.querySelector(".pd-composer-attachment-job") && window.__composerRecovery.pdf.size === 2', 'Cancelling a batch stops waiting PDFs before they reach the host');
  await review.assert('window.__composerRecovery.cancelled.length === 1 && window.__composerRecovery.cancelled[0] === window.__composerRecovery.pdf.get("cancel.pdf").requestId', 'Cancel only affects PDF reads owned by the visible draft');
  await review.evaluate('window.__composerRecovery.pdf.get("slow.pdf").finish()');
  await review.waitFor('window.__composerRecovery.saves.some(write => write.sessionPath === "composer-recovery-other" && write.attachmentIds.length === 1)');
  await review.assert('!document.querySelector(".pd-composer-attachment")', 'A background read is saved without changing the visible draft');
  await review.click(editor);
  await review.key('Enter');
  await review.waitFor('window.__composerRecovery.sends.at(-1)?.text === "Independent draft"');
  await review.assert('window.__composerRecovery.sends.at(-1).attachments.length === 0', 'Keyboard submission excludes files from the hidden draft');
  await review.evaluate('window.__composerRecovery.ready("composer-recovery-other")');
  await review.waitFor('document.querySelector(".pd-composer-attachments")?.textContent.includes("slow.pdf") && !!document.querySelector(".pd-composer-attachment-job.is-failed")');
  await review.screenshot('composer-attachment-retry');
  await review.evaluate('window.__composerRecovery.retry = true');
  await review.click('.pd-composer-attachment-job.is-failed button');
  await review.waitFor('window.__composerRecovery.pdf.has("failed.pdf")');
  await review.evaluate('window.__composerRecovery.pdf.get("failed.pdf").finish()');
  await review.waitFor('document.querySelectorAll(".pd-composer-attachment").length === 2 && !document.querySelector(".pd-composer-attachment-job")');

  // A paste can finish before a slow conversation's stored files arrive.
  await review.evaluate(`(() => {
    const state = window.__composerRecovery, bridge = window.piDesktop;
    const read = bridge.getInputDraft;
    bridge.getInputDraft = async scope => {
      if (scope.sessionPath !== 'composer-delayed') return read(scope);
      bridge.getInputDraft = read;
      const refs = await Promise.all(Array.from({ length: 12 }, (_, i) =>
        bridge.putInputAttachment(scope, { kind: 'text', name: 'stored-' + i + '.txt', text: 'saved', mimeType: 'text/plain' })));
      const snapshot = await read(scope);
      snapshot.text = '保存的草稿';
      snapshot.attachments = refs;
      state.drafts.set(JSON.stringify([scope.cwd, scope.sessionPath]), snapshot);
      return new Promise(resolve => { state.finishRead = () => resolve(structuredClone(snapshot)); });
    };
    state.ready('composer-delayed');
  })()`);
  await review.waitFor('!!window.__composerRecovery.finishRead');
  await review.evaluate('window.__composerRecovery.upload(["local.txt"])');
  await review.waitFor('document.querySelector(".pd-composer-attachments")?.textContent.includes("local.txt")');
  await review.evaluate('window.__composerRecovery.finishRead()');
  await review.waitFor('document.querySelectorAll(".pd-composer-attachment").length === 13');
  await review.assert('document.querySelector(".pd-send-button").disabled && document.querySelector(".pd-composer-error")?.textContent.includes("12")', 'All files remain visible and the limit is explained before sending');
  await review.screenshot('composer-delayed-attachments');
  await review.click('.pd-composer-attachment button[aria-label="移除附件 stored-0.txt"]');
  await review.waitFor('!document.querySelector(".pd-send-button").disabled && window.__composerRecovery.saves.some(write => write.sessionPath === "composer-delayed" && write.attachmentIds.length === 12)');
  await review.assert('!document.querySelector(".pd-composer-error") && document.querySelector(".pd-composer-attachments").textContent.includes("local.txt")', 'Removing a stored file retains the local addition and clears the warning');
}
