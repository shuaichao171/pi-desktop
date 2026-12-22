import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { WorkbenchService } from '../packages/desktop/src/main/workbenchService.ts';

async function fixture(t) {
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
  const expected = { cwd: work, branch: 'main', head: head.slice(0, 12), target: await service.gitPushTarget(work, 'main') };
  return { root, work, remote, git, remoteGit, service, head, expected, refreshTarget: async () => { expected.target = await service.gitPushTarget(work, 'main'); }, setCwd: value => { cwd = value; } };
}

test('approved push retries reject a changed branch or commit and unknown directories before publishing', async t => {
  const f = await fixture(t);
  // A failed publication must not turn a retry into approval of a different branch.
  f.git('remote', 'set-url', 'origin', join(f.root, 'missing.git'));
  await f.refreshTarget();
  await assert.rejects(f.service.gitSync('push', f.expected), /推送失败/);
  f.git('remote', 'set-url', 'origin', f.remote);
  f.git('switch', '-qc', 'other');
  await assert.rejects(f.service.gitSync('push', f.expected), /分支或提交已变化/);
  f.git('switch', '-q', 'main');
  writeFileSync(join(f.work, 'a.txt'), 'advanced\n'); f.git('commit', '-qam', 'advanced');
  await assert.rejects(f.service.gitSync('push', f.expected), /分支或提交已变化/);
  f.setCwd(f.root);
  await assert.rejects(f.service.gitSync('push', f.expected), /分支或提交已变化/);
  await assert.rejects(f.service.gitSync('push', { ...f.expected, cwd: f.remote }), /工作区或推送预览已变化/, 'a directory that was never previewed is refused');
  f.setCwd(f.work);
  await assert.rejects(f.service.gitSync('push', { ...f.expected, head: 'deadbeefdead' }), /分支或提交已变化/);
  f.git('switch', '--detach', '-q', f.head);
  await assert.rejects(f.service.gitSync('push', f.expected), /分支或提交已变化/);
  assert.equal(f.remoteGit('for-each-ref', '--format=%(refname)'), '', 'every refused retry leaves the bare remote unchanged');
});

test('approved abbreviated commits push once and configure tracking on their original branch', async t => {
  const f = await fixture(t);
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
  const f = await fixture(t);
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
  const f = await fixture(t);
  f.git('push', '-q', 'origin', 'HEAD:refs/heads/release');
  f.git('branch', '--set-upstream-to=origin/release', 'main');
  writeFileSync(join(f.work, 'a.txt'), 'approved\n'); f.git('commit', '-qam', 'approved');
  const head = f.git('rev-parse', 'HEAD');
  await assert.rejects(f.service.gitSync('push', { ...f.expected, head }), /推送配置无法限定/);
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/release'), f.head);
  f.git('config', 'push.default', 'upstream');
  await f.refreshTarget();
  await f.service.gitSync('push', { ...f.expected, head });
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/release'), head);
  assert.equal(f.git('config', 'branch.main.merge'), 'refs/heads/release');
});

