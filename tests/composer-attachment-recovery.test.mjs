import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AttachmentRemovalHistory, canRestoreAttachmentText, insertAttachmentText, MAX_RESTORED_TEXT_LENGTH } from '../packages/ui/src/composerAttachmentRecovery.ts';

const text = (name, value = name) => ({ kind: 'text', name, mimeType: 'text/plain', text: value });

test('attachment text inserts at the caret without discarding surrounding draft text', () => {
  assert.deepEqual(insertAttachmentText('Before selected after', text('paste.txt', '附件\n正文'), 15), {
    text: 'Before selected附件\n正文 after', caret: 20,
  });
  assert.deepEqual(insertAttachmentText('Before selected after', text('paste.txt', '附件\n正文'), 7), {
    text: 'Before 附件\n正文selected after', caret: 12,
  });
});

test('attachment text inserts at draft boundaries and clamps stale caret offsets', () => {
  const attachment = text('paste.txt', '!');
  assert.deepEqual(insertAttachmentText('message', attachment, 0), { text: '!message', caret: 1 });
  assert.deepEqual(insertAttachmentText('message', attachment, 7), { text: 'message!', caret: 8 });
  assert.deepEqual(insertAttachmentText('message', attachment, -1), { text: '!message', caret: 1 });
  assert.deepEqual(insertAttachmentText('message', attachment, 99), { text: 'message!', caret: 8 });
});

test('text restoration preserves literal code and guards source-backed, PDF and oversized attachments', () => {
  const code = text('example.ts', 'const value = `literal`;\n');
  assert.equal(insertAttachmentText('', code, 0).text, code.text);
  assert.equal(canRestoreAttachmentText({ ...code, source: { kind: 'file' } }), false);
  assert.equal(canRestoreAttachmentText({ ...code, mimeType: 'text/x-pi-pdf-extract' }), false);
  assert.equal(insertAttachmentText('', text('large', 'x'.repeat(MAX_RESTORED_TEXT_LENGTH + 1)), 0), null);
  assert.equal(canRestoreAttachmentText({ kind: 'image', name: 'image.png', mimeType: 'image/png', data: 'abc' }), false);
});

test('undo and redo preserve attachment identity and order through consecutive removals', () => {
  const first = text('first'), second = text('second'), third = text('third');
  const history = new AttachmentRemovalHistory();
  let current = history.remove([first, second, third], second);
  current = history.remove(current, first);
  assert.deepEqual(current, [third]);
  current = history.undo(current, 12);
  current = history.undo(current, 12);
  assert.deepEqual(current, [first, second, third]);
  assert.equal(current[1], second);
  current = history.redo(current);
  current = history.redo(current);
  assert.deepEqual(current, [third]);
});

test('undo respects the attachment limit without consuming the available recovery', () => {
  const removed = text('removed'), other = text('other');
  const history = new AttachmentRemovalHistory();
  history.remove([removed], removed);
  const full = [other];
  assert.equal(history.undo(full, 1), full);
  assert.equal(history.undoAttachment, removed);
  assert.deepEqual(history.undo([], 1), [removed]);
});

test('undo does not duplicate an attachment that has already returned', () => {
  const attachment = text('same');
  const history = new AttachmentRemovalHistory();
  history.remove([attachment], attachment);
  const current = [attachment];
  assert.equal(history.undo(current, 1), current);
  assert.deepEqual(history.redo(current), []);
});

test('undo preserves a freshly read context snapshot and redo cannot remove it', () => {
  const original = { ...text('source.ts', 'old content'), source: { kind: 'file', workspace: 'C:/Project', path: 'src/source.ts' } };
  const refreshed = { ...text('source.ts', 'new content'), source: { kind: 'file', workspace: 'c:/project', path: 'SRC/source.ts' } };
  const history = new AttachmentRemovalHistory();
  history.remove([original], original);
  const current = [refreshed];
  assert.equal(history.undo(current, 1), current);
  assert.equal(history.redoAttachment, undefined);
  assert.equal(history.undoAttachment, undefined);
  assert.equal(history.redo(current), current);
  assert.equal(current[0], refreshed);
});

test('ordinary uploads with matching names remain independent attachments', () => {
  const original = text('upload.txt', 'old content'), refreshed = text('upload.txt', 'new content');
  const history = new AttachmentRemovalHistory();
  history.remove([original], original);
  assert.deepEqual(history.undo([refreshed], 12), [original, refreshed]);
});

test('a fresh removal invalidates redo but keeps unrelated attachments added later', () => {
  const first = text('first'), second = text('second'), added = text('added');
  const history = new AttachmentRemovalHistory();
  let current = history.remove([first, second], first);
  current = history.undo(current, 12);
  current = history.remove([...current, added], second);
  assert.equal(history.redoAttachment, undefined);
  assert.deepEqual(history.undo(current, 12), [first, second, added]);
});

test('converting an attachment to text discards its old removal history', () => {
  const attachment = text('converted');
  const history = new AttachmentRemovalHistory();
  history.remove([attachment], attachment);
  history.undo([], 12);
  history.forget(attachment);
  assert.equal(history.undoAttachment, undefined);
  assert.equal(history.redoAttachment, undefined);
  assert.deepEqual(history.redo([]), []);
});

test('history bounds entry count and retained payload size, and clears on draft completion', () => {
  const first = text('first', '111'), second = text('second', '222'), third = text('third', '333');
  const history = new AttachmentRemovalHistory({ maxEntries: 2, maxCharacters: 5 });
  let current = history.remove([first, second, third], first);
  current = history.remove(current, second);
  current = history.remove(current, third);
  current = history.undo(current, 12);
  assert.deepEqual(current, [third]);
  assert.equal(history.undoAttachment, undefined);
  history.clear();
  assert.equal(history.redoAttachment, undefined);
});
