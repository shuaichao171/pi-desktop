/// <reference path="./types/proper-lockfile.d.ts" />
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync } from 'node:fs';
import { lstat, mkdir, open, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { lockSync } from 'proper-lockfile';
import type { ProjectDefaultValues, ProjectDefaultsSnapshot, ProjectDefaultsWrite } from '../../shared/src/managementFeatures.ts';
const keys = ['defaultProvider', 'defaultModel', 'defaultThinkingLevel'] as const;
const MAX_BYTES = 1024 * 1024;
type Settings = { text: string; value: Record<string, unknown> };
const version = (text: string) => createHash('sha256').update(text).digest('hex');
async function read(path: string): Promise<Settings> {
  try {
    const info = await lstat(path); if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES) throw new Error('配置文件必须是不超过 1 MiB 的普通文件');
    const bytes = await readFile(path);
    if (bytes.length > MAX_BYTES) throw new Error('配置文件不能超过 1 MiB');
    let text: string;
    // Keep the BOM in the revision and output, but strip it for JSON.parse like Pi.
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new Error('配置文件不是有效的 UTF-8 文本'); }
    const value = JSON.parse(text.replace(/^\ufeff/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('项目配置格式无效');
    return { text, value };
  } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { text: '', value: {} }; throw e; }
}
function replaceIfUnchanged(path: string, temporary: string, previous: string): void {
  // Pi's SettingsManager uses the same synchronous lock and retry loop. Do not
  // yield to another SDK operation while holding it in this process.
  let release: () => void;
  try { release = lockSync(path, { realpath: false }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') throw new Error('其他窗口正在写入配置文件，请稍后重试');
    throw error;
  }
  try {
    const info = lstatSync(path, { throwIfNoEntry: false });
    const unchanged = info
      ? previous !== '' && info.isFile() && info.size === Buffer.byteLength(previous) && readFileSync(path).equals(Buffer.from(previous))
      : previous === '';
    if (!unchanged) throw new Error('配置已被外部修改，请刷新后重试');
    renameSync(temporary, path);
  } finally { release(); }
}
function values(input: Record<string, unknown>): ProjectDefaultValues {
  const result: ProjectDefaultValues = {};
  for (const key of keys) if (typeof input[key] === 'string') Object.assign(result, { [key]: input[key] });
  return result;
}
function snapshotFor(cwd: string, path: string, trusted: boolean, global: Settings, project: Settings): ProjectDefaultsSnapshot {
  const defaults = values(global.value), overrides = values(project.value);
  return { cwd, path, version: version(project.text), trusted, reason: trusted ? null : '项目尚未受信任，项目覆盖未生效且不能编辑', global: defaults, project: overrides, effective: { ...defaults, ...(trusted ? overrides : {}) } };
}
export class ProjectDefaultsService {
  private queue: Promise<unknown> = Promise.resolve();
  async snapshot(cwd: string, agentDir: string, trusted: boolean): Promise<ProjectDefaultsSnapshot> {
    const path = join(cwd, '.pi', 'settings.json');
    const [global, project] = await Promise.all([read(join(agentDir, 'settings.json')), read(path)]);
    return snapshotFor(cwd, path, trusted, global, project);
  }
  save(cwd: string, agentDir: string, trusted: boolean, request: ProjectDefaultsWrite): Promise<ProjectDefaultsSnapshot> {
    const work = this.queue.then(async () => {
      if (!trusted) throw new Error('请先信任项目，再修改项目默认值');
      if (!request || resolve(request.cwd) !== resolve(cwd)) throw new Error('项目已改变，请刷新');
      if (!request.values || typeof request.values !== 'object' || Array.isArray(request.values) || Object.keys(request.values).some(key => !keys.includes(key as typeof keys[number]))) throw new Error('仅支持模型和思考级别默认值');
      for (const [key, value] of Object.entries(request.values)) {
        if (typeof value !== 'string' || !value.trim() || value.length > 400 || /[\x00-\x1f]/.test(value)) throw new Error('默认值无效');
        if (key === 'defaultThinkingLevel' && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value)) throw new Error('思考级别无效');
      }
      const path = join(cwd, '.pi', 'settings.json');
      const [global, current] = await Promise.all([read(join(agentDir, 'settings.json')), read(path)]);
      if (version(current.text) !== request.expectedVersion) throw new Error('配置已被外部修改，请刷新后重试');
      const next = { ...current.value }; for (const key of keys) delete next[key]; Object.assign(next, request.values);
      const bom = current.text.startsWith('\ufeff') ? '\ufeff' : '';
      const eol = current.text.includes('\r\n') ? '\r\n' : '\n';
      const text = bom + JSON.stringify(next, null, 2).replace(/\n/g, eol) + eol;
      if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('保存后的配置文件不能超过 1 MiB');
      await mkdir(dirname(path), { recursive: true });
      const directory = await lstat(dirname(path)); if (directory.isSymbolicLink()) throw new Error('项目配置目录不能是链接');
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        const file = await open(temporary, 'wx', 0o600); try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
        replaceIfUnchanged(path, temporary, current.text);
      } finally { await rm(temporary, { force: true }); }
      return snapshotFor(cwd, path, trusted, global, { text, value: next });
    });
    this.queue = work.catch(() => undefined); return work;
  }
}
