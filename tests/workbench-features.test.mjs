import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceCommitService } from '../packages/desktop/src/main/workspaceCommit.ts';
import { WorktreeDeliveryService } from '../packages/desktop/src/main/worktreeDelivery.ts';
import { runFeatureProcess } from '../packages/desktop/src/main/gitFeatureProcess.ts';
async function repository(t) {
  const root = await mkdtemp(join(tmpdir(), 'pi-workbench-feature-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => runFeatureProcess('git', ['-C', root, ...args]);
  await git('init', '-b', 'main'); await git('config', 'user.name', 'Test'); await git('config', 'user.email', 'test@example.invalid');
  return { root, git };
}
test('stagedOnly preview and commit preserve partial worktree and outside staged content', async t => {
  const { root, git } = await repository(t); await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/a.txt'), 'base\n'); await writeFile(join(root, 'outside.txt'), 'outside base\n'); await git('add', '.'); await git('commit', '-qm', 'base');
  await writeFile(join(root, 'src/a.txt'), 'index version\n'); await writeFile(join(root, 'outside.txt'), 'outside staged\n'); await git('add', '.');
  await writeFile(join(root, 'src/a.txt'), 'working version only\n');
  const cwd = join(root, 'src'), service = new WorkspaceCommitService(() => cwd);
  t.after(() => service.dispose());
  const preview = await service.preview({ cwd, scope: 'stagedOnly' });
  assert.deepEqual(preview.files.map(file => file.path), ['a.txt']); assert.match(preview.context, /index version/); assert.doesNotMatch(preview.context, /working version only|outside staged/);
  await service.commit({ id: preview.id, message: 'scoped staged change' });
  assert.equal((await git('show', 'HEAD:src/a.txt')).stdout, 'index version\n');
  assert.equal(await readFile(join(cwd, 'a.txt'), 'utf8'), 'working version only\n');
  assert.equal((await git('show', 'HEAD:outside.txt')).stdout, 'outside base\n');
  assert.equal((await git('show', ':outside.txt')).stdout, 'outside staged\n');
});
test('all preview honours staged removals and forced additions that match ignore rules', async t => {
  const { root, git } = await repository(t);
  const cwd = join(root, 'project'); await mkdir(cwd);
  await writeFile(join(cwd, 'local.log'), 'tracked\n');
  await writeFile(join(root, 'outside.txt'), 'outside\n');
  await git('add', '-f', '.'); await git('commit', '-qm', 'base');
  await writeFile(join(cwd, '.gitignore'), '*.log\n');
  await git('rm', '--cached', 'project/local.log');
  await writeFile(join(cwd, 'local.log'), 'local only\n');
  await writeFile(join(cwd, 'fixture.log'), 'explicit addition\n');
  await git('add', '-f', 'project/fixture.log');
  await writeFile(join(root, 'outside.txt'), 'remain staged\n'); await git('add', 'outside.txt');
  const service = new WorkspaceCommitService(() => cwd); t.after(() => service.dispose());
  const preview = await service.preview({ cwd, scope: 'all' });
  assert.deepEqual(preview.files, [
    { path: '.gitignore', status: 'A' }, { path: 'fixture.log', status: 'A' }, { path: 'local.log', status: 'D' },
  ]);
  assert.doesNotMatch(preview.context, /local only|remain staged/);
  await service.commit({ id: preview.id, message: 'respect ignored paths' });
  assert.equal((await git('show', 'HEAD:project/fixture.log')).stdout, 'explicit addition\n');
  assert.equal((await git('ls-files', '--', 'project/local.log')).stdout, '');
  assert.equal((await readFile(join(cwd, 'local.log'), 'utf8')), 'local only\n');
  assert.equal((await git('show', ':outside.txt')).stdout, 'remain staged\n');
  assert.equal((await git('show', 'HEAD:outside.txt')).stdout, 'outside\n');
});

test('staged-only commit leaves intent-to-add files unstaged rather than committing empty placeholders', async t => {
  const { root, git } = await repository(t);
  const cwd = join(root, 'src'); await mkdir(cwd);
  await writeFile(join(cwd, 'ready.txt'), 'ready\n'); await git('add', 'src/ready.txt');
  await writeFile(join(cwd, 'draft.txt'), 'in progress\n'); await git('add', '-N', 'src/draft.txt');
  const service = new WorkspaceCommitService(() => cwd); t.after(() => service.dispose());
  const preview = await service.preview({ cwd, scope: 'stagedOnly' });
  assert.deepEqual(preview.files, [{ path: 'ready.txt', status: 'A' }]);
  await service.commit({ id: preview.id, message: 'ready only' });
  assert.equal((await git('ls-tree', '-r', '--name-only', 'HEAD')).stdout, 'src/ready.txt\n');
  assert.equal((await git('status', '--porcelain')).stdout, ' A src/draft.txt\n');
});

test('including unstaged changes keeps explicitly tracked intent-to-add files even after an ignore rule is added', async t => {
  const { root, git } = await repository(t);
  const project = join(root, 'src');
  await mkdir(project);
  await writeFile(join(project, 'fixture.log'), 'prepared fixture\n');
  await writeFile(join(root, 'outside.log'), 'outside\n');
  await git('add', '-N', 'src/fixture.log', 'outside.log');
  await writeFile(join(root, '.gitignore'), '*.log\n');
  await writeFile(join(project, 'skip.log'), 'untracked\n');
  await writeFile(join(project, 'readme.txt'), 'readme\n');
  let cwd = root;
  const service = new WorkspaceCommitService(() => cwd);
  t.after(() => service.dispose());
  const all = await service.preview({ cwd, scope: 'all' });
  assert.deepEqual(all.files.map(file => file.path), ['.gitignore', 'outside.log', 'src/fixture.log', 'src/readme.txt']);
  cwd = project;
  assert.deepEqual((await service.preview({ cwd, scope: 'stagedOnly' })).files, []);
  const preview = await service.preview({ cwd, scope: 'all' });
  assert.deepEqual(preview.files.map(file => file.path), ['fixture.log', 'readme.txt']);
  assert.match(preview.context, /prepared fixture/);
  await service.commit({ id: preview.id, message: 'commit the project' });
  assert.equal((await git('show', 'HEAD:src/fixture.log')).stdout, 'prepared fixture\n');
  assert.equal((await git('status', '--porcelain', '--', 'outside.log')).stdout, ' A outside.log\n');
  assert.equal((await git('ls-files', '--', 'src/skip.log')).stdout, '');
});

test('preview version rejects changed index and handles unborn all-scope commits', async t => {
  const { root, git } = await repository(t), service = new WorkspaceCommitService(() => root);
  t.after(() => service.dispose());
  await writeFile(join(root, 'new.txt'), 'first\n'); const first = await service.preview({ cwd: root, scope: 'all' });
  assert.deepEqual(first.files, [{ status: 'A', path: 'new.txt' }]);
  assert.deepEqual([first.additions, first.deletions], [1, 0]);
  await writeFile(join(root, 'new.txt'), 'second\n'); await assert.rejects(service.commit({ id: first.id, message: 'stale' }), /已改变/);
  const fresh = await service.preview({ cwd: root, scope: 'all' }); await service.commit({ id: fresh.id, message: 'first commit' });
  assert.equal((await git('show', 'HEAD:new.txt')).stdout, 'second\n'); assert.equal((await git('status', '--porcelain')).stdout, '');
});
test('commit preview line counts follow the scoped tree and remain complete when context is truncated', async t => {
  const { root, git } = await repository(t), cwd = join(root, 'src'); await mkdir(cwd);
  await writeFile(join(cwd, 'text.txt'), 'old\nkeep\nremove\n');
  await writeFile(join(cwd, 'binary.dat'), Buffer.from([0, 1, 2]));
  await writeFile(join(root, 'outside.txt'), 'outside\n'); await git('add', '.'); await git('commit', '-qm', 'base');
  await writeFile(join(cwd, 'text.txt'), 'new\nkeep\n');
  await writeFile(join(cwd, 'binary.dat'), Buffer.from([0, 3, 4]));
  await writeFile(join(root, 'outside.txt'), 'outside\nignored\n'); await git('add', '.');
  await writeFile(join(cwd, 'text.txt'), 'latest\nkeep\nextra\n');
  await writeFile(join(cwd, 'untracked.txt'), `${'x'.repeat(80)}\n`.repeat(1000));
  const service = new WorkspaceCommitService(() => cwd); t.after(() => service.dispose());
  const staged = await service.preview({ cwd, scope: 'stagedOnly' });
  assert.deepEqual([staged.additions, staged.deletions], [1, 2]);
  assert.deepEqual(staged.files, [{ status: 'M', path: 'binary.dat', binary: true }, { status: 'M', path: 'text.txt' }]);
  const all = await service.preview({ cwd, scope: 'all' });
  assert.deepEqual([all.additions, all.deletions], [1002, 2]);
  assert.equal(all.truncated, true);
  assert.deepEqual(all.files, [{ status: 'M', path: 'binary.dat', binary: true }, { status: 'M', path: 'text.txt' }, { status: 'A', path: 'untracked.txt' }]);
});

test('commit preview binary flags follow candidate content for staged and all scopes', async t => {
  const { root, git } = await repository(t), cwd = join(root, 'src'); await mkdir(cwd);
  for (const name of ['staged-binary.dat', 'worktree-binary.dat']) await writeFile(join(cwd, name), 'base\n');
  await writeFile(join(root, 'outside.dat'), 'base\n'); await git('add', '.'); await git('commit', '-qm', 'base');
  await writeFile(join(cwd, 'staged-binary.dat'), Buffer.from([0, 1, 2]));
  await writeFile(join(cwd, 'worktree-binary.dat'), 'staged text\n');
  await writeFile(join(cwd, 'new-staged.dat'), Buffer.from([0, 3, 4]));
  await writeFile(join(root, 'outside.dat'), Buffer.from([0, 5, 6])); await git('add', '.');
  await writeFile(join(cwd, 'staged-binary.dat'), 'working text\n');
  await writeFile(join(cwd, 'worktree-binary.dat'), Buffer.from([0, 7, 8]));
  await writeFile(join(cwd, 'new-staged.dat'), 'working new text\n');
  await writeFile(join(cwd, 'new-untracked.dat'), Buffer.from([0, 9, 10]));
  const indexTree = (await git('write-tree')).stdout;
  const service = new WorkspaceCommitService(() => cwd); t.after(() => service.dispose());
  const staged = await service.preview({ cwd, scope: 'stagedOnly' });
  assert.deepEqual(staged.files, [
    { status: 'A', path: 'new-staged.dat', binary: true },
    { status: 'M', path: 'staged-binary.dat', binary: true },
    { status: 'M', path: 'worktree-binary.dat' },
  ]);
  assert.deepEqual([staged.additions, staged.deletions], [1, 1]);
  const all = await service.preview({ cwd, scope: 'all' });
  assert.deepEqual(all.files, [
    { status: 'A', path: 'new-staged.dat' },
    { status: 'A', path: 'new-untracked.dat', binary: true },
    { status: 'M', path: 'staged-binary.dat' },
    { status: 'M', path: 'worktree-binary.dat', binary: true },
  ]);
  assert.deepEqual([all.additions, all.deletions], [2, 1]);
  assert.equal((await git('write-tree')).stdout, indexTree, 'preview does not alter the real index');
});

test('staged commit preview preserves tabs and newlines in text and binary paths', async t => {
  const { root, git } = await repository(t), cwd = join(root, 'src'); await mkdir(cwd);
  // Populate Git directly: Windows cannot create these names in the working tree.
  await git('config', 'core.protectNTFS', 'false');
  const blob = async input => (await runFeatureProcess('git', ['-C', root, 'hash-object', '-w', '--stdin'], { input })).stdout.trim();
  const binary = await blob(Buffer.from([0, 1, 2])), text = await blob('first\nsecond\n');
  const entries = [
    { path: 'tab\tbinary.dat', object: binary, binary: true },
    { path: 'line\nbinary.dat', object: binary, binary: true },
    { path: 'tab\ttext.txt', object: text },
    { path: 'line\ntext.txt', object: text },
  ];
  await runFeatureProcess('git', ['-C', root, 'update-index', '-z', '--index-info'], {
    input: entries.map(entry => `100644 ${entry.object}\tsrc/${entry.path}\0`).join(''),
  });
  const indexTree = (await git('write-tree')).stdout;
  const service = new WorkspaceCommitService(() => cwd); t.after(() => service.dispose());
  const preview = await service.preview({ cwd, scope: 'stagedOnly' });
  assert.deepEqual(preview.files, entries.sort((a, b) => a.path < b.path ? -1 : 1).map(({ path, binary }) => ({ status: 'A', path, ...(binary ? { binary } : {}) })));
  assert.deepEqual([preview.additions, preview.deletions], [4, 0]);
  assert.equal((await git('write-tree')).stdout, indexTree);
});
for (const phase of ['GIT_AUTHOR_IDENT', 'pi-desktop commit']) test(`switching to another branch at the same commit during ${phase} cannot redirect a commit`, async t => {
  const { root, git } = await repository(t);
  await writeFile(join(root, 'file.txt'), 'base\n'); await git('add', '.'); await git('commit', '-qm', 'base');
  await git('branch', 'other');
  const base = (await git('rev-parse', 'HEAD')).stdout;
  await writeFile(join(root, 'file.txt'), 'pending\n'); await git('add', '.');
  const service = new WorkspaceCommitService(() => root, async (file, args, options) => {
    // Both branches share a tree. A ref-only switch does not rewrite the index.
    if (args.includes(phase)) await git('symbolic-ref', 'HEAD', 'refs/heads/other');
    return runFeatureProcess(file, args, options);
  });
  t.after(() => service.dispose());
  const preview = await service.preview({ cwd: root, scope: 'stagedOnly' });
  await assert.rejects(service.commit({ id: preview.id, message: 'for main only' }), /已改变|已切换/);
  assert.equal((await git('symbolic-ref', '--short', 'HEAD')).stdout.trim(), 'other');
  assert.equal((await git('rev-parse', 'other')).stdout, base);
  assert.equal((await git('rev-parse', 'main')).stdout, base);
  assert.equal((await git('show', ':file.txt')).stdout, 'pending\n');
});

test('failed index publication rolls back HEAD and leaves the original staged tree', async t => {
  const { root, git } = await repository(t); await writeFile(join(root, 'a'), 'one'); await git('add', '.'); await git('commit', '-qm', 'base'); const head = (await git('rev-parse', 'HEAD')).stdout;
  await writeFile(join(root, 'a'), 'two'); await git('add', 'a'); const indexTree = (await git('write-tree')).stdout;
  let fail = false;
  const run = async (file, args, options) => { const result = await runFeatureProcess(file, args, options); if (fail && args.includes('update-ref') && args.includes('pi-desktop commit')) await rm(join(root, '.git/index.lock')); return result; };
  const service = new WorkspaceCommitService(() => root, run); const preview = await service.preview({ cwd: root, scope: 'stagedOnly' }); fail = true;
  t.after(() => service.dispose());
  await assert.rejects(service.commit({ id: preview.id, message: 'fail publication' }));
  assert.equal((await git('rev-parse', 'HEAD')).stdout, head); assert.equal((await git('write-tree')).stdout, indexTree);
});
test('managed worktrees isolate same paths, survive service restart, and reject duplicate branch mapping', async t => {
  const { root, git } = await repository(t); await writeFile(join(root, 'file.txt'), 'base'); await git('add', '.'); await git('commit', '-qm', 'base');
  const data = join(root, '.git', 'desktop-data'); let cwd = root; const service = new WorktreeDeliveryService(() => cwd, data);
  const a = await service.createWorktree({ cwd, ref: 'HEAD', branch: 'codex/a' }), b = await service.createWorktree({ cwd, ref: 'HEAD', branch: 'codex/b' });
  await writeFile(join(a.cwd, 'file.txt'), 'A'); await writeFile(join(b.cwd, 'file.txt'), 'B'); assert.equal(await readFile(join(root, 'file.txt'), 'utf8'), 'base');
  cwd = a.cwd; await service.bindWorktree({ id: a.id, sessionPath: join(root, 'session-a.jsonl') });
  assert.equal((await new WorktreeDeliveryService(() => cwd, data).listWorktrees()).find(item => item.id === a.id).sessionPath, join(root, 'session-a.jsonl'));
  cwd = root; await assert.rejects(service.createWorktree({ cwd, ref: 'HEAD', branch: 'codex/a' })); assert.equal((await service.listWorktrees()).length, 2);
});
test('worktree delivery keeps the approved commit and destination when Git state changes at launch', async t => {
  const { root, git } = await repository(t);
  const approved = join(root, '.git', 'approved.git'), other = join(root, '.git', 'other.git');
  for (const path of [approved, other]) await git('init', '--bare', path);
  await git('commit', '--allow-empty', '-qm', 'approved');
  await git('remote', 'add', 'origin', approved);
  await git('tag', '-a', 'local-only', '-m', 'not part of this delivery');
  await git('config', 'push.followTags', 'true');
  const run = async (file, args, options) => {
    if (file === 'gh') return { stdout: '', stderr: '' };
    if (args.includes('push')) {
      await git('switch', '-qc', 'other');
      await git('commit', '--allow-empty', '-qm', 'not approved');
      await git('remote', 'set-url', '--push', 'origin', other);
    }
    return runFeatureProcess(file, args, options);
  };
  const service = new WorktreeDeliveryService(() => root, join(root, '.git', 'desktop-data'), run);
  const preview = await service.deliveryPreview(root);
  const result = await service.push({ id: preview.id, remote: 'origin' });
  assert.equal(result.head, preview.head);
  assert.equal(result.upstreamWarning, undefined);
  const refs = async path => (await git('-C', path, 'for-each-ref', '--format=%(refname) %(objectname)')).stdout.trim();
  assert.equal(await refs(other), '');
  assert.equal(await refs(approved), `refs/heads/main ${preview.head}`);
  assert.equal((await git('rev-parse', '--abbrev-ref', 'main@{upstream}')).stdout.trim(), 'origin/main');
  await assert.rejects(git('config', '--get', 'branch.other.remote'));
});

test('worktree delivery warns on a local tracking failure after publishing the branch with a same-name tag', async t => {
  const { root, git } = await repository(t);
  await git('commit', '--allow-empty', '-qm', 'approved');
  await git('tag', 'main');
  const remote = join(root, '.git', 'remote.git');
  await git('init', '--bare', remote);
  await git('remote', 'add', 'origin', remote);
  const service = new WorktreeDeliveryService(() => root, join(root, '.git', 'desktop-data'));
  const preview = await service.deliveryPreview(root);
  assert.equal(preview.branch, 'main');
  const lock = join(root, '.git', 'config.lock');
  await writeFile(lock, 'fixture', { flag: 'wx' });
  const result = await service.push({ id: preview.id, remote: 'origin' }).finally(() => rm(lock));
  assert.ok(result.upstreamWarning);
  assert.equal((await git('-C', remote, 'rev-parse', 'refs/heads/main')).stdout.trim(), preview.head);
  assert.equal((await git('-C', remote, 'for-each-ref', '--format=%(refname)')).stdout.trim(), 'refs/heads/main');
});

test('worktree delivery refuses a second push URL and keeps URL parameters out of previews and errors', async t => {
  const { root, git } = await repository(t);
  await git('commit', '--allow-empty', '-qm', 'approved');
  const url = 'https://fixture-user:fixture-pass@example.invalid/review.git?token=fixture-query';
  await git('remote', 'add', 'origin', url);
  let attempts = 0;
  const run = async (file, args, options) => {
    if (file === 'gh') return { stdout: '', stderr: '' };
    if (args.includes('push')) { attempts++; throw new Error(`failed to push to '${url}'`); }
    return runFeatureProcess(file, args, options);
  };
  const service = new WorktreeDeliveryService(() => root, join(root, '.git', 'desktop-data'), run);
  const preview = await service.deliveryPreview(root);
  assert.equal(preview.remotes[0].url, 'https://example.invalid/review.git');
  await assert.rejects(service.push({ id: preview.id, remote: 'origin' }), error => {
    assert.match(error.message, /example\.invalid/);
    assert.doesNotMatch(error.message, /fixture-/);
    return true;
  });
  await git('remote', 'set-url', '--add', '--push', 'origin', url);
  await git('remote', 'set-url', '--add', '--push', 'origin', 'https://example.invalid/other.git');
  await assert.rejects(service.push({ id: preview.id, remote: 'origin' }), /多个推送地址|远端已变化/);
  assert.equal(attempts, 1);
});

test('draft PR checks the published branch at the push destination and matches the requested base', async t => {
  const { root, git } = await repository(t);
  await git('commit', '--allow-empty', '-qm', 'approved');
  const url = 'https://github.com/example/fork.git';
  await git('remote', 'add', 'origin', 'https://github.com/example/upstream.git');
  await git('remote', 'set-url', '--push', 'origin', url);
  const calls = [];
  const run = async (file, args, options) => {
    if (args.includes('ls-remote')) {
      calls.push(args);
      return { stdout: `${preview.head}\trefs/heads/main\n`, stderr: '' };
    }
    if (file === 'gh') {
      if (args.includes('list')) calls.push(args);
      return { stdout: JSON.stringify([{ url: 'https://github.com/example/fork/pull/9' }]), stderr: '' };
    }
    return runFeatureProcess(file, args, options);
  };
  const service = new WorktreeDeliveryService(() => root, join(root, '.git', 'desktop-data'), run);
  const preview = await service.deliveryPreview(root);
  await service.draftPr({ id: preview.id, remote: 'origin', base: 'release', title: 'Review', body: '' });
  assert.equal(calls[0].at(-2), url);
  assert.equal(calls[1][calls[1].indexOf('--base') + 1], 'release');
});

test('push uses normal refspec and draft PR reuses existing link without a remote write', async t => {
  const { root, git } = await repository(t); await writeFile(join(root, 'file.txt'), 'base'); await git('add', '.'); await git('commit', '-qm', 'base');
  const head = (await git('rev-parse', 'HEAD')).stdout.trim(); await git('remote', 'add', 'origin', 'https://github.com/example/review.git');
  const calls = []; const run = async (file, args, options) => { calls.push({ file, args }); if (file === 'gh') return { stdout: args[0] === '--version' ? 'gh version mock' : JSON.stringify([{ url: 'https://github.com/example/review/pull/17' }]), stderr: '' }; if (args.includes('push')) return { stdout: '', stderr: '' }; if (args.includes('ls-remote')) return { stdout: `${head}\trefs/heads/main\n`, stderr: '' }; return runFeatureProcess(file, args, options); };
  const service = new WorktreeDeliveryService(() => root, join(root, '.git', 'desktop-data'), run), preview = await service.deliveryPreview(root);
  await service.push({ id: preview.id, remote: 'origin' });
  const push = calls.find(call => call.args.includes('push')); assert(push.args.includes(`${head}:refs/heads/main`)); assert(!push.args.some(arg => arg.includes('force')));
  assert.equal((await git('config', 'branch.main.remote')).stdout.trim(), 'origin');
  assert.equal((await git('config', 'branch.main.merge')).stdout.trim(), 'refs/heads/main');
  const result = await service.draftPr({ id: preview.id, remote: 'origin', base: 'main', title: 'Review', body: 'Body' }); assert.equal(result.existing, true); assert.equal(result.url, 'https://github.com/example/review/pull/17'); assert(!calls.some(call => call.file === 'gh' && call.args.includes('create')));
  await git('checkout', '--detach'); await assert.rejects(service.deliveryPreview(root), /Detached HEAD/);
});

test('a branch change invalidates a commit preview, while an approved commit still lands in its own project after a switch', async t => {
  const { root, git } = await repository(t); await writeFile(join(root, 'a'), 'base'); await git('add', '.'); await git('commit', '-qm', 'base'); await writeFile(join(root, 'a'), 'next');
  let cwd = root; const service = new WorkspaceCommitService(() => cwd); t.after(() => service.dispose()); const preview = await service.preview({ cwd, scope: 'all' });
  await git('switch', '-c', 'codex/other'); await assert.rejects(service.commit({ id: preview.id, message: 'wrong branch' }), /已改变/);
  const fresh = await service.preview({ cwd, scope: 'all' }); cwd = join(root, 'other');
  await assert.rejects(service.preview({ cwd: root, scope: 'all' }), /工作区或提交范围无效/, 'only the open workspace can be previewed');
  assert.equal((await git('log', '-1', '--format=%s')).stdout.trim(), 'base');
  await service.commit({ id: fresh.id, message: 'approved before switching' });
  assert.equal((await git('log', '-1', '--format=%s')).stdout.trim(), 'approved before switching');
});

test('draft PR preserves exact multiline body, persists URL and rejects remote changes or failed pushes', async t => {
  const { root, git } = await repository(t); await writeFile(join(root, 'a'), 'base'); await git('add', '.'); await git('commit', '-qm', 'base'); await git('remote', 'add', 'origin', 'https://github.com/example/review.git'); const head = (await git('rev-parse', 'HEAD')).stdout.trim();
  let bodyPath, receivedBody, creates = 0, pushes = 0;
  const run = async (file, args, options) => {
    if (file === 'gh') {
      if (args[0] === '--version') return { stdout: 'gh mock', stderr: '' };
      if (args.includes('list')) return { stdout: '[]', stderr: '' };
      creates++; assert(args.includes('--draft')); bodyPath = args[args.indexOf('--body-file') + 1]; receivedBody = await readFile(bodyPath, 'utf8'); return { stdout: 'https://github.com/example/review/pull/18\n', stderr: '' };
    }
    if (args.includes('push')) { pushes++; throw new Error('mock permission denied'); }
    if (args.includes('ls-remote')) return { stdout: `${head}\trefs/heads/main\n`, stderr: '' };
    return runFeatureProcess(file, args, options);
  };
  const data = join(root, '.git', 'desktop-data'), service = new WorktreeDeliveryService(() => root, data, run), preview = await service.deliveryPreview(root), body = 'Exact first line\n\n`literal` and $(not a command)\n中文正文';
  await assert.rejects(service.push({ id: preview.id, remote: 'origin' }), /permission denied/); assert.equal(pushes, 1);
  const result = await service.draftPr({ id: preview.id, remote: 'origin', base: 'main', title: 'Approved title', body }); assert.equal(receivedBody, body); assert.equal(creates, 1); assert.equal(result.existing, false); await assert.rejects(readFile(bodyPath), { code: 'ENOENT' });
  const restarted = new WorktreeDeliveryService(() => root, data, run); assert.equal((await restarted.deliveryPreview(root)).savedPr, result.url);
  await git('remote', 'set-url', 'origin', 'https://github.com/other/review.git'); await assert.rejects(service.push({ id: preview.id, remote: 'origin' }), /远端已变化/); assert.equal(pushes, 1); assert.equal((await restarted.deliveryPreview(root)).savedPr, undefined);
});
test('commits without a Git identity fail early with setup instructions and leave the index untouched', async t => {
  const { root, git } = await repository(t);
  await git('config', '--unset', 'user.name'); await git('config', '--unset', 'user.email'); await git('config', 'user.useConfigOnly', 'true');
  const saved = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL, EMAIL: process.env.EMAIL };
  process.env.GIT_CONFIG_GLOBAL = join(root, 'no-global-config');
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) delete process.env[key];
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  await writeFile(join(root, 'a.txt'), 'a\n');
  const service = new WorkspaceCommitService(() => root); t.after(() => service.dispose());
  const preview = await service.preview({ cwd: root, scope: 'all' });
  await assert.rejects(service.commit({ id: preview.id, message: 'no identity' }), /尚未配置 Git 提交身份/);
  await assert.rejects(git('rev-parse', '--verify', 'HEAD'));
  assert.equal((await git('status', '--porcelain')).stdout, '?? a.txt\n');
});

