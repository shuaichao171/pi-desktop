import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import type { UiFileCheckpoint } from '@pidesktop/shared/workbenchFeatures';
import { sessionPathKey } from './sessionTail.ts';
import { readSnapshot, signatureOf } from './fileSnapshot.ts';
const exec = promisify(execFile), MAX_BYTES = 2 * 1024 * 1024;
const MAX_STORED_BYTES = 5 * MAX_BYTES;
export type CheckpointFileState = { exists: boolean; fingerprint: string; text: string | null; mode?: number };
type Record = { path: string; before: CheckpointFileState; after: CheckpointFileState; reason?: string };
const isCovered = (file: Record) => !file.reason && file.before.text !== null && file.after.text !== null;
export type { Record as CheckpointRecord };
type Checkpoint = { id: string; cwd: string; sessionId: string; completedAt: string; restored: boolean; files: Record[]; warning?: string };
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
export const editRewindSuffix = (entryId: string) => `.edit-${entryId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)}`;

// JSON escapes can expand otherwise valid text sixfold. Reserve enough space
// to list every path, then keep complete pairs of snapshots while they fit.
// Never trim a pre-existing checkpoint during recovery or mutate history.
function forStorage(checkpoint: Checkpoint): Checkpoint {
  const jsonSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  let remaining = MAX_STORED_BYTES - jsonSize({ ...checkpoint, files: [] }) - Math.max(0, checkpoint.files.length - 1);
  const records = checkpoint.files.map(file => {
    const omitted = {
      ...file, reason: file.reason ?? '备份序列化后超限，无法自动还原',
      before: { ...file.before, text: null }, after: { ...file.after, text: null },
    };
    const reserved = jsonSize(omitted);
    remaining -= reserved;
    return { file, omitted, reserved };
  });
  if (remaining < 0) throw new Error('检查点路径记录超限');
  const files = records.map(({ file, omitted, reserved }) => {
    const extra = jsonSize(file) - reserved;
    if (extra > remaining) return omitted;
    remaining -= extra;
    return file;
  });
  return { ...checkpoint, files };
}

async function fileInfo(path: string) {
  return lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
}

async function readAtSize(path: string, expected: BigIntStats) {
  const handle = await open(path, 'r');
  try {
    if (signatureOf(await handle.stat({ bigint: true })) !== signatureOf(expected)) throw new Error('文件已更改，请重试');
    return await readSnapshot(handle, expected);
  } finally { await handle.close(); }
}

async function readMetadata(path: string): Promise<string | null> {
  const info = await fileInfo(path);
  if (!info) return null;
  if (!info.isFile() || info.size > MAX_STORED_BYTES) throw new Error('检查点或恢复记录无效或超限');
  return new TextDecoder('utf-8', { fatal: true }).decode(await readAtSize(path, info));
}

