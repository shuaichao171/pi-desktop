import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { WorkbenchService } from '../packages/desktop/src/main/workbenchService.ts';

function fixture(t) {
  const base = realpathSync.native(tmpdir()), root = mkdtempSync(join(base, 'pi-desktop-approved-push-'));
  const work = join(root, 'work'), remote = join(root, 'remote.git');
  const gitAt = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const git = (...args) => gitAt(work, ...args), remoteGit = (...args) => gitAt(remote, ...args);
  mkdirSync(work); git('init', '-q', '-b', 'main');
  git('config', 'push.default', 'simple');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  writeFileSync(join(work, 'a.txt'), 'initial\n'); git('add', '.'); git('commit', '-qm', 'initial');
  git('remote', 'add', 'origin', remote);
  let cwd = work;
  const service = new WorkbenchService(() => cwd, () => {});
  t.after(async () => {
    await service.dispose();
    const target = realpathSync.native(root), rel = relative(base, target);
    if (!rel.startsWith('pi-desktop-approved-push-') || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Unsafe temporary path');
    rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const head = git('rev-parse', 'HEAD');
  const expected = { cwd: work, branch: 'main', head: head.slice(0, 12) };
  return { root, work, remote, git, remoteGit, service, head, expected, setCwd: value => { cwd = value; } };
}

test('approved push retries reject a changed workspace, branch or commit before publishing', async t => {
  const f = fixture(t);
  // A failed publication must not turn a retry into approval of a different branch.
  f.git('remote', 'set-url', 'origin', join(f.root, 'missing.git'));
  await assert.rejects(f.service.gitSync('push', f.expected), /推送失败/);
  f.git('remote', 'set-url', 'origin', f.remote);
  f.git('switch', '-qc', 'other');
  await assert.rejects(f.service.gitSync('push', f.expected), /分支或提交已变化/);
  f.git('switch', '-q', 'main');
  writeFileSync(join(f.work, 'a.txt'), 'advanced\n'); f.git('commit', '-qam', 'advanced');
  await assert.rejects(f.service.gitSync('push', f.expected), /分支或提交已变化/);
  f.setCwd(f.root);
  await assert.rejects(f.service.gitSync('push', f.expected), /工作区或推送预览已变化/);
  f.setCwd(f.work);
  await assert.rejects(f.service.gitSync('push', { ...f.expected, head: 'deadbeefdead' }), /分支或提交已变化/);
  f.git('switch', '--detach', '-q', f.head);
  await assert.rejects(f.service.gitSync('push', f.expected), /分支或提交已变化/);
  assert.equal(f.remoteGit('for-each-ref', '--format=%(refname)'), '', 'every refused retry leaves the bare remote unchanged');
});

test('approved abbreviated commits push once and configure tracking on their original branch', async t => {
  const f = fixture(t);
  await f.service.gitSync('push', f.expected);
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/main'), f.head);
  assert.equal(f.git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/main');
  await f.service.gitSync('push', f.expected);
  assert.equal(f.remoteGit('for-each-ref', '--format=%(refname)'), 'refs/heads/main');
  for (const invalid of [null, {}, [], { ...f.expected, head: 'HEAD' }, { ...f.expected, head: '--all' }, { ...f.expected, branch: '' }]) {
    await assert.rejects(f.service.gitSync('push', invalid), /工作区或推送预览已变化/);
  }
  await assert.rejects(f.service.gitSync('pull', f.expected), /工作区或推送预览已变化/);
});

test('a checkout and branch advancement after approval cannot change the pushed SHA or destination', async t => {
  const f = fixture(t);
  f.git('switch', '-qc', 'other');
  writeFileSync(join(f.work, 'a.txt'), 'other branch\n'); f.git('commit', '-qam', 'other branch');
  const otherHead = f.git('rev-parse', 'HEAD');
  f.git('switch', '-q', 'main');
  const approve = f.service.gitApprovedPush.bind(f.service);
  f.service.gitApprovedPush = async (...args) => {
    const approved = await approve(...args);
    // Reproduce an external Git operation between validation and process launch.
    f.git('switch', '-q', 'other'); f.git('update-ref', 'refs/heads/main', otherHead);
    return approved;
  };
  await f.service.gitSync('push', f.expected);
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/main'), f.head, 'the complete approved SHA is independent of both HEAD and its original local branch ref');
  assert.equal(f.remoteGit('for-each-ref', '--format=%(refname)'), 'refs/heads/main');
  assert.equal(f.git('branch', '--show-current'), 'other');
  assert.equal(f.git('config', 'branch.main.remote'), 'origin');
  assert.equal(f.git('config', 'branch.main.merge'), 'refs/heads/main');
  assert.throws(() => f.git('config', '--get', 'branch.other.remote'), 'the branch selected by an external checkout does not gain tracking');
});

test('approved pushes honor upstream mode and reject a differently named simple destination', async t => {
  const f = fixture(t);
  f.git('push', '-q', 'origin', 'HEAD:refs/heads/release');
  f.git('branch', '--set-upstream-to=origin/release', 'main');
  writeFileSync(join(f.work, 'a.txt'), 'approved\n'); f.git('commit', '-qam', 'approved');
  const head = f.git('rev-parse', 'HEAD');
  await assert.rejects(f.service.gitSync('push', { ...f.expected, head }), /推送配置无法限定/);
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/release'), f.head);
  f.git('config', 'push.default', 'upstream');
  await f.service.gitSync('push', { ...f.expected, head });
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/release'), head);
  assert.equal(f.git('config', 'branch.main.merge'), 'refs/heads/release');
});

test('upstream push modes can publish a new branch and establish its tracking target', async t => {
  for (const mode of ['upstream', 'tracking']) {
    await t.test(mode, async t => {
      const f = fixture(t);
      f.git('config', 'push.default', mode);
      await f.service.gitSync('push', f.expected);
      assert.equal(f.remoteGit('rev-parse', 'refs/heads/main'), f.head);
      assert.equal(f.git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/main');
      await f.service.gitSync('push', f.expected);
      assert.equal(f.remoteGit('for-each-ref', '--format=%(refname)'), 'refs/heads/main');
    });
  }
});

test('matching push mode is narrowed to the approved same-name branch, not its differently named upstream', async t => {
  const f = fixture(t);
  f.git('push', '-q', 'origin', 'HEAD:refs/heads/main', 'HEAD:refs/heads/release');
  f.git('branch', '--set-upstream-to=origin/release', 'main');
  f.git('branch', 'unrelated'); f.git('push', '-q', 'origin', 'unrelated');
  f.git('switch', '-q', 'unrelated');
  writeFileSync(join(f.work, 'a.txt'), 'unrelated\n'); f.git('commit', '-qam', 'unrelated');
  f.git('switch', '-q', 'main');
  writeFileSync(join(f.work, 'a.txt'), 'approved\n'); f.git('commit', '-qam', 'approved');
  const head = f.git('rev-parse', 'HEAD');
  f.git('config', 'push.default', 'matching');
  await f.service.gitSync('push', { ...f.expected, head });
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/main'), head);
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/release'), f.head);
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/unrelated'), f.head, 'unapproved branches are not included by push.default=matching');
  assert.equal(f.git('config', 'branch.main.merge'), 'refs/heads/release');
});

test('triangular pushes honor remote.pushDefault and the higher-priority branch pushRemote', async t => {
  const f = fixture(t), fork = join(f.root, 'fork.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', fork]);
  f.git('remote', 'add', 'fork', fork);
  const forkRef = ref => execFileSync('git', ['-C', fork, 'rev-parse', ref], { encoding: 'utf8' }).trim();
  await f.service.gitSync('push', f.expected);
  f.git('config', 'remote.pushDefault', 'fork');
  writeFileSync(join(f.work, 'a.txt'), 'fork change\n'); f.git('commit', '-qam', 'fork change');
  const forkHead = f.git('rev-parse', 'HEAD');
  await f.service.gitSync('push', { ...f.expected, head: forkHead });
  assert.equal(forkRef('refs/heads/main'), forkHead);
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/main'), f.head, 'the pull upstream must not receive a fork push');
  assert.equal(f.git('config', 'branch.main.remote'), 'origin', 'triangular publishing preserves the pull upstream');
  f.git('config', 'branch.main.pushRemote', 'origin');
  writeFileSync(join(f.work, 'a.txt'), 'branch push remote\n'); f.git('commit', '-qam', 'branch push remote');
  const nextHead = f.git('rev-parse', 'HEAD');
  await f.service.gitSync('push', { ...f.expected, head: nextHead });
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/main'), nextHead);
  assert.equal(forkRef('refs/heads/main'), forkHead, 'branch.pushRemote overrides remote.pushDefault');
});

test('an explicit single branch refspec is honored and wider push configurations are refused', async t => {
  const f = fixture(t);
  f.git('config', 'remote.origin.push', 'refs/heads/main:refs/heads/published');
  await f.service.gitSync('push', f.expected);
  assert.equal(f.remoteGit('for-each-ref', '--format=%(refname)'), 'refs/heads/published');
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/published'), f.head);
  for (const specs of [
    ['refs/heads/main:refs/heads/published', 'refs/heads/other:refs/heads/other'],
    ['+refs/heads/main:refs/heads/published'], ['refs/heads/*:refs/heads/*'], [':'],
  ]) {
    f.git('config', '--unset-all', 'remote.origin.push');
    for (const spec of specs) f.git('config', '--add', 'remote.origin.push', spec);
    await assert.rejects(f.service.gitSync('push', f.expected), /推送配置无法限定/);
  }
  assert.equal(f.remoteGit('for-each-ref', '--format=%(refname)'), 'refs/heads/published');
});
