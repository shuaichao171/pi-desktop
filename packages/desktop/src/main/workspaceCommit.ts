import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CommitScope, WorkspaceCommitPreview } from '@pidesktop/shared/workbenchFeatures';
import { hashFeatureProcessStdout, runFeatureProcess, runFeatureProcessTruncated, safeGitEnv, type ProcessRunner } from './gitFeatureProcess.ts';
type Snapshot = { preview: WorkspaceCommitPreview; root: string; repository: string; directory: string; index: string; indexBytes: Buffer | null; tree: string; fingerprint: string };
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
/** Missing user.name / user.email becomes an actionable message instead of raw Git stderr. */
export function identityError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (/Please tell me who you are|empty ident|unable to auto-detect email|Author identity unknown|Committer identity unknown|no name was given/i.test(message)) {
    throw new Error('尚未配置 Git 提交身份。请在终端运行：git config --global user.name "你的名字" 与 git config --global user.email "you@example.com"，然后重试。');
  }
  throw error;
}
export class WorkspaceCommitService {
  private previews = new Map<string, Snapshot>(); private busy = false;
  private currentCwd: () => string; private run: ProcessRunner;
  constructor(currentCwd: () => string, run: ProcessRunner = runFeatureProcess) { this.currentCwd = currentCwd; this.run = run; }
  private git(root: string, args: string[], index?: string, input?: string | Buffer) {
    return this.run('git', ['-C', root, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', ...args], { env: safeGitEnv(index ? { GIT_INDEX_FILE: index } : {}), input });
  }
  private async readIndex(path: string) { return readFile(path).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; }); }
  private async branch(root: string): Promise<string | null> {
    return this.git(root, ['symbolic-ref', '--quiet', 'HEAD']).then(result => result.stdout.trim().replace(/^refs\/heads\//, ''), () => null);
  }
  /** Paths the user told Git to leave alone. Local edits to them never show in `git status`. */
  private async flaggedPaths(repository: string, prefix: string, index: string) {
    const records = (await this.git(repository, ['ls-files', '-v', '-z', '--', prefix || '.'], index)).stdout.split('\0').filter(Boolean);
    const paths = (test: RegExp) => records.filter(record => test.test(record)).map(record => record.slice(2));
    return { skipWorktree: paths(/^s /i), assumeUnchanged: paths(/^[a-z] /) };
  }
  private async snapshot(cwd: string, scope: CommitScope): Promise<Snapshot> {
    const root = await realpath(cwd), repository = (await this.git(root, ['rev-parse', '--show-toplevel'])).stdout.trim();
    const index = resolve(root, (await this.git(root, ['rev-parse', '--git-path', 'index'])).stdout.trim());
    const directory = await mkdtemp(join(tmpdir(), 'pi-commit-'));
    try {
      for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) { const path = resolve(root, (await this.git(root, ['rev-parse', '--git-path', name])).stdout.trim()); if (await readFile(path).then(() => true, () => false)) throw new Error('请先在 Git 中完成当前合并或挑选操作'); }
      const head = await this.git(root, ['rev-parse', '--verify', 'HEAD']).then(result => result.stdout.trim(), () => null);
      const branch = await this.branch(root);
      const prefix = relative(repository, root).split(sep).join('/');
      if (isAbsolute(prefix) || prefix === '..' || prefix.startsWith('../')) throw new Error('工作区不属于仓库');
      // A real index includes forced additions, cached removals and intent-to-add.
      // Let Git resolve their semantics before isolating a project subtree.
      const indexBytes = await this.readIndex(index), finalIndex = join(directory, 'final-index');
      if (indexBytes) await writeFile(finalIndex, indexBytes);
      else await this.git(repository, ['read-tree', '--empty'], finalIndex);
      if ((await this.git(repository, ['ls-files', '--unmerged', '-z'], finalIndex)).stdout) throw new Error('索引包含未解决的冲突');
      // write-tree omits intent-to-add entries. Materialize just those paths
      // before the fresh tree loses their tracked status. A later ignore rule
      // must not hide them or cause us to drop them from the published index.
      if (scope === 'all') {
        const intended = (await this.git(repository, ['diff', '--ita-invisible-in-index', '--diff-filter=A', '--no-renames',
          '--no-ext-diff', '--no-textconv', '--name-only', '-z', '--', prefix || '.'], finalIndex)).stdout;
        if (intended) await this.git(repository, ['add', '-u', '--pathspec-from-file=-', '--pathspec-file-nul'], finalIndex, intended);
      }
      const stagedTree = (await this.git(repository, ['write-tree'], finalIndex)).stdout.trim();
      const candidate = join(directory, 'candidate');
      if (prefix) {
        await this.git(repository, head ? ['read-tree', head] : ['read-tree', '--empty'], candidate);
        const entries = (await this.git(repository, ['ls-tree', '-r', '-z', stagedTree, '--', prefix])).stdout;
        await this.replaceEntries(repository, candidate, prefix, entries);
      } else await this.git(repository, ['read-tree', stagedTree], candidate);
      if (scope === 'all') {
        // A fresh read-tree forces a content check even for same-size, same-tick edits.
        const flags = await this.flaggedPaths(repository, prefix, finalIndex);
        const flagged = new Set([...flags.skipWorktree, ...flags.assumeUnchanged]);
        if (flagged.size) await this.git(repository, ['update-index', '--assume-unchanged', '-z', '--stdin'], candidate, `${[...flagged].join('\0')}\0`);
        await this.git(root, ['add', '-A', '--', '.'], candidate);
        const entries = (await this.git(repository, ['ls-files', '--stage', '-z', '--', prefix || '.'], candidate)).stdout;
        await this.replaceEntries(repository, finalIndex, prefix, entries);
        for (const [flag, paths] of [['--skip-worktree', flags.skipWorktree], ['--assume-unchanged', flags.assumeUnchanged]] as const) {
          if (paths.length) await this.git(repository, ['update-index', flag, '-z', '--stdin'], finalIndex, `${paths.join('\0')}\0`);
        }
      }
      const tree = (await this.git(repository, ['write-tree'], candidate)).stdout.trim();
      const base = head ?? (await this.git(repository, ['hash-object', '-w', '-t', 'tree', '--stdin'], undefined, '')).stdout.trim();
      const names = (await this.git(repository, ['diff-tree', '-r', '--no-renames', '--name-status', '-z', base, tree])).stdout.split('\0');
      const files: WorkspaceCommitPreview['files'] = [];
      for (let i = 0; i + 1 < names.length; i += 2) if (names[i] && names[i + 1]) files.push({ status: names[i]!, path: prefix ? names[i + 1]!.slice(prefix.length + 1) : names[i + 1]! });
      // Count the exact candidate tree, independent of the truncated model context.
      // NUL-delimited records also support paths containing tabs or newlines.
      const numstat = (await this.git(repository, ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base, tree])).stdout;
      let additions = 0, deletions = 0;
      const binaryPaths = new Set<string>();
      for (const record of numstat.split('\0')) {
        const counts = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(record);
        if (!counts) continue;
        if (counts[1] === '-' || counts[2] === '-') binaryPaths.add(prefix ? counts[3]!.slice(prefix.length + 1) : counts[3]!);
        else { additions += Number(counts[1]); deletions += Number(counts[2]); }
      }
      for (const file of files) if (binaryPaths.has(file.path)) file.binary = true;
      const PREVIEW_DIFF_CHARS = 64 * 1024;
      let fullDiff: string;
      let truncated: boolean;
      if (this.run === runFeatureProcess) {
        const diffResult = await runFeatureProcessTruncated('git', ['-C', repository, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', base, tree], { env: safeGitEnv(), maxBytes: PREVIEW_DIFF_CHARS * 4 + 4 });
        fullDiff = diffResult.stdout;
        truncated = diffResult.truncated || fullDiff.length > PREVIEW_DIFF_CHARS;
      } else {
        fullDiff = (await this.git(repository, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', base, tree])).stdout;
        truncated = fullDiff.length > PREVIEW_DIFF_CHARS;
      }
      const context = `# Commit scope: ${scope}\n${files.map(file => `${file.status} ${file.path}`).join('\n')}\n\n${fullDiff.slice(0, PREVIEW_DIFF_CHARS)}`;
      const worktreeDigest = this.run === runFeatureProcess
        ? await hashFeatureProcessStdout('git', ['-C', root, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', 'diff', '--binary', '--no-ext-diff', '--no-textconv', '--', '.'], { env: safeGitEnv() })
        : digest((await this.git(root, ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--', '.'])).stdout);
      const fingerprint = digest(JSON.stringify([head, branch, tree, indexBytes && digest(indexBytes), worktreeDigest]));
      return { root, repository, directory, index, indexBytes, tree, fingerprint, preview: { id: randomUUID(), cwd, scope, branch, head, files, additions, deletions, context, truncated, createdAt: new Date().toISOString() } };
    } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  }
  private async replaceEntries(repository: string, index: string, prefix: string, entries: string) {
    const paths = (await this.git(repository, ['ls-files', '-z', '--', prefix || '.'], index)).stdout;
    if (paths) await this.git(repository, ['update-index', '--force-remove', '-z', '--stdin'], index, paths);
    if (entries) await this.git(repository, ['update-index', '-z', '--index-info'], index, entries);
  }
  /** Only the open workspace can be previewed. An approved preview then belongs to its own
   *  directory, so its commit may finish after the user has moved on to another project. */
  async preview(request: { cwd: string; scope: CommitScope }): Promise<WorkspaceCommitPreview> {
    if (typeof request.cwd !== 'string' || request.cwd !== this.currentCwd() || !['all', 'stagedOnly'].includes(request.scope)) throw new Error('工作区或提交范围无效');
    const snapshot = await this.snapshot(request.cwd, request.scope);
    for (const [id, previous] of this.previews) if (Date.now() - Date.parse(previous.preview.createdAt) > 600_000 || this.previews.size >= 8) { this.previews.delete(id); await rm(previous.directory, { recursive: true, force: true }); }
    this.previews.set(snapshot.preview.id, snapshot); return structuredClone(snapshot.preview);
  }
  async commit(request: { id: string; message: string }): Promise<string> {
    if (this.busy) throw new Error('提交正在进行');
    if (!request || typeof request.id !== 'string') throw new Error('提交预览无效');
    const saved = this.previews.get(request.id);
    if (!saved || Date.now() - Date.parse(saved.preview.createdAt) > 600_000) throw new Error('提交预览已过期，请刷新');
    if (typeof request.message !== 'string' || !request.message.trim() || request.message.length > 4000 || request.message.includes('\0')) throw new Error('提交说明无效');
    const target = saved.preview.branch ? `refs/heads/${saved.preview.branch}` : 'HEAD';
    this.busy = true; let current: Snapshot | undefined; let indexLock: Awaited<ReturnType<typeof open>> | undefined; let newHead: string | undefined; let moved = false;
    try {
      current = await this.snapshot(saved.preview.cwd, saved.preview.scope);
      // Fail before touching the index when Git cannot name the author (ZCode hasGitCommitIdentity).
      await this.git(current.repository, ['var', 'GIT_AUTHOR_IDENT']).catch(identityError);
      await this.git(current.repository, ['var', 'GIT_COMMITTER_IDENT']).catch(identityError);
      if (current.fingerprint !== saved.fingerprint) throw new Error('工作区或暂存区已改变，请刷新预览后重新确认');
      if (!saved.preview.files.length) throw new Error('所选范围没有可提交的更改');
      const finalIndex = join(current.directory, 'final-index');
      await mkdir(resolve(current.index, '..'), { recursive: true });
      indexLock = await open(`${current.index}.lock`, 'wx');
      const actualIndex = await this.readIndex(current.index);
      if (digest(actualIndex ?? '') !== digest(current.indexBytes ?? '')) throw new Error('工作区或暂存区已改变，请重新预览');
      await indexLock.writeFile(await readFile(finalIndex)); await indexLock.sync(); await indexLock.close();
      newHead = (await this.git(current.repository, ['commit-tree', current.tree, ...(saved.preview.head ? ['-p', saved.preview.head] : []), '-m', request.message.trim()]).catch(identityError)).stdout.trim();
      // A ref-only switch can leave both the index and HEAD object unchanged.
      if (await this.branch(current.repository) !== saved.preview.branch) throw new Error('当前分支已切换，请刷新预览后重新确认');
      await this.git(current.repository, ['update-ref', '-m', 'pi-desktop commit', target, newHead, saved.preview.head ?? '0'.repeat(newHead.length)]); moved = true;
      if (await this.branch(current.repository) !== saved.preview.branch) throw new Error('当前分支已切换，请刷新预览后重新确认');
      await rename(`${current.index}.lock`, current.index); indexLock = undefined;
      this.previews.delete(request.id); await rm(saved.directory, { recursive: true, force: true }).catch(() => {});
      return newHead.slice(0, 12);
    } catch (error) {
      if (moved && newHead && current) {
        try { await this.git(current.repository, saved.preview.head ? ['update-ref', target, saved.preview.head, newHead] : ['update-ref', '-d', target, newHead]); }
        catch { throw new Error(`提交 ${newHead} 已创建，但索引更新失败。请检查 Git HEAD 与索引后恢复。${String(error)}`); }
      }
      throw error;
    } finally {
      if (indexLock && current) { await indexLock.close().catch(() => {}); await rm(`${current.index}.lock`, { force: true }); }
      this.busy = false;
      if (current) await rm(current.directory, { recursive: true, force: true }).catch(() => {});
    }
  }
  async dispose() { const previews = [...this.previews.values()]; this.previews.clear(); await Promise.all(previews.map(item => rm(item.directory, { recursive: true, force: true }))); }
}