export class FileCheckpoint {
  private round: Checkpoint | null = null; private bytes = 0; private busy = false; private failure: string | null = null;
  private covered = 0;
  private readonly fileIndex = new Map<string, number>();
  private readonly editWrites = new Set<string>();
  private roundPath = '';
  private cwd: string; private manager: SessionManager;
  constructor(cwd: string, manager: SessionManager) { this.cwd = cwd; this.manager = manager; }
  private path(suffix = '') {
    const dir = this.manager.getSessionDir(), id = this.manager.getSessionId();
    const root = join(dir, '.pi-desktop-checkpoints');
    const file = this.manager.getSessionFile?.();
    const timestamp = this.manager.getHeader?.()?.timestamp;
    // Only the original SDK transcript inherits the id-only checkpoint and
    // any interrupted restore. Copies retain the same header, including id.
    const original = typeof timestamp === 'string' && join(dir, `${timestamp.replace(/[:.]/g, '-')}_${id}.jsonl`);
    if (/^[a-zA-Z0-9_-]+$/.test(id) && (!file || (original && sessionPathKey(file) === sessionPathKey(original)))) {
      return join(root, `${id}${suffix}.json`);
    }
    const key = hash(JSON.stringify([id, file && sessionPathKey(file)]));
    return join(root, 'by-path', `${key}${suffix}.json`);
  }
  private async persist(path: string, value: unknown) { await mkdir(resolve(path, '..'), { recursive: true }); const temp = `${path}.${randomUUID()}.tmp`; try { await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 }); await rename(temp, path); } finally { await rm(temp, { force: true }); } }
  async begin() {
    this.round = null; this.bytes = 0; this.failure = null;
    this.fileIndex.clear(); this.covered = 0;
    const path = this.path();
    this.roundPath = path;
    // An interrupted restore owns its backup until explicitly recovered. A new
    // agent round must not replace the only copy of that recovery information.
    if (await fileInfo(`${path}.recovery`)) {
      if (path !== this.path() || !(await this.load())?.restored) return;
      await rm(`${path}.recovery`).catch(() => {});
    }
    try {
      await exec('git', ['-C', this.cwd, 'rev-parse', '--is-inside-work-tree'], { windowsHide: true, timeout: 4000 });
      if (path !== this.path() || path !== this.roundPath) return;
      this.round = { id: randomUUID(), cwd: this.cwd, sessionId: this.manager.getSessionId(), completedAt: '', restored: false, files: [] };
    }
    catch { /* First release only supports Git workspaces. */ }
  }
  record(path: string, before: CheckpointFileState, after: CheckpointFileState, reason?: string) {
    if (!this.round || this.round.sessionId !== this.manager.getSessionId() || this.roundPath !== this.path()) return;
    const key = pathKey(path);
    const index = this.fileIndex.get(key);
    if (index === undefined && this.round.files.length >= 500) {
      this.round.warning = '超过 500 个文件，部分路径未记录；仅撤销下列明确覆盖的文件。';
      return;
    }
    const old = index === undefined ? undefined : this.round.files[index];
    if (old && old.after.fingerprint !== before.fingerprint) reason = '回合执行期间文件被其他操作修改';
    const value: Record = { path, before: structuredClone(old?.before ?? before), after: structuredClone(after), reason: old?.reason ?? reason };
    if ([value.before, value.after].some(state => state.text !== null && state.exists && hash(Buffer.from(state.text)) !== state.fingerprint)) { value.reason ??= '文本编码无法无损还原原始字节'; value.before.text = null; value.after.text = null; }
    const size = Buffer.byteLength(value.before.text ?? '') + Buffer.byteLength(value.after.text ?? '');
    const previousSize = old ? Buffer.byteLength(old.before.text ?? '') + Buffer.byteLength(old.after.text ?? '') : 0;
    const previousCovered = old && isCovered(old) ? 1 : 0;
    if (value.before.text === null || value.after.text === null || size + this.bytes - previousSize > MAX_BYTES || this.covered - previousCovered >= 200) {
      value.reason ??= '二进制、超限或未完整捕获的文件';
      value.before.text = null; value.after.text = null;
    }
    // Count only the snapshots retained in the checkpoint, not intermediate edits
    // or oversized text that has already been discarded.
    this.bytes += Buffer.byteLength(value.before.text ?? '') + Buffer.byteLength(value.after.text ?? '') - previousSize;
    this.covered += (isCovered(value) ? 1 : 0) - previousCovered;
    if (index !== undefined) this.round.files[index] = value;
    else {
      this.fileIndex.set(key, this.round.files.length);
      this.round.files.push(value);
    }
  }
  uncovered(reason: string) { if (this.round) this.round.warning = reason; }
  async complete() {
    const round = this.round; this.round = null;
    this.fileIndex.clear();
    if (!round || this.roundPath !== this.path() || round.sessionId !== this.manager.getSessionId()) return;
    round.completedAt = new Date().toISOString();
    try { await this.persist(this.path(), forStorage(round)); }
    catch (error) { this.round = null; this.failure = `最近回合检查点保存失败，不能使用旧检查点：${String(error)}`; }
  }
  private async load(suffix = ''): Promise<Checkpoint | null> {
    const contents = await readMetadata(this.path(suffix));
    if (contents === null) return null;
    const value = JSON.parse(contents) as Checkpoint;
    if (value?.cwd !== this.cwd || value.sessionId !== this.manager.getSessionId()
      || !Array.isArray(value.files) || value.files.length > 500) throw new Error('检查点身份无效');
    for (const file of value.files) {
      await this.target(file.path);
      for (const state of [file.before, file.after]) {
        if (typeof state?.exists !== 'boolean' || typeof state.fingerprint !== 'string'
          || !(state.text === null || typeof state.text === 'string')
          || state.text !== null && state.fingerprint !== (state.exists ? hash(Buffer.from(state.text)) : 'missing')) {
          throw new Error('检查点内容校验失败');
        }
      }
    }
    return value;
  }
  private async target(path: string) {
    if (typeof path !== 'string' || !path || isAbsolute(path) || /[\x00-\x1f]/.test(path)) throw new Error('检查点路径无效');
    const root = await realpath(this.cwd), target = resolve(root, path), rel = relative(root, target);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel.split(sep).includes('.git')) throw new Error('检查点路径越界');
    let current = root; for (const part of rel.split(sep)) { current = join(current, part); const info = await lstat(current).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; }); if (info?.isSymbolicLink()) throw new Error('检查点路径包含符号链接'); }
    return target;
  }
  private async current(file: Record): Promise<string> {
    const target = await this.target(file.path);
    const info = await fileInfo(target);
    if (!info) return 'missing';
    // Recovery may legitimately see either version. A different byte count
    // already proves a conflict, even for a very large replacement file.
    if (!info.isFile() || info.size > 8 * 1024 * 1024 || ![file.before, file.after].some(state =>
      state.exists && state.text !== null && Buffer.byteLength(state.text) === Number(info.size))) return 'unavailable';
    return hash(await readAtSize(target, info));
  }
  private async pendingRestore(saved: Checkpoint, suffix: string): Promise<Set<string> | undefined> {
    if (saved.restored) return;
    const contents = await readMetadata(`${this.path(suffix)}.recovery`);
    if (contents === null) return;
    const journal = JSON.parse(contents) as { id: string; paths: string[] };
    if (journal?.id !== saved.id || !Array.isArray(journal.paths)) throw new Error('恢复记录身份无效');
    const covered = saved.files.filter(isCovered);
    if (!journal.paths.length || journal.paths.some((path, index) => !covered[index] || pathKey(path) !== pathKey(covered[index]!.path))) throw new Error('恢复路径无效');
    return new Set(journal.paths.map(pathKey));
  }
  private async inspect(suffix: string) {
    if (this.failure) throw new Error(this.failure);
    const path = this.path(suffix);
    const saved = await this.load(suffix);
    if (!saved || path !== this.path(suffix)) return null;
    const pending = await this.pendingRestore(saved, suffix);
    const appliedPaths = new Set<string>();
    const files: UiFileCheckpoint['files'] = [];
    for (const file of saved.files) {
      const key = pathKey(file.path);
      // load() validates every path. Only an actionable snapshot requires
      // hashing the workspace file, including during interrupted recovery.
      const covered = isCovered(file);
      const fingerprint = covered && !saved.restored ? await this.current(file).catch(() => 'unavailable') : undefined;
      // Interrupted undo may already have written part of the checkpoint.
      // Only those journaled files may match either side of the transaction.
      const applied = pending?.has(key) && fingerprint === file.before.fingerprint && fingerprint !== file.after.fingerprint;
      if (applied) appliedPaths.add(key);
      const status = !covered ? 'uncovered' : saved.restored ? 'restored' : !applied && fingerprint !== file.after.fingerprint ? 'conflict' : 'ready';
      files.push({
        path: file.path,
        kind: !file.before.exists ? 'added' : !file.after.exists ? 'deleted' : 'modified',
        status,
        reason: file.reason ?? (status === 'conflict' ? '回合后文件已改变，不能覆盖当前内容' : undefined),
        ...(file.before.text !== null && file.after.text !== null ? {
          diff: `--- a/${file.path}\n+++ b/${file.path}\n-${file.before.text.replaceAll('\n', '\n-')}\n+${file.after.text.replaceAll('\n', '\n+')}`,
        } : {}),
      });
    }
    const recovery = pending ? '上次撤销未完成。再次操作将先恢复撤销前内容；发生外部修改的文件不会被覆盖。' : undefined;
    // Both sides can be ready during recovery. Bind the confirmation to which
    // files actually changed, not just to the write-ahead journal.
    const version = hash(JSON.stringify([saved, files.map(file => file.status), pending && [...pending], [...appliedPaths]]));
    const view: UiFileCheckpoint = { id: saved.id, version, cwd: saved.cwd, sessionId: saved.sessionId, completedAt: saved.completedAt, restored: saved.restored, files, warning: saved.warning, recovery };
    return path === this.path(suffix) ? { saved, view, pending, appliedPaths } : null;
  }
  async preview(suffix = ''): Promise<UiFileCheckpoint | null> {
    return (await this.inspect(suffix))?.view ?? null;
  }
  private async put(file: Record, state: CheckpointFileState, expected: string) {
    if (state.text === null) throw new Error('文件没有完整备份');
    if (await this.current(file) !== expected) throw new Error(`文件出现外部修改：${file.path}`);
    const target = await this.target(file.path);
    // A file created and removed in the same turn is missing on both sides.
    // Its absence is already validated above and requires no filesystem change.
    if (!state.exists) { if (expected !== 'missing') await rm(target); return; }
    await mkdir(resolve(target, '..'), { recursive: true }); const temp = `${target}.pi-rewind-${randomUUID()}`;
    try { await writeFile(temp, state.text, { flag: 'wx', mode: state.mode ?? 0o600 }); if (await this.current(file) !== expected) throw new Error(`文件出现外部修改：${file.path}`); await rename(temp, target); }
    finally { await rm(temp, { force: true }); }
  }
  async rewind(request: { id: string; version: string }, suffix = ''): Promise<UiFileCheckpoint> {
    const path = this.path(suffix);
    if (this.busy || this.round || this.editWrites.has(path)) throw new Error('回合、预览保存或文件恢复正在进行');
    this.busy = true; const journalPath = `${path}.recovery`;
    try {
      const inspection = await this.inspect(suffix);
      if (!inspection || inspection.saved.id !== request.id || inspection.view.version !== request.version || inspection.saved.restored) throw new Error('检查点或文件状态已变化，请刷新预览');
      const { saved, view, pending, appliedPaths } = inspection;
      if (pending) {
        if (view.files.some(file => pending.has(pathKey(file.path)) && file.status === 'conflict')) throw new Error('存在外部修改冲突；未修改任何文件');
        for (const file of [...saved.files].reverse()) {
          if (!appliedPaths.has(pathKey(file.path))) continue;
          await this.put(file, file.after, file.before.fingerprint);
        }
        await rm(journalPath); return (await this.preview(suffix))!;
      }
      if (view.files.some(file => file.status === 'conflict')) throw new Error('存在外部修改冲突；未修改任何文件');
      const files = saved.files.filter(isCovered);
      if (!files.length) throw new Error('没有完整覆盖的可撤销文件');
      const applied: Record[] = [];
      try {
        for (const file of files) { await this.persist(journalPath, { id: saved.id, paths: [...applied.map(file => file.path), file.path] }); await this.put(file, file.before, file.after.fingerprint); applied.push(file); }
        saved.restored = true; await this.persist(path, saved);
        // The durable restored flag commits this operation. Journal cleanup may
        // fail without turning a completed restore into a rollback.
        await rm(journalPath).catch(() => {});
      } catch (cause) {
        let failed = false; for (const file of [...applied].reverse()) try { await this.put(file, file.after, file.before.fingerprint); } catch { failed = true; }
        if (!failed) await rm(journalPath, { force: true });
        throw new Error(`撤销失败${failed ? '，保留恢复记录，请重新打开检查点修复' : '，已恢复撤销前内容'}：${String(cause)}`);
      }
      return (await this.preview(suffix))!;
    } finally { this.busy = false; }
  }

  /** Historical edit rewind: persist a synthesized per-entry checkpoint and preview it.
   * Reuses the rewind()/recovery journal machinery through the entry-keyed suffix. */
  async saveEditRewind(entryId: string, files: Record[], warning?: string): Promise<UiFileCheckpoint | null> {
    const suffix = editRewindSuffix(entryId);
    // Copies may have the same session id. Pin the on-disk owner before the
    // first await, and exclude restores while checking for a recovery journal.
    const path = this.path(suffix), sessionId = this.manager.getSessionId();
    if (this.busy || this.editWrites.has(path)) throw new Error('预览保存或文件恢复正在进行');
    this.editWrites.add(path);
    try {
      try { await exec('git', ['-C', this.cwd, 'rev-parse', '--is-inside-work-tree'], { windowsHide: true, timeout: 4000 }); }
      catch { return null; /* First release only supports Git workspaces. */ }
      const interrupted = await fileInfo(`${path}.recovery`);
      if (path !== this.path(suffix)) return null;
      if (!interrupted) {
        const checkpoint: Checkpoint = { id: randomUUID(), cwd: this.cwd, sessionId, completedAt: new Date().toISOString(), restored: false, files, ...(warning ? { warning } : {}) };
        await this.persist(path, forStorage(checkpoint));
      }
      return path === this.path(suffix) ? await this.preview(suffix) : null;
    } finally { this.editWrites.delete(path); }
  }
}