test('soleCodeWorkspaceFile prefers a single saved workspace file and ignores ambiguity', async t => {
  const { soleCodeWorkspaceFile } = await import('../packages/desktop/src/main/workbenchService.ts');
  const root = await mkdtemp(join(tmpdir(), 'pi-workspace-file-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(await soleCodeWorkspaceFile(root), null, 'no workspace file falls back to the folder');
  await writeFile(join(root, 'project.code-workspace'), '{"folders":[]}');
  await mkdir(join(root, 'nested'));
  assert.equal(await soleCodeWorkspaceFile(root), join(root, 'project.code-workspace'));
  await writeFile(join(root, 'other.code-workspace'), '{"folders":[]}');
  assert.equal(await soleCodeWorkspaceFile(root), null, 'two candidates are ambiguous');
  await writeFile(join(root, 'nested/inner.code-workspace'), '{"folders":[]}');
  assert.equal(await soleCodeWorkspaceFile(root), null, 'search does not descend into subfolders');
  await writeFile(join(root, 'notes.code-workspace-backup'), 'x');
  assert.equal(await soleCodeWorkspaceFile(root), null, 'suffixes that merely contain the extension do not count');
});

test('switching projects during a commit, delivery or worktree creation does not abort it', async t => {
  const { root, git } = await repository(t); await writeFile(join(root, 'a'), 'base'); await git('add', '.'); await git('commit', '-qm', 'base'); await git('remote', 'add', 'origin', 'https://github.com/example/review.git');
  let cwd = root; const pushed = [];
  const switching = async (file, args, options) => {
    cwd = join(root, 'elsewhere'); // Every Git call finds the user in another project already.
    if (args.includes('push')) { pushed.push(args); return { stdout: '', stderr: '' }; }
    if (file === 'gh') return { stdout: '', stderr: '' };
    return runFeatureProcess(file, args, options);
  };
  await writeFile(join(root, 'a'), 'next');
  const commits = new WorkspaceCommitService(() => cwd, switching); t.after(() => commits.dispose());
  const preview = await commits.preview({ cwd: root, scope: 'all' });
  await commits.commit({ id: preview.id, message: 'while switching' });
  assert.equal((await git('log', '-1', '--format=%s')).stdout.trim(), 'while switching');

  const delivery = new WorktreeDeliveryService(() => cwd, join(root, '.git', 'desktop-data'), switching);
  await assert.rejects(delivery.deliveryPreview(root), /工作区已切换/);
  await assert.rejects(delivery.createWorktree({ cwd: root, ref: 'HEAD', branch: 'codex/none' }), /无效/);
  cwd = root; const approved = await delivery.deliveryPreview(root);
  await delivery.push({ id: approved.id, remote: 'origin' });
  assert.equal(pushed.length, 1); assert.equal(pushed[0][pushed[0].indexOf('-C') + 1], root);
  cwd = root; assert.equal((await delivery.createWorktree({ cwd: root, ref: 'HEAD', branch: 'codex/kept' })).branch, 'codex/kept');
});

test('commit honours system Git config, so unchanged CRLF files stay out of it', async t => {
  const { root, git } = await repository(t), previous = process.env.GIT_CONFIG_SYSTEM;
  await writeFile(join(root, 'changed.txt'), 'a\n'); await writeFile(join(root, 'same.txt'), 'x\ny\n'); await git('add', '.'); await git('commit', '-qm', 'base');
  // Git for Windows keeps core.autocrlf in its system file; use a stand-in instead of this machine's.
  const system = join(root, '.git', 'system-config'); await writeFile(system, '[core]\n\tautocrlf = true\n');
  process.env.GIT_CONFIG_SYSTEM = system;
  t.after(() => { if (previous === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = previous; });
  await writeFile(join(root, 'changed.txt'), 'b\r\n'); await writeFile(join(root, 'same.txt'), 'x\r\ny\r\n');
  const service = new WorkspaceCommitService(() => root); t.after(() => service.dispose());
  const preview = await service.preview({ cwd: root, scope: 'all' });
  assert.deepEqual(preview.files, [{ status: 'M', path: 'changed.txt' }]);
  await service.commit({ id: preview.id, message: 'change' });
  assert.equal((await git('show', 'HEAD:changed.txt')).stdout, 'b\n'); assert.equal((await git('show', 'HEAD:same.txt')).stdout, 'x\ny\n');
});

for (const [flag, letter] of [['--skip-worktree', 'S'], ['--assume-unchanged', 'h']]) {
  test(`commit leaves ${flag} files alone and keeps them flagged`, async t => {
    const { root, git } = await repository(t); await mkdir(join(root, 'local'));
    for (const name of ['app.txt', 'secret.txt', 'gone.txt', 'local/only.txt']) await writeFile(join(root, name), 'base\n');
    await git('add', '.'); await git('commit', '-qm', 'base');
    await writeFile(join(root, 'secret.txt'), 'staged\n'); await git('add', 'secret.txt');
    await git('update-index', flag, 'secret.txt', 'gone.txt', 'local/only.txt');
    await writeFile(join(root, 'app.txt'), 'public\n'); for (const name of ['secret.txt', 'local/only.txt']) await writeFile(join(root, name), 'private\n');
    await rm(join(root, 'gone.txt'));
    const flags = async () => (await git('ls-files', '-v')).stdout.trim().split('\n').filter(line => line.startsWith(`${letter} `)).map(line => line.slice(2));
    let cwd = root; const service = new WorkspaceCommitService(() => cwd); t.after(() => service.dispose());
    const preview = await service.preview({ cwd, scope: 'all' });
    assert.deepEqual(preview.files.map(file => file.path), ['app.txt', 'secret.txt']); assert.doesNotMatch(preview.context, /private/);
    await service.commit({ id: preview.id, message: 'all' });
    assert.equal((await git('show', 'HEAD:secret.txt')).stdout, 'staged\n', 'only what was staged before the flag is committed');
    assert.equal((await git('show', 'HEAD:gone.txt')).stdout, 'base\n');
    assert.deepEqual(await flags(), ['gone.txt', 'local/only.txt', 'secret.txt']);
    assert.equal((await git('status', '--porcelain')).stdout, '');
    // A directory holding nothing but flagged files is simply clean.
    cwd = join(root, 'local'); assert.deepEqual((await service.preview({ cwd, scope: 'all' })).files, []); cwd = root;
    await writeFile(join(root, 'app.txt'), 'again\n'); await git('add', 'app.txt');
    const staged = await service.preview({ cwd, scope: 'stagedOnly' }); assert.deepEqual(staged.files.map(file => file.path), ['app.txt']);
    await service.commit({ id: staged.id, message: 'staged' });
    assert.deepEqual(await flags(), ['gone.txt', 'local/only.txt', 'secret.txt']);
    assert.equal(await readFile(join(root, 'secret.txt'), 'utf8'), 'private\n');
  });
}

test('commit in a sparse checkout neither deletes nor restores files outside it', async t => {
  const { root, git } = await repository(t); await mkdir(join(root, 'in')); await mkdir(join(root, 'out'));
  for (const name of ['in/a.txt', 'out/b.txt']) await writeFile(join(root, name), 'base\n');
  await git('add', '.'); await git('commit', '-qm', 'base'); await git('sparse-checkout', 'set', 'in');
  await writeFile(join(root, 'in/a.txt'), 'new\n');
  const service = new WorkspaceCommitService(() => root); t.after(() => service.dispose());
  const preview = await service.preview({ cwd: root, scope: 'all' }); assert.deepEqual(preview.files, [{ status: 'M', path: 'in/a.txt' }]);
  await service.commit({ id: preview.id, message: 'sparse' });
  assert.equal((await git('status', '--porcelain')).stdout, ''); assert.equal((await git('show', 'HEAD:out/b.txt')).stdout, 'base\n');
});
