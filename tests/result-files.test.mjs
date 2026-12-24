import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { createPresentTool, presentedFilesFromResult } from '../packages/agent/src/presentFiles.ts';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { ResultFileService, RESULT_FILE_LIMITS } from '../packages/desktop/src/main/resultFileService.ts';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-result-files-'));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  let current = cwd;
  t.after(() => {
    const target = realpathSync(root);
    const rel = relative(realpathSync.native(tmpdir()), target);
    assert.ok(rel.startsWith('pi-desktop-result-files-') && !rel.includes(sep) && !isAbsolute(rel));
    rmSync(target, { recursive: true, force: true });
  });
  return { root, cwd, service: new ResultFileService(() => current), switchTo: next => { current = next; } };
}

test('result files resolve relative, absolute external and home paths without invoking a shell', async t => {
  const { root, cwd, service } = fixture(t);
  const inside = join(cwd, '中文 file.txt');
  const outside = join(root, 'output.txt');
  writeFileSync(inside, 'hello');
  writeFileSync(outside, 'outside');
  const opened = [], revealed = [];
  await service.openResultFile({ cwd, path: '中文 file.txt', line: 2, column: 1 }, async path => { opened.push(path); return ''; });
  await service.openResultFile({ cwd, path: outside }, async path => { opened.push(path); return ''; });
  await service.revealResultFile({ cwd, path: '../output.txt' }, path => revealed.push(path));
  assert.deepEqual(opened, [realpathSync.native(inside), realpathSync.native(outside)]);
  assert.deepEqual(revealed, [realpathSync.native(outside)]);
  const homeRelative = `~/${relative(homedir(), inside).replaceAll('\\', '/')}`;
  assert.equal((await service.previewResultFile({ cwd, path: homeRelative })).text, 'hello');
  assert.equal((await service.previewResultFile({ cwd, path: '.' })).kind, 'directory');
  await assert.rejects(service.openResultFile({ cwd, path: inside }, async () => 'No default application'), /No default application/);
  await assert.rejects(service.revealResultFile({ cwd, path: inside }, () => { throw new Error('Unavailable'); }), /Unavailable/);
});

test('explicit deliveries are workspace files, revalidated at preview, open and reveal', async t => {
  const { cwd, root, service } = fixture(t);
  const tool = createPresentTool();
  const present = files => tool.execute('test', { files }, undefined, undefined, { cwd });
  const output = join(cwd, '报告 final.md');
  writeFileSync(output, 'ready');
  writeFileSync(join(root, 'other.md'), 'outside');
  const result = await present([{ path: output }, { path: './报告 final.md', description: '  Final  ' }]);
  const files = [{ path: '报告 final.md', description: 'Final' }];
  assert.deepEqual(result.details.presentedFiles, files);
  assert.match(result.details.presentedWorkspace, /^[a-f0-9]{64}$/);
  assert.deepEqual(presentedFilesFromResult('present', false, result, cwd), { presentedFiles: files });
  assert.deepEqual(presentedFilesFromResult('present', true, result, cwd), {});
  assert.deepEqual(presentedFilesFromResult('other', false, result, cwd), {});
  assert.deepEqual(presentedFilesFromResult('present', false, { details: { presentedFiles: [{ path: '../other.md' }] } }, cwd), {});
  const legacy = { details: { presentedFiles: files } };
  assert.deepEqual(presentedFilesFromResult('present', false, legacy, cwd), legacy.details);
  const moved = { presentedFiles: [{ ...files[0], moved: true }] };
  assert.deepEqual(presentedFilesFromResult('present', false, result, root), moved);
  assert.deepEqual(presentedFilesFromResult('present', false, legacy, root, result.details.presentedWorkspace), moved);
  for (const path of ['.', '../other.md', 'not-created.txt', 'https://example.com/invalid', '']) {
    await assert.rejects(present([{ path: output }, { path }]));
  }
  await assert.rejects(present([]));
  await assert.rejects(present(Array.from({ length: 13 }, () => ({ path: output }))));
  const target = { cwd, presented: true, path: '报告 final.md', candidates: [join(root, 'other.md')] };
  assert.equal((await service.previewResultFile(target)).text, 'ready');
  renameSync(output, join(cwd, 'old.md'));
  await assert.rejects(service.previewResultFile(target), /ENOENT/);
  mkdirSync(output);
  await assert.rejects(service.previewResultFile(target), /普通文件/);
  const outside = join(root, 'other');
  mkdirSync(outside);
  writeFileSync(join(outside, 'report.md'), 'outside');
  const alias = join(cwd, 'alias');
  symlinkSync(outside, alias, 'junction');
  try {
    const escaped = { cwd, presented: true, path: 'alias/report.md' };
    await assert.rejects(present([{ path: escaped.path }]), /目录内/);
    await assert.rejects(service.previewResultFile(escaped), /目录内/);
    await assert.rejects(service.openResultFile(escaped, () => assert.fail()), /目录内/);
    await assert.rejects(service.revealResultFile(escaped, () => assert.fail()), /目录内/);
  } finally { unlinkSync(alias); }
});

