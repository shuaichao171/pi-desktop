import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolvePreviewReference, previewWorkspacePath } from '../packages/ui/src/filePreviewBase.ts';

test('document references resolve beside the opened file across Windows and POSIX paths', () => {
  assert.equal(resolvePreviewReference('./details.md', '/workspace/docs/guide.md'), '/workspace/docs/details.md');
  assert.equal(resolvePreviewReference('../img/chart.png', 'C:\\project\\docs\\guide.md'), 'C:/project/img/chart.png');
  assert.equal(resolvePreviewReference('../../../../file.md', '/project/docs/guide.md'), '/file.md');
  for (const path of ['https://example.com/a', 'data:image/png;base64,x', '/absolute/file.md', 'D:\\other\\file.md', '~/notes.md']) {
    assert.equal(resolvePreviewReference(path, '/project/docs/guide.md'), path);
  }
  assert.equal(resolvePreviewReference('details.md'), 'details.md');
});

test('editor paths are relative only for the current workspace', () => {
  assert.equal(previewWorkspacePath('C:\\Project', 'c:/project/docs/guide.md'), 'docs/guide.md');
  assert.equal(previewWorkspacePath('/project', 'docs/guide.md'), 'docs/guide.md');
  assert.equal(previewWorkspacePath('/project', '/other/guide.md'), null);
  assert.equal(previewWorkspacePath('/project', '../guide.md'), null);
  assert.equal(previewWorkspacePath('/project', '/project-other/guide.md'), null);
});