test('upstream push modes can publish a new branch and establish its tracking target', async t => {
  for (const mode of ['upstream', 'tracking']) {
    await t.test(mode, async t => {
      const f = await fixture(t);
      f.git('config', 'push.default', mode);
      await f.service.gitSync('push', f.expected);
      assert.equal(f.remoteGit('rev-parse', 'refs/heads/main'), f.head);
      assert.equal(f.git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/main');
      await f.service.gitSync('push', f.expected);
      assert.equal(f.remoteGit('for-each-ref', '--format=%(refname)'), 'refs/heads/main');
    });
  }
});

test('workbench direct push refuses matching without changing remote refs or tracking', async t => {
  for (const upstream of ['release', 'main', null]) {
    await t.test(upstream ? `tracking origin/${upstream}` : 'without an upstream', async t => {
      const f = await fixture(t);
      f.git('push', '-q', 'origin', 'HEAD:refs/heads/release', 'HEAD:refs/heads/unrelated');
      if (upstream === 'main') f.git('push', '-q', 'origin', 'main');
      if (upstream) f.git('branch', `--set-upstream-to=origin/${upstream}`, 'main');
      writeFileSync(join(f.work, 'a.txt'), 'ready to push\n'); f.git('commit', '-qam', 'ready to push');
      f.git('branch', 'unrelated');
      f.git('config', 'push.default', 'matching');
      const refs = f.remoteGit('for-each-ref', '--format=%(refname) %(objectname)');
      const tracking = f.git('for-each-ref', '--format=%(upstream)', 'refs/heads/main');
      await assert.rejects(f.service.gitSync('push'), /push\.default=matching.*终端/);
      assert.equal(f.remoteGit('for-each-ref', '--format=%(refname) %(objectname)'), refs, 'neither creates the missing current branch nor partially updates matching branches');
      assert.equal(f.git('for-each-ref', '--format=%(upstream)', 'refs/heads/main'), tracking);
      assert.equal(f.git('config', 'push.default'), 'matching');
    });
  }
});

test('workbench direct push rechecks matching mode after resolving its initial destination', async t => {
  const f = await fixture(t);
  const destination = f.service.gitPushDestination.bind(f.service);
  let calls = 0;
  f.service.gitPushDestination = async (...args) => {
    const result = await destination(...args);
    if (++calls === 1) f.git('config', 'push.default', 'matching');
    return result;
  };
  await assert.rejects(f.service.gitSync('push'), /push\.default=matching.*终端/);
  assert.equal(f.remoteGit('for-each-ref', '--format=%(refname)'), '');
  assert.throws(() => f.git('config', '--get', 'branch.main.remote'), 'a rejected push does not establish an upstream');
});

test('an explicit single-branch refspec takes precedence over matching for workbench direct push', async t => {
  const f = await fixture(t);
  f.git('config', 'push.default', 'matching');
  f.git('config', 'remote.origin.push', 'refs/heads/main:refs/heads/published');
  assert.deepEqual(await f.service.gitSync('push'), { pushed: true });
  assert.equal(f.remoteGit('for-each-ref', '--format=%(refname)'), 'refs/heads/published');
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/published'), f.head);
  assert.equal(f.git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/published');
});

test('matching push mode is narrowed to the approved same-name branch, not its differently named upstream', async t => {
  const f = await fixture(t);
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
  const f = await fixture(t), fork = join(f.root, 'fork.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', fork]);
  f.git('remote', 'add', 'fork', fork);
  const forkRef = ref => execFileSync('git', ['-C', fork, 'rev-parse', ref], { encoding: 'utf8' }).trim();
  await f.service.gitSync('push', f.expected);
  f.git('config', 'remote.pushDefault', 'fork');
  writeFileSync(join(f.work, 'a.txt'), 'fork change\n'); f.git('commit', '-qam', 'fork change');
  const forkHead = f.git('rev-parse', 'HEAD');
  await f.refreshTarget();
  await f.service.gitSync('push', { ...f.expected, head: forkHead });
  assert.equal(forkRef('refs/heads/main'), forkHead);
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/main'), f.head, 'the pull upstream must not receive a fork push');
  assert.equal(f.git('config', 'branch.main.remote'), 'origin', 'triangular publishing preserves the pull upstream');
  f.git('config', 'branch.main.pushRemote', 'origin');
  writeFileSync(join(f.work, 'a.txt'), 'branch push remote\n'); f.git('commit', '-qam', 'branch push remote');
  const nextHead = f.git('rev-parse', 'HEAD');
  await f.refreshTarget();
  await f.service.gitSync('push', { ...f.expected, head: nextHead });
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/main'), nextHead);
  assert.equal(forkRef('refs/heads/main'), forkHead, 'branch.pushRemote overrides remote.pushDefault');
});

test('an explicit single branch refspec is honored and wider push configurations are refused', async t => {
  const f = await fixture(t);
  f.git('config', 'remote.origin.push', 'refs/heads/main:refs/heads/published');
  await f.refreshTarget();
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

for (const changed of ['url', 'pushurl', 'pushRemote', 'pushDefault', 'ref']) {
  test(`failed push retries reject changed ${changed} until the target is explicitly refreshed`, async t => {
    const f = await fixture(t), missing = join(f.root, 'missing.git');
    f.git('remote', 'set-url', 'origin', missing);
    await f.refreshTarget();
    const original = structuredClone(f.expected);
    await assert.rejects(f.service.gitSync('push', original), /推送失败/);
    if (changed === 'url') f.git('remote', 'set-url', 'origin', f.remote);
    if (changed === 'pushurl') f.git('remote', 'set-url', '--push', 'origin', f.remote);
    if (changed === 'pushRemote' || changed === 'pushDefault') {
      f.git('remote', 'add', 'publish', f.remote);
      f.git('config', changed === 'pushRemote' ? 'branch.main.pushRemote' : 'remote.pushDefault', 'publish');
    }
    if (changed === 'ref') {
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', missing]);
      f.git('config', 'remote.origin.push', 'HEAD:refs/heads/release');
    }
    await assert.rejects(f.service.gitSync('push', original), /推送远程地址或目标分支已变化/);
    assert.equal(f.remoteGit('for-each-ref', '--format=%(refname)'), '', 'rejection must precede any publication');
    await f.refreshTarget();
    const result = await f.service.gitSync('push', f.expected);
    assert.equal(result.pushed, true);
    const destination = changed === 'ref' ? missing : f.remote;
    assert.equal(execFileSync('git', ['-C', destination, 'rev-parse', f.expected.target.ref], { encoding: 'utf8' }).trim(), f.head);
  });
}

test('unchanged target retries succeed once the same destination becomes available', async t => {
  const f = await fixture(t), missing = join(f.root, 'later.git');
  f.git('remote', 'set-url', 'origin', missing);
  await f.refreshTarget();
  await assert.rejects(f.service.gitSync('push', f.expected), /推送失败/);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', missing]);
  assert.equal((await f.service.gitSync('push', f.expected)).pushed, true);
});

test('changing the remote URL after validation cannot redirect the launched Git process', async t => {
  const f = await fixture(t), other = join(f.root, 'other.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', other]);
  const approve = f.service.gitApprovedPush.bind(f.service);
  f.service.gitApprovedPush = async (...args) => {
    const approved = await approve(...args);
    f.git('remote', 'set-url', 'origin', other);
    f.git('remote', 'set-url', '--push', 'origin', other);
    return approved;
  };
  await f.service.gitSync('push', f.expected);
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/main'), f.head);
  assert.equal(execFileSync('git', ['-C', other, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).trim(), '');
});

test('multiple push URLs are refused and effective URL rewrites participate in approval', async t => {
  const f = await fixture(t);
  f.git('remote', 'set-url', '--add', '--push', 'origin', f.remote);
  f.git('remote', 'set-url', '--add', '--push', 'origin', join(f.root, 'second.git'));
  await assert.rejects(f.service.gitPushTarget(f.work, 'main'), /多个推送地址/);
  await assert.rejects(f.service.gitSync('push', f.expected), /多个推送地址/);
  f.git('config', '--unset-all', 'remote.origin.pushurl');
  f.git('config', `url.${f.remote}.pushInsteadOf`, 'test-publish:');
  f.git('remote', 'set-url', 'origin', 'test-publish:');
  assert.deepEqual(await f.service.gitPushTarget(f.work, 'main'), f.expected.target);
  f.git('config', '--unset-all', `url.${f.remote}.pushInsteadOf`);
  f.git('config', `url.${join(f.root, 'second.git')}.pushInsteadOf`, 'test-publish:');
  await assert.rejects(f.service.gitSync('push', f.expected), /推送远程地址或目标分支已变化/);
});

test('target preview redacts credentials while changes to them still invalidate approval', async t => {
  const f = await fixture(t);
  f.git('remote', 'set-url', 'origin', 'https://fixture-user:fixture-password@example.invalid/repo.git?token=fixture');
  const before = await f.service.gitPushTarget(f.work, 'main');
  assert.equal(before.url, 'https://example.invalid/repo.git');
  f.git('remote', 'set-url', 'origin', 'https://fixture-user:changed-password@example.invalid/repo.git?token=fixture');
  await assert.rejects(f.service.gitSync('push', { ...f.expected, target: before }), /推送远程地址或目标分支已变化/);
});

test('an effective address cannot be rewritten a second time by the execution overrides', async t => {
  const f = await fixture(t);
  f.git('remote', 'set-url', 'origin', 'review-alias:');
  f.git('config', 'url.file:///approved-fixture.git.insteadOf', 'review-alias:');
  f.git('config', 'url.file:///different-fixture.git.insteadOf', 'file:///approved-fixture.git');
  await f.refreshTarget();
  assert.equal(f.expected.target.url, 'file:///approved-fixture.git');
  await assert.rejects(f.service.gitSync('push', f.expected), /多重重写/);
  assert.equal(f.remoteGit('for-each-ref', '--format=%(refname)'), '');
});

test('push errors redact credential URLs in stderr and command-line fallback messages', () => {
  const url = 'https://fixture-user:fixture-password@example.invalid/repo.git?token=fixture-secret';
  for (const stderr of ['', `fatal: failed to push to '${url}'\ncredential URL https://fixture-user:fixture-password@example.invalid`]) {
    const error = Object.assign(new Error(`Command failed: git -c remote.origin.pushurl=${url} push origin`), { stderr });
    const detail = WorkbenchService.gitPushDetail(error, url);
    assert.ok(detail.includes('example.invalid'));
    assert.doesNotMatch(detail, /fixture-user|fixture-password|fixture-secret/);
  }
});

for (const approved of [true, false]) {
  test(`successful ${approved ? 'approved' : 'workbench'} first push reports local config failure separately`, async t => {
    const f = await fixture(t), lock = join(f.work, '.git', 'config.lock');
    writeFileSync(lock, 'fixture lock');
    let result;
    try { result = await f.service.gitSync('push', approved ? f.expected : undefined); }
    finally { unlinkSync(lock); }
    assert.equal(result.pushed, true);
    assert.ok(result.upstreamWarning);
    assert.equal(f.remoteGit('rev-parse', 'refs/heads/main'), f.head, 'network publication has completed despite local configuration failure');
  });
}

test('an approved push completes in its own project after the user switches away', async t => {
  const f = await fixture(t);
  const approve = f.service.gitApprovedPush.bind(f.service);
  f.service.gitApprovedPush = async (...args) => {
    const approved = await approve(...args);
    // The app resets workspace services whenever another project is activated.
    f.setCwd(f.root); await f.service.reset();
    return approved;
  };
  await f.service.gitSync('push', f.expected);
  assert.equal(f.remoteGit('rev-parse', 'refs/heads/main'), f.head);
  await f.service.gitSync('push', f.expected);
  await assert.rejects(f.service.gitPushTarget(f.work, 'main'), /工作区或分支已变化/);
});
