import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { test } from 'node:test';

function removeSafeTemp(tempRoot) {
  const base = realpathSync.native(tmpdir());
  const target = realpathSync.native(tempRoot);
  const rel = relative(base, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
    || !rel.startsWith('pi-desktop-')) throw new Error('Unsafe temporary path');
  // Windows releases a just-exited child's directory handles asynchronously; retry the
  // EPERM/EBUSY window instead of failing the test on cleanup.
  rmSync(target, { recursive: true, force: true, maxRetries: 40, retryDelay: 150 });
}

test('branch validation in one project cannot switch another repository with matching branch names', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-checkout-race-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const projects = ['first', 'second'].map(name => join(root, name));
  let cwd = projects[0];
  const service = new WorkbenchService(() => cwd, () => {});
  const git = (repo, ...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' }).trim();
  try {
    for (const project of projects) {
      mkdirSync(project);
      git(project, 'init', '-q', '-b', 'main');
      git(project, 'commit', '--allow-empty', '-qm', 'initial');
      git(project, 'branch', 'topic');
      git(project, 'tag', 'main');
    }
    const list = service.gitBranches.bind(service);
    service.gitBranches = async (...args) => {
      const result = await list(...args);
      await service.reset();
      cwd = projects[1];
      return result;
    };
    await assert.rejects(service.gitCheckout('topic'), /工作区已切换/);
    for (const project of projects) assert.equal(git(project, 'branch', '--show-current'), 'main');
    assert.deepEqual((await list()).branches, ['main', 'topic'], 'a tag with the same name does not create a phantom heads/main branch');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('a confirmed discard refuses subsequent edits and a replacement directory with untracked files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-discard-preview-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  const file = join(root, 'notes.md');
  try {
    execFileSync('git', ['-C', root, 'init', '-q']);
    execFileSync('git', ['-C', root, 'config', 'core.autocrlf', 'false']);
    writeFileSync(file, 'original\n');
    await service.gitSetStaged(['notes.md'], true);
    writeFileSync(file, 'previewed\n');
    const shown = await service.gitDiff('notes.md', 'unstaged');
    writeFileSync(file, 'new edit\n');
    await assert.rejects(service.gitDiscard(['notes.md'], shown), /差异已变化/);
    assert.equal(readFileSync(file, 'utf8'), 'new edit\n');
    await service.gitDiscard(['notes.md'], await service.gitDiff('notes.md', 'unstaged'));
    assert.equal(readFileSync(file, 'utf8'), 'original\n');
    unlinkSync(file);
    const removed = await service.gitDiff('notes.md', 'unstaged');
    mkdirSync(file);
    writeFileSync(join(file, 'keep.md'), 'do not clean');
    await assert.rejects(service.gitDiscard(['notes.md'], removed), /差异已变化/);
    assert.equal(readFileSync(join(file, 'keep.md'), 'utf8'), 'do not clean');
    writeFileSync(join(root, '.gitignore'), 'notes.md/\n');
    await assert.rejects(service.gitDiscard(['notes.md'], removed), /差异已变化/);
    assert.equal(readFileSync(join(file, 'keep.md'), 'utf8'), 'do not clean');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('restoring a deleted file can recreate its missing parent but must not replace a new file there', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-discard-parent-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  const folder = join(root, 'notes');
  const path = 'notes/item.md';
  try {
    execFileSync('git', ['-C', root, 'init', '-q']);
    execFileSync('git', ['-C', root, 'config', 'core.autocrlf', 'false']);
    mkdirSync(folder);
    writeFileSync(join(root, path), 'original\n');
    await service.gitSetStaged([path], true);
    renameSync(folder, join(root, 'moved'));
    const shown = await service.gitDiff(path, 'unstaged');
    writeFileSync(folder, 'replacement\n');
    await assert.rejects(service.gitDiscard([path], shown), /差异已变化/);
    assert.equal(readFileSync(folder, 'utf8'), 'replacement\n');
    unlinkSync(folder);
    await service.gitDiscard([path], shown);
    assert.equal(readFileSync(join(root, path), 'utf8'), 'original\n');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('unstaging before the first commit preserves working files and unrelated index entries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-unborn-unstage-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  try {
    git('init', '-q');
    writeFileSync(join(root, 'selected.txt'), 'initial version\n');
    writeFileSync(join(root, 'keep.txt'), 'keep staged\n');
    await service.gitSetStaged(['selected.txt', 'keep.txt'], true);
    writeFileSync(join(root, 'selected.txt'), 'later working version\n');
    await service.gitSetStaged(['selected.txt'], false);
    assert.equal(git('ls-files'), 'keep.txt\n');
    assert.equal(git('show', ':keep.txt'), 'keep staged\n');
    assert.equal(readFileSync(join(root, 'selected.txt'), 'utf8'), 'later working version\n');
    await service.gitSetStaged(['selected.txt'], true);
    assert.equal(git('show', ':selected.txt'), 'later working version\n');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('staging a deleted file cannot silently add its replacement directory or drop staged children on reset', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-git-directory-change-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' });
  const file = join(root, 'notes');
  try {
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    writeFileSync(file, 'old file\n');
    git('add', 'notes');
    git('commit', '-qm', 'base');
    unlinkSync(file);
    mkdirSync(file);
    writeFileSync(join(file, 'draft.txt'), 'only stage this separately\n');
    assert.deepEqual((await service.gitStatus()).entries, [
      { path: 'notes', status: ' D' }, { path: 'notes/draft.txt', status: '??' },
    ]);
    await assert.rejects(service.gitSetStaged(['notes/draft.txt'], true), /其他文件/);
    assert.equal(git('show', ':notes'), 'old file\n');
    await service.gitSetStaged(['notes'], true);
    assert.equal(git('diff', '--cached', '--name-status'), 'D\tnotes\n');
    await service.gitSetStaged(['notes/draft.txt'], true);
    writeFileSync(join(file, 'draft.txt'), 'later working version\n');
    await assert.rejects(service.gitSetStaged(['notes'], false), /其他文件/);
    assert.equal(git('show', ':notes/draft.txt'), 'only stage this separately\n');
    assert.equal(readFileSync(join(file, 'draft.txt'), 'utf8'), 'later working version\n');
    await service.gitSetStaged(['notes/draft.txt'], false);
    assert.equal(git('diff', '--cached', '--name-status'), 'D\tnotes\n');
    await service.gitSetStaged(['notes'], false);
    assert.equal(git('show', ':notes'), 'old file\n');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('a file replacing a directory cannot overwrite an unselected index entry in either direction', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-git-directory-replaced-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' });
  const folder = join(root, 'notes');
  try {
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    mkdirSync(folder);
    writeFileSync(join(folder, 'draft.txt'), 'old file\n');
    git('add', 'notes/draft.txt');
    git('commit', '-qm', 'base');
    renameSync(folder, join(root, 'moved'));
    writeFileSync(folder, 'index only\n');
    await assert.rejects(service.gitSetStaged(['notes'], true), /其他文件/);
    assert.equal(git('show', ':notes/draft.txt'), 'old file\n');
    await service.gitSetStaged(['notes/draft.txt'], true);
    await service.gitSetStaged(['notes'], true);
    writeFileSync(folder, 'working copy\n');
    await assert.rejects(service.gitSetStaged(['notes/draft.txt'], false), /其他文件/);
    assert.equal(git('show', ':notes'), 'index only\n');
    await service.gitSetStaged(['notes'], false);
    assert.equal(git('diff', '--cached', '--name-status'), 'D\tnotes/draft.txt\n');
    await service.gitSetStaged(['notes/draft.txt'], false);
    assert.equal(git('show', ':notes/draft.txt'), 'old file\n');
    assert.equal(readFileSync(folder, 'utf8'), 'working copy\n');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('a staged rename previews and unstages both paths in a nested workspace, keeping later edits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-staged-rename-'));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' });
  try {
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    git('config', 'status.renames', 'true');
    writeFileSync(join(workspace, 'before.md'), 'original\n');
    writeFileSync(join(root, 'before.md'), 'outside original\n');
    git('add', '--', '.');
    git('commit', '-qm', 'base');
    git('mv', 'project/before.md', 'project/after.md');
    writeFileSync(join(workspace, 'after.md'), 'later working edit\n');
    writeFileSync(join(root, 'before.md'), 'outside staged\n');
    git('add', '--', 'before.md');
    assert.deepEqual((await service.gitStatus()).entries, [{ path: 'after.md', status: 'RM' }]);
    const preview = await service.gitDiff('after.md', 'staged');
    const working = await service.gitDiff('after.md', 'unstaged');
    assert.match(working, /\+later working edit/);
    assert.doesNotMatch(working, /before\.md/);
    const read = service.gitReadOutput.bind(service);
    service.gitReadOutput = async (...args) => {
      const result = await read(...args);
      await service.reset();
      return result;
    };
    await assert.rejects(service.gitSetStaged(['after.md'], false), /工作区已切换/);
    assert.equal(git('show', ':project/after.md'), 'original\n');
    service.gitReadOutput = read;
    await service.gitSetStaged(['after.md'], false);
    assert.equal(git('diff', '--cached', '--name-only'), 'before.md\n');
    assert.equal(git('show', ':project/before.md'), 'original\n');
    assert.equal(readFileSync(join(workspace, 'after.md'), 'utf8'), 'later working edit\n');
    assert.match(preview, /rename from project\/before\.md/);
    assert.match(preview, /rename to project\/after\.md/);
    assert.doesNotMatch(preview, /later working edit|outside staged/);
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('opening the workspace validates the directory and propagates native failures across workspaces', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-open-folder-'));
  const workspace = join(tempRoot, 'workspace');
  const other = join(tempRoot, 'other');
  mkdirSync(workspace); mkdirSync(other);
  const file = join(tempRoot, 'file.txt');
  writeFileSync(file, 'not a directory');
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  let cwd = workspace;
  const service = new WorkbenchService(() => cwd, () => {});
  const opened = [];
  const openPath = async path => { opened.push(path); return ''; };
  try {
    await service.openWorkspaceFolder(workspace, openPath);
    // The service canonicalizes with native realpath (8.3/case), so compare the same way.
    assert.deepEqual(opened, [realpathSync.native(workspace)]);
    // Another project's conversation menu passes a non-active workspace; it opens normally.
    await service.openWorkspaceFolder(other, openPath);
    assert.deepEqual(opened, [realpathSync.native(workspace), realpathSync.native(other)]);
    for (const invalid of [null, '', '.', 'https://example.invalid', 'file:\/\/\/tmp', workspace + '\0']) {
      await assert.rejects(service.openWorkspaceFolder(invalid, openPath), /工作区路径无效/);
    }
    cwd = file;
    await assert.rejects(service.openWorkspaceFolder(file, openPath), /不是文件夹/);
    cwd = join(tempRoot, 'missing');
    await assert.rejects(service.openWorkspaceFolder(cwd, openPath), /ENOENT/);
    cwd = workspace;
    await assert.rejects(service.openWorkspaceFolder(cwd, async () => 'Native file manager unavailable'), /Native file manager unavailable/);
    await assert.rejects(service.openWorkspaceFolder(cwd, async () => { throw new Error('Native dispatch rejected'); }), /Native dispatch rejected/);

    // An explicit target survives a workspace switch or service reset mid-flight.
    const changed = service.openWorkspaceFolder(cwd, openPath);
    cwd = other;
    await changed;
    cwd = workspace;
    const reset = service.openWorkspaceFolder(cwd, openPath);
    await service.reset();
    await reset;
    assert.equal(opened.length, 4, 'each valid open invokes the native opener exactly once');
  } finally {
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('file tree fills its visible limit after excluding symbolic links', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-tree-links-'));
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  mkdirSync(workspace); mkdirSync(outside);
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  try {
    try {
      for (let index = 0; index < 12; index++) symlinkSync(outside, join(workspace, `a-link-${index}`), process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
      t.skip('Creating symbolic links is unavailable on this host'); return;
    }
    for (let index = 0; index < 405; index++) writeFileSync(join(workspace, `z-file-${String(index).padStart(3, '0')}.txt`), 'content');
    const entries = await service.listEntries();
    assert.equal(entries.length, 400);
    assert.ok(entries.every((entry) => entry.kind === 'file' && entry.name.startsWith('z-file-')));
    assert.ok(entries.some((entry) => entry.name === 'z-file-399.txt'));
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('Git output previews preserve complete status records while destructive reads reject truncation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-status-limit-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  try {
    execFileSync('git', ['-C', root, 'init', '-q']);
    writeFileSync(join(root, 'a.txt'), 'first');
    writeFileSync(join(root, 'b-very-long-file-name.txt'), 'second');
    const read = service.gitReadOutput.bind(service);
    const args = ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'];
    const preview = await read(args, 20);
    assert.equal(preview.truncated, true);
    assert.ok(Buffer.byteLength(preview.stdout) <= 20);
    await assert.rejects(read(args, 20, false), /safe limit/);
    service.gitReadOutput = (args, limit, allowTruncation, timeout) => read(args, args.includes('status') ? 20 : limit, allowTruncation, timeout);
    const status = await service.gitStatus();
    assert.equal(status.truncated, true);
    assert.deepEqual(status.entries, [{ path: 'a.txt', status: '??' }]);
    assert.match(await service.gitCommitContext(), /Output truncated/);
    await assert.rejects(service.gitDiscard(['a.txt', 'b-very-long-file-name.txt']), /safe limit/);
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'first');
    assert.equal(readFileSync(join(root, 'b-very-long-file-name.txt'), 'utf8'), 'second');
    assert.deepEqual(service.parseGitStatus('R  renamed.txt\0old-na', root, root), []);
    assert.deepEqual(service.parseGitStatus('R  renamed.txt\0old-name.txt\0 M kept.txt\0', root, root), [
      { path: 'renamed.txt', status: 'R ' }, { path: 'kept.txt', status: ' M' },
    ]);
    const renames = new Map();
    service.parseGitStatus('C  sub/copy\0sub/source\0R  sub/moved\0outside\0R  sub/new\0sub/old\0', join(root, 'sub'), root, renames);
    assert.deepEqual([...renames], [['new', 'old']], 'only paired renames within the selected workspace may expand a reset');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('discard resolves porcelain paths relative to the repository in a nested workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-nested-discard-'));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  try {
    execFileSync('git', ['-C', root, 'init', '-q']);
    execFileSync('git', ['-C', root, 'config', 'core.autocrlf', 'false']);
    writeFileSync(join(workspace, 'tracked.txt'), 'original\n');
    execFileSync('git', ['-C', root, 'add', '--', '.']);
    execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base']);
    writeFileSync(join(workspace, 'tracked.txt'), 'changed\n');
    writeFileSync(join(workspace, 'untracked.txt'), 'remove me');
    writeFileSync(join(root, 'outside.txt'), 'keep me');
    await service.gitDiscard(['tracked.txt', 'untracked.txt']);
    assert.equal(readFileSync(join(workspace, 'tracked.txt'), 'utf8'), 'original\n');
    assert.equal(existsSync(join(workspace, 'untracked.txt')), false);
    assert.equal(readFileSync(join(root, 'outside.txt'), 'utf8'), 'keep me');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('Git graph labels HEAD ahead of the local branch names on its commit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-git-graph-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  try {
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'first');
    git('branch', 'side');
    git('commit', '-q', '--allow-empty', '-m', 'second');
    const commits = await service.gitGraph(10);
    assert.deepEqual(commits.map((commit) => commit.subject), ['second', 'first']);
    assert.deepEqual(commits[0].refs, ['HEAD', 'main']);
    assert.deepEqual(commits[1].refs, ['side']);
    assert.deepEqual(commits[0].parents, [commits[1].hash]);
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('renaming entries allows case-only changes but still rejects a different existing entry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-rename-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  try {
    writeFileSync(join(root, 'readme.md'), 'a');
    writeFileSync(join(root, 'other.md'), 'b');
    await service.renameEntry('readme.md', 'README.md');
    assert.ok((await service.listEntries()).some((entry) => entry.name === 'README.md'));
    await assert.rejects(service.renameEntry('README.md', 'other.md'), /同名项目已存在/);
    assert.equal(readFileSync(join(root, 'other.md'), 'utf8'), 'b');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('Git history bounds oversized commit subjects without losing the commit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-long-log-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  try {
    execFileSync('git', ['-C', root, 'init', '-q']);
    const tree = execFileSync('git', ['-C', root, 'mktree'], { input: '', encoding: 'utf8' }).trim();
    const commit = `tree ${tree}\nauthor Test <test@example.com> 1700000000 +0000\ncommitter Test <test@example.com> 1700000000 +0000\n\n${'x'.repeat(2 * 1024 * 1024 + 100)}\n`;
    const hash = execFileSync('git', ['-C', root, 'hash-object', '-t', 'commit', '-w', '--stdin'], { input: commit, encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', root, 'update-ref', 'HEAD', hash]);
    const entries = await service.gitLog();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].hash, hash);
    assert.equal(entries[0].author, 'Test');
    assert.ok(entries[0].subject.length <= 1000);
    assert.ok(entries[0].subject.endsWith('..'));
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('committing a nested workspace preserves staged and unstaged changes outside its directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-nested-commit-'));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  try {
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    writeFileSync(join(root, 'outside.txt'), 'outside original\n');
    writeFileSync(join(workspace, 'inside.txt'), 'inside original\n');
    git('add', '--', '.'); git('commit', '-qm', 'base');
    writeFileSync(join(root, 'outside.txt'), 'outside staged\n');
    git('add', '--', 'outside.txt');
    writeFileSync(join(root, 'outside.txt'), 'outside unstaged\n');
    writeFileSync(join(root, 'untracked.txt'), 'outside untracked\n');
    writeFileSync(join(workspace, 'inside.txt'), 'inside changed\n');
    writeFileSync(join(workspace, 'new.txt'), 'inside new\n');
    const beforeOutside = git('diff', '--cached', '--', 'outside.txt');
    const context = await service.gitCommitContext();
    assert.match(context, /inside changed/);
    assert.doesNotMatch(context, /outside\.txt|outside staged|outside unstaged|untracked\.txt/);
    assert.match(await service.gitCommit('workspace change'), /^[a-f0-9]+$/);
    assert.equal(git('show', 'HEAD:outside.txt'), 'outside original\n');
    assert.equal(git('show', 'HEAD:project/inside.txt'), 'inside changed\n');
    assert.equal(git('show', 'HEAD:project/new.txt'), 'inside new\n');
    assert.equal(git('diff', '--cached', '--', 'outside.txt'), beforeOutside);
    assert.equal(readFileSync(join(root, 'outside.txt'), 'utf8'), 'outside unstaged\n');
    assert.equal(git('status', '--porcelain=v1', '--', 'outside.txt').trim(), 'MM outside.txt');
    assert.equal(git('status', '--porcelain=v1', '--', 'untracked.txt').trim(), '?? untracked.txt');
    await assert.rejects(service.gitCommitContext(), /没有可提交的更改/);
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('commit-and-switch in a subfolder respects cached removals even when the ignored file stays on disk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-cached-removal-'));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  try {
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    writeFileSync(join(workspace, 'local.log'), 'old\n');
    git('add', '-f', 'project/local.log');
    git('commit', '-qm', 'base');
    git('rm', '--cached', '-q', 'project/local.log');
    writeFileSync(join(workspace, 'local.log'), 'local only\n');
    writeFileSync(join(workspace, '.gitignore'), '*.log\n');
    writeFileSync(join(root, 'outside.txt'), 'staged outside\n');
    git('add', 'outside.txt');
    await service.gitCommit('remove generated files');
    assert.equal(git('ls-tree', '-r', '--name-only', 'HEAD'), 'project/.gitignore\n');
    assert.equal(git('diff', '--cached', '--name-only'), 'outside.txt\n');
    assert.equal(readFileSync(join(workspace, 'local.log'), 'utf8'), 'local only\n');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('a nested workspace can create an initial commit without including other staged files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-initial-commit-'));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  try {
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    writeFileSync(join(root, 'outside.txt'), 'outside staged\n');
    writeFileSync(join(workspace, 'inside.txt'), 'inside first\n');
    git('add', '--', 'outside.txt');
    assert.match(await service.gitCommit('initial workspace'), /^[a-f0-9]+$/);
    assert.equal(git('ls-tree', '-r', '--name-only', 'HEAD').trim(), 'project/inside.txt');
    assert.equal(git('show', ':outside.txt'), 'outside staged\n');
    assert.equal(git('status', '--porcelain=v1', '--', 'outside.txt').trim(), 'A  outside.txt');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('workbench file access stays within the workspace and Git diff includes deleted files', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-workbench-'));
  const workspace = join(tempRoot, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(tempRoot, 'outside.txt'), 'outside');
  writeFileSync(join(workspace, 'gone.txt'), 'before\n');
  writeFileSync(join(workspace, 'readme.txt'), 'hello\n');
  writeFileSync(join(workspace, 'staged.txt'), 'base\n');
  writeFileSync(join(workspace, 'worktree.txt'), 'base\n');
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  try {
    const entries = await service.listEntries();
    assert.ok(entries.some((entry) => entry.path === 'readme.txt' && entry.kind === 'file'));
    assert.equal(await service.readFile('readme.txt'), 'hello\n');
    await assert.rejects(service.readFile('../outside.txt'), /不属于当前工作区/);
    await assert.rejects(service.listEntries('../'), /不属于当前工作区/);

    execFileSync('git', ['-C', workspace, 'init', '-q']);
    execFileSync('git', ['-C', workspace, 'config', 'core.autocrlf', 'false']);
    execFileSync('git', ['-C', workspace, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', '--', 'gone.txt', 'staged.txt', 'worktree.txt']);
    execFileSync('git', ['-C', workspace, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base']);
    unlinkSync(join(workspace, 'gone.txt'));
    writeFileSync(join(workspace, 'staged.txt'), 'staged\n');
    execFileSync('git', ['-C', workspace, 'add', '--', 'staged.txt']);
    writeFileSync(join(workspace, 'worktree.txt'), 'unstaged\n');
    const status = await service.gitStatus();
    assert.equal(status.isRepository, true);
    assert.ok(status.entries.some((entry) => entry.path === 'gone.txt' && entry.status.includes('D')));
    assert.match(await service.gitDiff('gone.txt'), /-before/);
    assert.ok(status.entries.some((entry) => entry.path === 'readme.txt' && entry.status === '??'));
    assert.equal(status.entries.find((entry) => entry.path === 'staged.txt')?.status, 'M ');
    assert.equal(status.entries.find((entry) => entry.path === 'worktree.txt')?.status, ' M');
    assert.match(await service.gitDiff('readme.txt'), /\+hello/);
    await assert.rejects(service.gitDiff('../outside.txt'), /不属于当前工作区/);
  } finally {
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('large Git diffs return a bounded preview with a truncation notice', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-large-diff-'));
  const workspace = join(tempRoot, 'workspace');
  mkdirSync(workspace);
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  try {
    writeFileSync(join(workspace, 'large.txt'), 'base\n');
    execFileSync('git', ['-C', workspace, 'init', '-q']);
    execFileSync('git', ['-C', workspace, 'config', 'core.autocrlf', 'false']);
    execFileSync('git', ['-C', workspace, 'add', '--', 'large.txt']);
    execFileSync('git', ['-C', workspace, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base']);
    writeFileSync(join(workspace, 'large.txt'), Array.from({ length: 50_000 }, (_, index) => `line-${index} ${'x'.repeat(28)}\n`).join(''));
    const preview = await service.gitDiff('large.txt');
    assert.match(preview, /Diff preview limited to the first 1 MB/);
    assert.ok(Buffer.byteLength(preview) <= 1024 * 1024 + 200);
    writeFileSync(join(workspace, 'untracked.txt'), 'new line\n'.repeat(140_000));
    const untrackedPreview = await service.gitDiff('untracked.txt');
    assert.match(untrackedPreview, /Diff preview limited to the first 1 MB/);
    assert.ok(Buffer.byteLength(untrackedPreview) <= 1024 * 1024 + 200);
  } finally {
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('Git changes in a nested workspace use workspace-relative file paths', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-nested-git-'));
  const workspace = join(tempRoot, 'project');
  mkdirSync(join(workspace, 'new-directory'), { recursive: true });
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  try {
    execFileSync('git', ['-C', tempRoot, 'init', '-q']);
    writeFileSync(join(tempRoot, 'outside.txt'), 'outside\n');
    writeFileSync(join(workspace, 'new-directory', 'new.txt'), 'nested contents\n');
    const status = await service.gitStatus();
    assert.deepEqual(status.entries, [{ path: 'new-directory/new.txt', status: '??' }]);
    assert.match(await service.gitDiff(status.entries[0].path), /\+nested contents/);
  } finally {
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('an untracked diff stays bound to its original workspace during a workspace switch', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-diff-workspace-'));
  const first = join(tempRoot, 'first');
  const second = join(tempRoot, 'second');
  mkdirSync(first);
  mkdirSync(second);
  execFileSync('git', ['-C', first, 'init', '-q']);
  writeFileSync(join(first, 'same.txt'), 'original workspace\n');
  writeFileSync(join(second, 'same.txt'), 'different workspace\n');
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  let reads = 0;
  const service = new WorkbenchService(() => ++reads === 1 ? first : second, () => {});
  try {
    const preview = await service.gitDiff('same.txt');
    assert.match(preview, /\+original workspace/);
    assert.doesNotMatch(preview, /different workspace/);
  } finally {
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('untracked diff rejects invalid UTF-8 and truncates valid multibyte text without replacement characters', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-diff-utf8-'));
  execFileSync('git', ['-C', tempRoot, 'init', '-q']);
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => tempRoot, () => {});
  try {
    for (const tail of [Buffer.from([0xff]), Buffer.from([0xe4, 0xb8])]) {
      writeFileSync(join(tempRoot, 'invalid.txt'), Buffer.concat([Buffer.from('valid prefix'), tail]));
      await assert.rejects(service.gitDiff('invalid.txt'), /UTF-8/);
    }
    writeFileSync(join(tempRoot, 'large.txt'), '你'.repeat(400_000));
    const preview = await service.gitDiff('large.txt');
    assert.match(preview, /Diff preview limited/);
    assert.doesNotMatch(preview, /\uFFFD/);
    assert.ok(Buffer.byteLength(preview) <= 1024 * 1024 + 200);
  } finally {
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('a staged deletion and an untracked replacement at the same path have separate Git previews', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-git-replacement-'));
  const cwd = join(root, 'project');
  mkdirSync(cwd);
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => cwd, () => {});
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args]);
  try {
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    writeFileSync(join(cwd, 'notes.md'), 'original\n');
    git('add', 'project/notes.md');
    git('commit', '-qm', 'base');
    git('rm', '--cached', 'project/notes.md');
    writeFileSync(join(cwd, 'notes.md'), 'new draft\n');
    const staged = await service.gitDiff('notes.md', 'staged');
    const working = await service.gitDiff('notes.md', 'unstaged');
    assert.match(staged, /-original/);
    assert.doesNotMatch(staged, /new draft/);
    assert.match(working, /\+new draft/);
    assert.doesNotMatch(working, /original/);
    const both = await service.gitDiff('notes.md');
    assert.match(both, /-original/);
    assert.match(both, /\+new draft/);
    writeFileSync(join(cwd, 'notes.md'), 'x'.repeat(1024 * 1024));
    const large = await service.gitDiff('notes.md');
    assert.match(large, /-original/);
    assert.match(large, /Diff preview limited to the first 512 KB/);
    assert.ok(Buffer.byteLength(large) < 1024 * 1024);
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('Git diff previews staged and working changes before the first commit', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-unborn-git-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => tempRoot, () => {});
  try {
    execFileSync('git', ['-C', tempRoot, 'init', '-q']);
    execFileSync('git', ['-C', tempRoot, 'config', 'core.autocrlf', 'false']);
    writeFileSync(join(tempRoot, 'first.txt'), 'staged contents\n');
    execFileSync('git', ['-C', tempRoot, 'add', '--', 'first.txt']);
    assert.match(await service.gitDiff('first.txt'), /\+staged contents/);
    writeFileSync(join(tempRoot, 'first.txt'), 'working contents\n');
    assert.match(await service.gitDiff('first.txt'), /\+working contents/);
  } finally {
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('workbench runs an explicit command in the selected workspace and streams its output', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-command-'));
  const workspace = join(tempRoot, 'workspace');
  mkdirSync(workspace);
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const events = [];
  let completed;
  const exit = new Promise((resolve) => { completed = resolve; });
  const service = new WorkbenchService(() => workspace, (event) => {
    events.push(event);
    if (event.type === 'exit' || event.type === 'error') completed();
  });
  let timeout;
  try {
    const id = await service.startCommand(process.platform === 'win32' ? 'Write-Output PI_DESKTOP_OK' : 'printf PI_DESKTOP_OK');
    await Promise.race([exit, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Command timed out')), 8000); })]);
    assert.ok(events.some((event) => event.id === id && event.type === 'stdout' && event.data?.includes('PI_DESKTOP_OK')));
    assert.ok(events.some((event) => event.id === id && event.type === 'exit' && event.code === 0));
  } finally {
    clearTimeout(timeout);
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('Git preview preserves staged changes even when worktree edits undo them', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-staged-diff-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => tempRoot, () => {});
  const git = (...args) => execFileSync('git', ['-C', tempRoot, ...args]);
  try {
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    writeFileSync(join(tempRoot, 'sample.txt'), 'original\n');
    git('add', '--', 'sample.txt');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
    writeFileSync(join(tempRoot, 'sample.txt'), 'staged change\n');
    git('add', '--', 'sample.txt');
    writeFileSync(join(tempRoot, 'sample.txt'), 'original\n');
    assert.equal((await service.gitStatus()).entries[0]?.status, 'MM');
    const preview = await service.gitDiff('sample.txt');
    assert.match(preview, /\+staged change/);
    assert.match(preview, /-staged change/);
    assert.match(preview, /Staged/);
    assert.match(preview, /Unstaged/);
    const stagedPreview = await service.gitDiff('sample.txt', 'staged');
    assert.match(stagedPreview, /\+staged change/);
    assert.doesNotMatch(stagedPreview, /Unstaged|-staged change/);
    const unstagedPreview = await service.gitDiff('sample.txt', 'unstaged');
    assert.match(unstagedPreview, /-staged change/);
    assert.doesNotMatch(unstagedPreview, /已暂存 \/ Staged|\+staged change/);
    await assert.rejects(service.gitDiff('sample.txt', 'invalid'), /来源无效/);
    writeFileSync(join(tempRoot, 'sample.txt'), 'staged line\n'.repeat(150_000));
    git('add', '--', 'sample.txt');
    writeFileSync(join(tempRoot, 'sample.txt'), 'working line\n'.repeat(150_000));
    const largePreview = await service.gitDiff('sample.txt');
    assert.match(largePreview, /\+staged line/);
    assert.match(largePreview, /Unstaged/);
    assert.ok(Buffer.byteLength(largePreview) <= 1024 * 1024 + 400);
  } finally {
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('Windows commands preserve Unicode stdout, stderr and native command pipelines', { skip: process.platform !== 'win32' }, async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-command-unicode-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const events = [];
  let completed;
  const completion = new Promise((done) => { completed = done; });
  const service = new WorkbenchService(() => tempRoot, (event) => {
    events.push(event);
    if (event.type === 'exit') completed();
  });
  let timeout;
  try {
    const executable = "'" + process.execPath.replaceAll("'", "''") + "'";
    await service.startCommand(`Write-Output '中文输出🙂'; [Console]::Error.WriteLine('中文错误🙂'); '中文管道🙂' | & ${executable} -e "process.stdin.pipe(process.stdout)"`);
    await Promise.race([completion, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Command timed out')), 8000); })]);
    const stdout = events.filter((event) => event.type === 'stdout').map((event) => event.data).join('');
    const stderr = events.filter((event) => event.type === 'stderr').map((event) => event.data).join('');
    assert.match(stdout, /中文输出🙂/);
    assert.match(stdout, /中文管道🙂/);
    assert.match(stderr, /中文错误🙂/);
    assert.equal(events.at(-1).code, 0);
  } finally {
    clearTimeout(timeout);
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('workspace reset cancels a command awaiting path resolution and permits later commands', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-command-race-'));
  const workspace = join(tempRoot, 'workspace');
  mkdirSync(workspace);
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  try {
    const pending = service.startCommand(process.platform === 'win32' ? 'Write-Output stale' : 'printf stale', workspace);
    const rejected = assert.rejects(pending, /工作区已切换/);
    await service.reset();
    await rejected;
    assert.equal(service.commands.size, 0);
    const fresh = await service.startCommand(process.platform === 'win32' ? 'Start-Sleep -Seconds 1' : 'sleep 1');
    await service.stopCommand(fresh);
  } finally {
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('a late command confirmation cannot start a process during an overlapping workspace reset', async () => {
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => 'previous-workspace', () => {});
  const stop = Promise.withResolvers();
  service.stoppingCommands.set('previous', stop.promise);
  const first = service.reset();
  service.stoppingCommands.clear();
  await service.reset();
  service.workspaceRoot = async () => { throw new Error('unexpected path resolution'); };
  try {
    await assert.rejects(service.startCommand('echo stale'), /工作区已切换/);
  } finally {
    stop.resolve();
    await first;
    await service.dispose();
  }
});

test('Unix command stop terminates descendants in the shell process group', { skip: process.platform === 'win32' }, async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-command-tree-'));
  const workspace = join(tempRoot, 'workspace');
  mkdirSync(workspace);
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  const ready = join(workspace, 'ready.txt');
  const survived = join(workspace, 'survived.txt');
  try {
    const nodeBinary = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
    const command = `${nodeBinary} -e "require('fs').writeFileSync('ready.txt','1'); setTimeout(() => require('fs').writeFileSync('survived.txt','1'), 1200)" & wait`;
    const id = await service.startCommand(command);
    const deadline = Date.now() + 5000;
    while (!existsSync(ready) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(existsSync(ready), true, 'child process did not start');
    await service.stopCommand(id);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(existsSync(survived), false, 'a descendant survived after stopping the command');
  } finally {
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('simultaneous command starts respect the four-process limit', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-command-limit-'));
  const workspace = join(tempRoot, 'workspace');
  mkdirSync(workspace);
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  try {
    const command = process.platform === 'win32' ? 'Start-Sleep -Seconds 10' : 'sleep 10';
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => service.startCommand(command, workspace)));
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 4);
    assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
    assert.equal(service.commands.size, 4);
  } finally {
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('command output overflow reports one error and no output after completion', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-command-output-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const events = [];
  let finished;
  const completion = new Promise((resolve) => { finished = resolve; });
  const service = new WorkbenchService(() => tempRoot, (event) => {
    events.push(event);
    if (event.type === 'exit') finished();
  });
  let timeout;
  try {
    await service.startCommand(process.platform === 'win32'
      ? "[Console]::Out.Write(('x' * 2000000))"
      : "head -c 2000000 /dev/zero | tr '\\0' 'x'");
    await Promise.race([completion, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Command timed out')), 8000); })]);
    assert.equal(events.filter((event) => event.type === 'error').length, 1);
    assert.match(events.find((event) => event.type === 'error').data, /1 MB/);
    assert.equal(events.at(-1).type, 'exit');
  } finally {
    clearTimeout(timeout);
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('git stage/unstage/discard stay consistent with git status, log and branch create validate (4.5)', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-workbench-gitops-'));
  const workspace = join(tempRoot, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'a.txt'), 'base\n');
  writeFileSync(join(workspace, 'b.txt'), 'base\n');
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  try {
    execFileSync('git', ['-C', workspace, 'init', '-q']);
    execFileSync('git', ['-C', workspace, 'config', 'core.autocrlf', 'false']);
    execFileSync('git', ['-C', workspace, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', '--', 'a.txt', 'b.txt']);
    execFileSync('git', ['-C', workspace, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base']);
    writeFileSync(join(workspace, 'a.txt'), 'changed\n');
    writeFileSync(join(workspace, 'b.txt'), 'changed\n');

    // Stage a.txt, then unstage it: status round-trips through the real index.
    await service.gitSetStaged(['a.txt'], true);
    assert.equal((await service.gitStatus()).entries.find((entry) => entry.path === 'a.txt')?.status, 'M ');
    await service.gitSetStaged(['a.txt'], false);
    assert.equal((await service.gitStatus()).entries.find((entry) => entry.path === 'a.txt')?.status, ' M');

    // Discard restores the tracked worktree change to the committed content.
    await service.gitDiscard(['a.txt']);
    const afterDiscard = await service.gitStatus();
    assert.equal(afterDiscard.entries.find((entry) => entry.path === 'a.txt'), undefined);
    assert.equal((await service.readFile('a.txt')), 'base\n');

    // Untracked discard removes the file entirely.
    writeFileSync(join(workspace, 'new.txt'), 'fresh\n');
    await service.gitDiscard(['new.txt']);
    assert.equal(existsSync(join(workspace, 'new.txt')), false);

    // Path validation rejects escapes before any git call.
    await assert.rejects(service.gitSetStaged(['../outside.txt'], true), /不属于当前工作区/);
    await assert.rejects(service.gitDiscard(['..']), /不属于当前工作区/);
    await assert.rejects(service.gitSetStaged([], true), /文件列表无效/);

    // History parses real commits; limits and invalid repos degrade gracefully.
    const log = await service.gitLog(5);
    assert.equal(log.length, 1);
    assert.equal(log[0].subject, 'base');
    assert.equal(log[0].author, 'Test');
    assert.match(log[0].date, /^\d{4}-\d{2}-\d{2}T/);

    // Branch creation validates names and only offers real refs afterwards.
    await service.gitCreateBranch('feature/one', false);
    assert.ok((await service.gitBranches()).branches.includes('feature/one'));
    await service.gitCreateBranch('feature/two', true);
    assert.equal((await service.gitBranches()).current, 'feature/two');
    await assert.rejects(service.gitCreateBranch('-bad', false), /无效的分支名/);
    await assert.rejects(service.gitCreateBranch('a b', false), /无效的分支名/);
  } finally {
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});

test('git sync pushes with an upstream on first push, reports ahead/behind and fast-forward pulls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-git-sync-'));
  const remote = join(root, 'remote.git'), work = join(root, 'work'), other = join(root, 'other');
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => work, () => {});
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  try {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    mkdirSync(work);
    git(work, 'init', '-q', '-b', 'main');
    writeFileSync(join(work, 'a.txt'), 'one\n');
    git(work, 'add', '.'); git(work, 'commit', '-qm', 'one');
    let status = await service.gitStatus();
    assert.equal(status.upstream, null);
    assert.equal(status.hasRemote, false);
    await assert.rejects(service.gitSync('push'), /没有配置远程仓库/);
    git(work, 'remote', 'add', 'origin', remote);
    await assert.rejects(service.gitSync('pull'), /没有上游分支/);
    await service.gitSync('push');
    status = await service.gitStatus();
    assert.equal(status.upstream, 'origin/main');
    assert.deepEqual([status.ahead, status.behind], [0, 0]);
    writeFileSync(join(work, 'a.txt'), 'two\n');
    git(work, 'commit', '-qam', 'two');
    assert.equal((await service.gitStatus()).ahead, 1);
    await service.gitSync('push');
    // Another clone advances the remote; fetch reveals "behind", pull fast-forwards.
    execFileSync('git', ['clone', '-q', remote, other]);
    writeFileSync(join(other, 'b.txt'), 'b\n');
    git(other, 'add', '.'); git(other, 'commit', '-qm', 'three'); git(other, 'push', '-q');
    await service.gitSync('fetch');
    assert.equal((await service.gitStatus()).behind, 1);
    await service.gitSync('pull');
    // core.autocrlf may rewrite line endings on checkout.
    assert.equal(readFileSync(join(work, 'b.txt'), 'utf8').replace(/\r\n/g, '\n'), 'b\n');
    assert.deepEqual([(await service.gitStatus()).ahead, (await service.gitStatus()).behind], [0, 0]);
    // Diverged history is refused instead of merging.
    writeFileSync(join(other, 'c.txt'), 'c\n'); git(other, 'add', '.'); git(other, 'commit', '-qm', 'remote side'); git(other, 'push', '-q');
    writeFileSync(join(work, 'd.txt'), 'd\n'); git(work, 'add', '.'); git(work, 'commit', '-qm', 'local side');
    await service.gitSync('fetch');
    await assert.rejects(service.gitSync('pull'), /已分叉/);
    await assert.rejects(service.gitSync('push'), /请先拉取/);
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('checkout failures caused by local edits name the files and the way forward', async () => {
  const { describeCheckoutFailure } = await import('../packages/desktop/src/main/workbenchService.ts');
  const stderr = 'error: Your local changes to the following files would be overwritten by checkout:\n\tsrc/a.ts\n\tREADME.md\nPlease commit your changes or stash them before you switch branches.\nAborting';
  const message = describeCheckoutFailure(stderr);
  assert.match(message, /src\/a\.ts、README\.md/);
  assert.match(message, /git stash/);
  assert.equal(describeCheckoutFailure('fatal: invalid reference: x'), '切换分支失败：fatal: invalid reference: x');
});

test('a page save cannot race an external write or replacement after revision validation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-page-race-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  const path = join(root, 'notes.md'), replacement = join(root, 'external.md');
  try {
    writeFileSync(path, 'Original');
    writeFileSync(replacement, 'External replacement');
    const { revision } = await service.readFileSnapshot('notes.md');
    const savePage = service.savePage.bind(service);
    let attempted = false;
    // Run a second writer at the last workspace guard, after the hash matched.
    service.savePage = (target, content, options, guard) => savePage(target, content, options, () => {
      guard();
      attempted = true;
      assert.throws(() => writeFileSync(path, 'External edit'), { code: 'EBUSY' });
      assert.throws(() => renameSync(replacement, path), { code: /^(EBUSY|EPERM|EACCES)$/ });
    });
    const result = await service.writeWorkspaceFile('notes.md', '草稿', { overwrite: true, expectedRevision: revision });
    if (process.platform === 'win32') {
      assert.equal(attempted, true);
      assert.equal(result.saved, true);
      assert.deepEqual(await service.readFileSnapshot('notes.md'), { content: '草稿', revision: result.revision });
    } else {
      assert.deepEqual(result, { saved: false, reason: 'save-as' });
      assert.equal(readFileSync(path, 'utf8'), 'Original');
    }
    assert.equal(readFileSync(replacement, 'utf8'), 'External replacement');
    writeFileSync(path, 'The lock was released');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('a competing editor with an open write handle forces Save As even for a matching revision', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-page-busy-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  const path = join(root, 'notes.md');
  try {
    writeFileSync(path, 'Original');
    const { revision } = await service.readFileSnapshot('notes.md');
    const editor = openSync(path, 'r+');
    try {
      const result = await service.writeWorkspaceFile('notes.md', 'Draft', { overwrite: true, expectedRevision: revision });
      assert.deepEqual(result, { saved: false, reason: 'save-as' });
      assert.equal(readFileSync(path, 'utf8'), 'Original');
      assert.equal((await service.writeWorkspaceFile('copy.md', 'Draft', { overwrite: false })).saved, true);
      assert.equal(readFileSync(join(root, 'copy.md'), 'utf8'), 'Draft');
    } finally { closeSync(editor); }
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('exclusive page writes use byte lengths and can grow or truncate to empty', { skip: process.platform !== 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-page-size-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  const file = '计划.md';
  try {
    const created = await service.writeWorkspaceFile(file, '');
    let expectedRevision = created.revision;
    for (const content of ['🌱'.repeat(256 * 1024), '更新', '']) {
      const result = await service.writeWorkspaceFile(file, content, { overwrite: true, expectedRevision });
      assert.equal(result.saved, true);
      const snapshot = await service.readFileSnapshot(file);
      assert.equal(snapshot.revision, result.revision);
      assert.equal(snapshot.content, content);
      expectedRevision = result.revision;
    }
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('editing a UTF-8 page preserves its BOM and consistent CRLFs across repeated saves', { skip: process.platform !== 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-page-format-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  const file = join(root, 'notes.md');
  try {
    writeFileSync(file, '\uFEFF第一行\r\n第二行\r\n');
    let snapshot = await service.readFileSnapshot('notes.md');
    assert.equal(snapshot.content, '第一行\r\n第二行\r\n');
    // A textarea reports LF after the first keystroke, even for a CRLF file.
    for (const content of ['改动\n第二行\n', '再次\r\n改动\r\n', '末次\n']) {
      const result = await service.writeWorkspaceFile('notes.md', content, { overwrite: true, expectedRevision: snapshot.revision });
      assert.equal(result.saved, true);
      const expected = content.replace(/\r?\n/g, '\r\n');
      assert.equal(readFileSync(file, 'utf8'), '\uFEFF' + expected);
      snapshot = await service.readFileSnapshot('notes.md');
      assert.deepEqual(snapshot, { content: expected, revision: result.revision });
    }
    const original = readFileSync(file);
    await assert.rejects(service.writeWorkspaceFile('notes.md', 'a'.repeat(1024 * 1024 - 4) + '\n',
      { overwrite: true, expectedRevision: snapshot.revision }), /保存限制/);
    assert.deepEqual(readFileSync(file), original);
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('page save rejects content that cannot be reopened as the same UTF-8 text', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-page-text-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  try {
    for (const content of ['one\0two', 'a\uD800', '\uDC00b']) {
      await assert.rejects(service.writeWorkspaceFile('draft.md', content), /文件内容无效/);
      assert.equal(existsSync(join(root, 'draft.md')), false);
    }
    assert.equal((await service.writeWorkspaceFile('draft.md', '🌱\n')).saved, true);
    assert.equal(await service.readFile('draft.md'), '🌱\n');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('a concurrent creator wins even when the editor was authorized to recreate a missing page', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-page-create-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  const path = join(root, 'notes.md');
  try {
    const savePage = service.savePage.bind(service);
    service.savePage = (target, content, options, guard) => savePage(target, content, options, () => {
      guard();
      writeFileSync(path, 'External creation', { flag: 'wx' });
    });
    const result = await service.writeWorkspaceFile('notes.md', 'Draft', { overwrite: false, expectedRevision: null });
    assert.deepEqual(result, { saved: false, reason: 'save-as' });
    assert.equal(readFileSync(path, 'utf8'), 'External creation');
    assert.deepEqual(readdirSync(root), ['notes.md']);
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('a stale page revision cannot overwrite later disk edits, including a second edit during confirmation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-desktop-page-revision-'));
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => root, () => {});
  const path = join(root, 'notes.md');
  try {
    writeFileSync(path, 'Base');
    const { createHash } = await import('node:crypto');
    const original = createHash('sha256').update('Base').digest('hex');
    const save = expectedRevision => service.writeWorkspaceFile('notes.md', 'Draft', { overwrite: true, expectedRevision });
    writeFileSync(path, 'Edit');
    const collision = await save(original);
    if (process.platform !== 'win32') {
      assert.deepEqual(collision, { saved: false, reason: 'save-as' });
      assert.equal(readFileSync(path, 'utf8'), 'Edit');
      unlinkSync(path);
      assert.deepEqual(await save(original), { saved: false, reason: 'conflict', revision: null });
      assert.equal((await save(null)).saved, true);
      assert.equal(readFileSync(path, 'utf8'), 'Draft');
      return;
    }
    assert.equal(collision.reason, 'conflict');
    assert.equal(readFileSync(path, 'utf8'), 'Edit');
    writeFileSync(path, 'More');
    const changedAgain = await save(collision.revision);
    assert.equal(changedAgain.reason, 'conflict');
    assert.equal(readFileSync(path, 'utf8'), 'More');
    const saved = await save(changedAgain.revision);
    assert.equal(saved.saved, true);
    assert.deepEqual(await service.readFileSnapshot('notes.md'), { content: 'Draft', revision: saved.revision });
    unlinkSync(path);
    assert.deepEqual(await save(saved.revision), { saved: false, reason: 'conflict', revision: null });
    assert.equal(existsSync(path), false);
    writeFileSync(path, 'Another file');
    assert.equal((await save(null)).reason, 'conflict');
    assert.equal(readFileSync(path, 'utf8'), 'Another file');
  } finally { await service.dispose(); removeSafeTemp(root); }
});

test('writeWorkspaceFile saves UTF-8 notes inside the workspace, honors overwrite guard, and rejects escapes or directories', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-write-file-'));
  const workspace = join(tempRoot, 'workspace');
  mkdirSync(join(workspace, 'docs'), { recursive: true });
  const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
  const service = new WorkbenchService(() => workspace, () => {});
  try {
    const created = await service.writeWorkspaceFile('notes.md', '# Hello\n\nSaved note.', { overwrite: false });
    assert.equal(created.saved, true);
    assert.match(created.revision, /^[a-f0-9]{64}$/);
    assert.equal(await service.readFile('notes.md'), '# Hello\n\nSaved note.');
    // No combination of legacy flags may replace a file without a revision.
    for (const options of [undefined, { overwrite: true }, { overwrite: false }, { overwrite: false, expectedRevision: created.revision }]) {
      assert.deepEqual(await service.writeWorkspaceFile('notes.md', 'Overwritten?', options), process.platform === 'win32'
        ? { saved: false, reason: 'exists', revision: created.revision } : { saved: false, reason: 'save-as' });
    }
    assert.equal(await service.readFile('notes.md'), '# Hello\n\nSaved note.');
    const updated = await service.writeWorkspaceFile('notes.md', 'Confirmed update', { overwrite: true, expectedRevision: created.revision });
    if (process.platform === 'win32') {
      assert.equal(updated.saved, true);
      assert.notEqual(updated.revision, created.revision);
      assert.equal(await service.readFile('notes.md'), 'Confirmed update');
    } else {
      assert.deepEqual(updated, { saved: false, reason: 'save-as' });
      assert.equal(await service.readFile('notes.md'), '# Hello\n\nSaved note.');
    }
    assert.equal((await service.writeWorkspaceFile('docs/plan.md', 'Updated plan')).saved, true);
    assert.equal(await service.readFile('docs/plan.md'), 'Updated plan');
    await assert.rejects(service.writeWorkspaceFile('../escape.md', 'nope'), /无效|工作区/);
    await assert.rejects(service.writeWorkspaceFile('docs', 'nope'), /不是可写文件/);
    await assert.rejects(service.writeWorkspaceFile('docs', 'nope', { overwrite: false }), /不是可写文件/);
    await assert.rejects(service.writeWorkspaceFile('   ', 'nope'), /不能为空/);
  } finally {
    await service.dispose();
    removeSafeTemp(tempRoot);
  }
});