test('opening never launches executables or scripts, while preview and reveal still work', async t => {
  const { cwd, service } = fixture(t);
  const opened = [], revealed = [];
  for (const name of ['setup.js', 'fix.BAT', 'run.cmd', 'tool.ps1', 'app.exe', 'page.hta', 'shortcut.lnk', 'build.sh']) {
    writeFileSync(join(cwd, name), 'echo hi');
    await assert.rejects(service.openResultFile({ cwd, path: name }, async path => { opened.push(path); return ''; }), /可执行文件或脚本/, name);
    await service.revealResultFile({ cwd, path: name }, path => revealed.push(path));
  }
  assert.deepEqual(opened, []);
  assert.equal(revealed.length, 8);
  assert.equal((await service.previewResultFile({ cwd, path: 'setup.js' })).text, 'echo hi');
});

test('relative misses fall back to conversation-mentioned absolute paths', async t => {
  const { root, cwd, service } = fixture(t);
  const elsewhere = join(root, 'elsewhere');
  const nested = join(elsewhere, 'nested');
  mkdirSync(nested, { recursive: true });
  const found = join(elsewhere, 'sheepington_basic.zip');
  const report = join(nested, 'report.txt');
  writeFileSync(found, 'zip');
  writeFileSync(report, 'doc');
  const opened = [], revealed = [];
  // The link text names only the file; the conversation mentioned where it lives.
  await service.openResultFile({ cwd, path: 'sheepington_basic.zip', candidates: [found] }, async path => { opened.push(path); return ''; });
  await service.revealResultFile({ cwd, path: 'report.txt', candidates: [join(nested, 'report.txt'), join(root, 'no-such-dir')] }, path => revealed.push(path));
  assert.deepEqual(opened, [realpathSync.native(found)]);
  assert.deepEqual(revealed, [realpathSync.native(report)]);
  assert.equal((await service.previewResultFile({ cwd, path: 'report.txt', candidates: [join(root, 'mentioned-but-gone', 'report.txt'), join(nested, 'report.txt')] })).text, 'doc');
  // Every mention missing keeps the original error, and a fallback that points
  // at a script is still refused.
  await assert.rejects(service.previewResultFile({ cwd, path: 'missing.txt', candidates: [join(root, 'nope.txt')] }), /ENOENT/);
  const script = join(elsewhere, 'setup.js');
  writeFileSync(script, 'echo hi');
  await assert.rejects(service.openResultFile({ cwd, path: 'setup.js', candidates: [script] }, async () => ''), /可执行文件或脚本/);
});

test('bound result files report a missing original instead of opening a workspace namesake', async t => {
  const { root, cwd, service } = fixture(t);
  const original = join(root, 'report.md');
  writeFileSync(original, '# Original report');
  const target = { cwd, path: 'report.md', candidates: [original] };
  const preview = await service.previewResultFile(target);
  assert.equal(preview.text, '# Original report');
  const bound = { ...target, path: preview.path, candidates: undefined };

  renameSync(original, join(root, 'moved-report.md'));
  writeFileSync(join(cwd, 'report.md'), '# Unrelated report');
  assert.equal((await service.previewResultFile(target)).text, '# Unrelated report', 'the old relative target now resolves to a different file');

  const dispatched = [];
  await assert.rejects(service.previewResultFile(bound), { code: 'ENOENT' });
  await assert.rejects(service.openResultFile(bound, async path => { dispatched.push(path); return ''; }), { code: 'ENOENT' });
  await assert.rejects(service.revealResultFile(bound, path => dispatched.push(path)), { code: 'ENOENT' });
  assert.deepEqual(dispatched, [], 'a missing bound file must never reach an OS open or reveal action');
});

test('Python result files remain previewable but never reach the OS file association', async t => {
  const { root, cwd, service } = fixture(t);
  const opened = [], revealed = [];
  for (const extension of ['py', 'PYW', 'pyc', 'pyo', 'pyz', 'pyzw']) {
    const path = join(root, `script.${extension}`);
    writeFileSync(path, 'print("hello")');
    for (const target of [{ cwd, path }, { cwd, path: 'report.txt', candidates: [path] }]) {
      await assert.rejects(service.openResultFile(target, async path => {
        opened.push(path);
        return '';
      }), /可执行文件或脚本/);
    }
    await service.revealResultFile({ cwd, path }, path => revealed.push(path));
  }
  assert.deepEqual(opened, []);
  assert.equal(revealed.length, 6);
  assert.equal((await service.previewResultFile({ cwd, path: join(root, 'script.py') })).text, 'print("hello")');
});

test('previews identify blocked system handlers without hiding readable script content', async t => {
  const { root, cwd, service } = fixture(t);
  writeFileSync(join(cwd, 'script.py'), 'print("hello")');
  writeFileSync(join(cwd, 'script.pyc'), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(cwd, 'installer.exe'), 'MZ');
  writeFileSync(join(cwd, 'archive.zip'), Buffer.from([0, 1, 2, 3]));
  mkdirSync(join(cwd, 'Tool.app'));
  for (const [path, kind, blocked] of [
    ['script.py', 'text', true], ['script.pyc', 'unsupported', true],
    ['installer.exe', 'unsupported', true], ['archive.zip', 'unsupported', undefined],
    ['Tool.app', 'directory', true],
  ]) {
    const preview = await service.previewResultFile({ cwd, path });
    assert.equal(preview.kind, kind, path);
    assert.equal(preview.systemOpenBlocked, blocked, path);
  }
  assert.equal((await service.previewResultFile({ cwd, path: 'script.py' })).text, 'print("hello")');

  // Both the named link and a resolved fallback participate in the open guard.
  const binary = join(root, 'elsewhere.pyc');
  const text = join(root, 'elsewhere.txt');
  writeFileSync(binary, Buffer.from([0, 1, 2, 3]));
  writeFileSync(text, 'readable');
  const fallback = await service.previewResultFile({ cwd, path: 'report.txt', candidates: [binary] });
  assert.equal(fallback.path, realpathSync.native(binary));
  assert.equal(fallback.kind, 'unsupported');
  assert.equal(fallback.systemOpenBlocked, true);
  const namedScript = await service.previewResultFile({ cwd, path: 'missing.py', candidates: [text] });
  assert.equal(namedScript.kind, 'text');
  assert.equal(namedScript.systemOpenBlocked, true);
  assert.equal(namedScript.text, 'readable');
});

test('result file requests reject URLs, devices, invalid locations and missing files', async t => {
  const { cwd, service } = fixture(t);
  const requests = [null, [], {}, { cwd: '.', path: 'file.txt' }, { cwd, path: '' }, { cwd, path: 'a\0b' },
    ...['https://example.test/file', 'file:///C:/output.txt', 'javascript:alert(1)', 'C:relative.txt', '\\\\?\\C:\\file.txt', '\\\\.\\NUL', '\\\\server\\share\\file.txt'].map(path => ({ cwd, path })),
    { cwd, path: 'file.txt', line: 0 }, { cwd, path: 'file.txt', column: 1.2 }];
  if (process.platform === 'win32') requests.push(...['NUL', 'CON.txt', 'file.txt:stream', 'dir/LPT1'].map(path => ({ cwd, path })));
  for (const request of requests) await assert.rejects(service.previewResultFile(request), /无效/);
  await assert.rejects(service.previewResultFile({ cwd, path: 'missing.txt' }), /ENOENT/);
});

test('previews preserve UTF-8 and UTF-16 and keep HTML and SVG inert text', async t => {
  const { cwd, service } = fixture(t);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('你好，世界\n🌍', 'utf16le')]);
  const be = Buffer.from(utf16); be.swap16();
  const files = [
    ['utf8.txt', '你好，世界\n🌍', '你好，世界\n🌍'],
    ['utf16.txt', utf16, '你好，世界\n🌍'], ['utf16be.txt', be, '你好，世界\n🌍'],
    ['drawing.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ['empty.txt', '', ''],
  ];
  for (const [path, data, expected] of files) {
    writeFileSync(join(cwd, path), data);
    const preview = await service.previewResultFile({ cwd, path });
    assert.equal(preview.kind, 'text', path);
    assert.equal(preview.text, expected, path);
    assert.equal(preview.truncated, false, path);
    assert.equal(preview.dataUrl, undefined, path);
  }
});

test('html previews are served as sandboxed documents within the text budget', async t => {
  const { cwd, service } = fixture(t);
  const page = '<!doctype html><html><body><h1>报表</h1><script>document.title = "x"</script></body></html>';
  for (const path of ['report.html', 'legacy.htm']) {
    writeFileSync(join(cwd, path), page);
    const preview = await service.previewResultFile({ cwd, path });
    assert.equal(preview.kind, 'html', path);
    assert.equal(preview.text, page, path);
    assert.equal(preview.truncated, false, path);
    assert.equal(preview.dataUrl, undefined, path);
    assert.equal(preview.bytesBase64, undefined, path);
  }
  writeFileSync(join(cwd, 'large.html'), '<p>' + '好'.repeat(Math.ceil(RESULT_FILE_LIMITS.html / 3) + 100) + '</p>');
  const large = await service.previewResultFile({ cwd, path: 'large.html' });
  assert.equal(large.kind, 'html');
  assert.equal(large.truncated, true);
  assert.ok(Buffer.byteLength(large.text) <= RESULT_FILE_LIMITS.html);
  assert.ok(large.text.endsWith('好'));
});

test('image and PDF previews have verified data URLs while documents and unknown binary remain unsupported', async t => {
  const { cwd, service } = fixture(t);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/9ioAAAAASUVORK5CYII=', 'base64');
  const pdf = Buffer.from('%PDF-1.4\n%%EOF');
  writeFileSync(join(cwd, 'image.png'), png);
  writeFileSync(join(cwd, 'document.pdf'), pdf);
  for (const [path, kind, mime, data] of [['image.png', 'image', 'image/png', png], ['document.pdf', 'pdf', 'application/pdf', pdf]]) {
    const preview = await service.previewResultFile({ cwd, path });
    assert.equal(preview.kind, kind);
    assert.equal(preview.dataUrl, `data:${mime};base64,${data.toString('base64')}`);
  }
  for (const [path, bytes] of [['document.docx', 'PK fake archive'], ['unknown.bin', Buffer.from([0, 1, 2, 3])], ['invalid-utf8.txt', Buffer.from([0xc3, 0x28])]]) {
    writeFileSync(join(cwd, path), bytes);
    const preview = await service.previewResultFile({ cwd, path });
    assert.equal(preview.kind, 'unsupported');
    assert.equal(preview.reason, 'unsupported');
    assert.equal(preview.text, undefined);
    assert.equal(preview.dataUrl, undefined);
  }
});

test('preview reads are bounded and truncated text ends on a complete Unicode character', async t => {
  const { cwd, service } = fixture(t);
  writeFileSync(join(cwd, 'large.txt'), '你'.repeat(Math.ceil(RESULT_FILE_LIMITS.text / 3) + 100));
  const text = await service.previewResultFile({ cwd, path: 'large.txt' });
  assert.equal(text.kind, 'text');
  assert.equal(text.truncated, true);
  assert.ok(Buffer.byteLength(text.text) <= RESULT_FILE_LIMITS.text);
  assert.ok(text.text.endsWith('你'));
  assert.equal(text.text.includes('\ufffd'), false);
  for (const [path, prefix, limit] of [['large.png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), RESULT_FILE_LIMITS.image], ['large.pdf', '%PDF-1.4', RESULT_FILE_LIMITS.pdf]]) {
    writeFileSync(join(cwd, path), prefix);
    truncateSync(join(cwd, path), limit + 1);
    const preview = await service.previewResultFile({ cwd, path });
    assert.equal(preview.kind, 'unsupported');
    assert.equal(preview.reason, 'too-large');
    assert.equal(preview.dataUrl, undefined);
  }
});

test('Office files use bounded binary previews only for DOCX and XLSX ZIP signatures', async t => {
  const { cwd, service } = fixture(t);
  const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
  for (const format of ['docx', 'xlsx']) {
    writeFileSync(join(cwd, `document.${format}`), bytes);
    const preview = await service.previewResultFile({ cwd, path: `document.${format}` });
    assert.equal(preview.kind, 'office');
    assert.equal(preview.officeFormat, format);
    assert.equal(preview.bytesBase64, bytes.toString('base64'));
    assert.equal(preview.dataUrl, undefined);
    truncateSync(join(cwd, `document.${format}`), RESULT_FILE_LIMITS.office + 1);
    const large = await service.previewResultFile({ cwd, path: `document.${format}` });
    assert.equal(large.reason, 'too-large');
    assert.equal(large.bytesBase64, undefined);
  }
  writeFileSync(join(cwd, 'legacy.doc'), bytes);
  assert.equal((await service.previewResultFile({ cwd, path: 'legacy.doc' })).kind, 'unsupported');
});

test('stale conversations are rejected before reads and again after async path resolution', async t => {
  const { root, cwd, service, switchTo } = fixture(t);
  writeFileSync(join(cwd, 'file.txt'), 'hello');
  const target = { cwd, path: 'file.txt' };
  const nativeCalls = [];
  const open = service.openResultFile(target, async path => { nativeCalls.push(path); return ''; });
  switchTo(root);
  await assert.rejects(open, /对话已切换/);
  await assert.rejects(service.previewResultFile(target), /对话已切换/);
  switchTo(cwd);
  const reveal = service.revealResultFile(target, path => nativeCalls.push(path));
  switchTo(root);
  await assert.rejects(reveal, /对话已切换/);
  assert.deepEqual(nativeCalls, []);
});
