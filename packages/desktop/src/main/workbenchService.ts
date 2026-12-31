import type { App } from 'electron';
import { execFile, spawn, type ChildProcess, type ExecFileException } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { detectEditors, launchEditor, type DetectedEditor } from './editorCatalog.ts';
import { createPageFile, withExclusivePageFile } from './exclusivePageFile.ts';
import { canonicalRealpath, isBeneath, resolveBeneathRoot } from './workspaceBeneath.ts';
import { readCheckedFile } from './workspaceFileRead.ts';
import { safeGitEnv } from './gitFeatureProcess.ts';
import { displayGitUrl, pinnedPushArgs, redactGitDetail } from './gitPush.ts';
import { WorkspaceCommitService } from './workspaceCommit.ts';
import type { WorkspaceBranches, WorkspaceCommandEvent, WorkspaceEntry, WorkspaceEntryPage, WorkspaceFileSnapshot, WorkspaceFileWriteOptions, WorkspaceFileWriteResult, WorkspaceGitCheckoutIssue, WorkspaceGitCheckoutResult, WorkspaceGitGraphCommit, WorkspaceGitLogEntry, WorkspaceGitPushExpectation, WorkspaceGitPushTarget, WorkspaceGitSyncResult, WorkspaceGitStatus, WorkspaceOpener, WorkspaceProjectNickname } from '@pidesktop/shared';

const execFileAsync = promisify(execFile);
const MAX_PREVIEW_BYTES = 1024 * 1024;
const fileRevision = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const MAX_COMMAND_OUTPUT_BYTES = 1024 * 1024;
const MAX_ENTRIES = 400;
const CACHED_DIRECTORY_NAMES = MAX_ENTRIES * 5;
const MAX_GIT_STATUS_BYTES = 2 * 1024 * 1024;
const DIFF_TRUNCATED_NOTICE = '\n… 仅显示前 1 MB 的差异 / Diff preview limited to the first 1 MB.\n';
const SAFE_GIT_ENV = safeGitEnv({ GIT_OPTIONAL_LOCKS: '0' });

async function directoryNames(path: string, offset: number, count: number) {
	const candidates = (await readdir(path, { withFileTypes: true }))
		.filter(child => !child.isSymbolicLink() && (child.isFile() || child.isDirectory()))
		.sort((a, b) => a.isDirectory() === b.isDirectory()
			? a.name.localeCompare(b.name)
			: a.isDirectory() ? -1 : 1);
	return { names: candidates.slice(offset, offset + count).map(child => child.name), total: candidates.length };
}

/** Resolves Electron's app lazily so this module stays importable under plain Node (tests). */
function electronApp(): App {
	return (createRequire(import.meta.url)('electron') as { app: App }).app;
}

/** Extracts an executable's icon as a data URL for the open-with picker. */
async function editorIcon(executable: string): Promise<string | undefined> {
	try {
		const image = await electronApp().getFileIcon(executable, { size: 'normal' });
		if (image.isEmpty()) return undefined;
		return image.toDataURL();
	} catch {
		return undefined;
	}
}

/**
 * The saved multi-root workspace file to prefer, if the project root contains
 * exactly one `.code-workspace` entry; zero or several candidates are ambiguous
 * and fall back to opening the folder itself. Read errors resolve to null.
 */
export async function soleCodeWorkspaceFile(root: string): Promise<string | null> {
	try {
		const entries = await readdir(root, { withFileTypes: true });
		const files = entries.filter((item) => item.isFile() && item.name.toLowerCase().endsWith('.code-workspace')).map((item) => item.name);
		return files.length === 1 ? join(root, files[0]!) : null;
	} catch {
		return null;
	}
}

/** .code-workspace files are small config JSON; anything larger is treated as unreadable. */
const NICKNAME_FILE_LIMIT = 1024 * 1024;

async function workspaceConfig(file: string) {
	const details = await lstat(file);
	if (!details.isFile() || details.size > NICKNAME_FILE_LIMIT) throw new Error('.code-workspace 文件过大或不可读，无法保存备注名');
	const bytes = await readCheckedFile(file, details);
	let text: string;
	try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
	catch { throw new Error('.code-workspace 文件不是有效的 UTF-8 文本'); }
	return { bytes, text };
}

/** Reads wpmanager.wpnickname from a .code-workspace file; unreadable or invalid content yields null. */
async function readWorkspaceNickname(file: string): Promise<string | null> {
	try {
		const parsed = JSON.parse((await workspaceConfig(file)).text) as { wpmanager?: { wpnickname?: unknown } };
		const nickname = parsed?.wpmanager?.wpnickname;
		return typeof nickname === 'string' && nickname.trim() ? nickname.trim() : null;
	} catch {
		return null;
	}
}

/** App-side fallback store for project remarks when a root has no .code-workspace file. */
export interface ProjectNicknameStore {
	read(cwd: string): Promise<string | null>;
	write(cwd: string, nickname: string): Promise<void>;
	clear(cwd: string): Promise<void>;
}
/**
 * Runs the VS Code CLI from PATH. On Windows it is `code.cmd`, and Node refuses
 * to spawn batch files without a shell (CVE-2024-27980, EINVAL). Route it
 * through cmd.exe with every argument quoted; Windows paths cannot contain '"'.
 */
function runVsCodeCli(args: string[]): Promise<unknown> {
	if (process.platform !== 'win32') return execFileAsync('code', args, { timeout: 15000, windowsHide: true });
	if (args.some((arg) => arg.includes('"'))) return Promise.reject(new Error('路径包含无效字符'));
	const commandLine = ['code.cmd', ...args].map((arg) => `"${arg}"`).join(' ');
	return execFileAsync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${commandLine}"`], { timeout: 15000, windowsHide: true, windowsVerbatimArguments: true });
}

/** Convert Git's branch-switch stderr into a bounded, structured blocker. */
export function parseCheckoutFailure(stderr: string): WorkspaceGitCheckoutIssue {
	const text = stderr.trim() || 'Git 未返回错误详情';
	const lines = text.split(/\r?\n/);
	const dirty = /would be overwritten by (?:checkout|switch)|untracked working tree files would be (?:overwritten|removed)/i.test(text);
	const inUse = /already checked out at|is already used by worktree/i.test(text);
	const conflict = /resolve your current index first|you need to resolve your current index/i.test(text);
	let paths: string[] = [];
	if (dirty) {
		const marker = lines.findIndex((line) => /would be overwritten by (?:checkout|switch)|untracked working tree files would be (?:overwritten|removed)/i.test(line));
		paths = lines.slice(marker + 1).map((line) => line.trim()).filter((line) => Boolean(line) && !/^(?:Please|Aborting|error:)/i.test(line)).slice(0, 200);
	}
	const code = dirty ? 'dirty' : inUse ? 'branch-in-use' : conflict ? 'conflict' : 'unknown';
	const message = dirty
		? `${paths.length ? `以下文件有未提交的修改，切换会覆盖它们：${paths.slice(0, 8).join('、')}${paths.length > 8 ? ` 等 ${paths.length} 个文件` : ''}。` : '有未提交的修改会被覆盖。'}请先提交后重试，或在终端中用 git stash 暂存。`
		: inUse ? '目标分支已被另一个 Git 工作树使用，请先关闭或移除对应工作树。'
			: conflict ? '仓库仍有未解决的合并冲突，请先解决冲突后再切换分支。'
				: text;
	return { code, message, paths };
}

/** Backwards-compatible display helper used by diagnostics and tests. */
export function describeCheckoutFailure(stderr: string): string {
	return `切换分支失败：${parseCheckoutFailure(stderr).message}`;
}


export class WorkbenchService {
	private fileWrites = Promise.resolve();
	private directoryIndex?: { key: string; ready: boolean; expires: number; result: ReturnType<typeof directoryNames> };
	private shutdown?: Promise<void>;
	private commandGeneration = 0;
	private resettingCommands = 0;
	private readonly commands = new Map<string, ChildProcess>();
	private readonly stoppingCommands = new Map<string, Promise<void>>();
	private readonly getWorkspace: () => string;
	private readonly emit: (event: WorkspaceCommandEvent) => void;
	private safeHooksPath: string | null = null;
	private readonly nicknameStore: ProjectNicknameStore | null;
	/** Directories whose push destination was shown while they were open. */
	private readonly pushPreviewCwds = new Set<string>();

	constructor(
		getWorkspace: () => string,
		emit: (event: WorkspaceCommandEvent) => void = () => {},
		nicknameStore?: ProjectNicknameStore,
	) {
		this.getWorkspace = getWorkspace;
		this.emit = emit;
		this.nicknameStore = nicknameStore ?? null;
	}

	private async workspaceRoot(cwd = this.getWorkspace()): Promise<string> {
		if (!cwd) throw new Error('请先打开工作区');
		const root = await canonicalRealpath(cwd);
		if (!(await stat(root)).isDirectory()) throw new Error('工作区不是文件夹');
		return root;
	}

	private enqueueFileWrite<T>(action: () => Promise<T>): Promise<T> {
		if (this.shutdown) return Promise.reject(new Error('工作台已关闭'));
		const write = this.fileWrites.then(action);
		this.fileWrites = write.then(() => {}, () => {});
		return write;
	}

	async openWorkspaceFolder(cwd: string, openPath: (path: string) => Promise<string>): Promise<void> {
		if (typeof cwd !== 'string' || !cwd || cwd.includes('\0') || !isAbsolute(cwd)) throw new Error('工作区路径无效');
		// The sidebar's conversation and project menus pass any known workspace,
		// not only the active one; the target just has to be an existing directory.
		const root = await this.workspaceRoot(cwd);
		const error = await openPath(root);
		if (error) throw new Error(`无法打开工作区文件夹：${error}`);
	}

	/** Detection walks install roots and PATH; cache it briefly so menus open instantly. */
	private openerCache: { at: number; editors: Promise<DetectedEditor[]>; openers?: Promise<WorkspaceOpener[]> } | null = null;
	private detectedEditors(): Promise<DetectedEditor[]> {
		if (!this.openerCache || Date.now() - this.openerCache.at > 60_000) this.openerCache = { at: Date.now(), editors: detectEditors() };
		return this.openerCache.editors;
	}

	/**
	 * Apps that can open the workspace (ZCode open-with picker): the file manager
	 * first, then every detected editor and terminal.
	 */
	async listWorkspaceOpeners(): Promise<WorkspaceOpener[]> {
		const editors = this.detectedEditors();
		const cache = this.openerCache!;
		cache.openers ??= (async () => {
			const detected = await editors;
			const openers: WorkspaceOpener[] = [{ id: 'explorer', kind: 'file-manager' }];
			for (const editor of detected) {
				openers.push({ id: editor.definition.id, name: editor.definition.name, kind: editor.definition.kind, icon: editor.iconPath ? await editorIcon(editor.iconPath) : undefined });
			}
			// VS Code reachable only through its CLI shim keeps its entry.
			if (!detected.some((editor) => editor.definition.id === 'vscode') && await this.vsCodeOnPath()) openers.splice(1, 0, { id: 'vscode', name: 'VS Code', kind: 'editor' });
			return openers;
		})();
		return cache.openers;
	}

	private async vsCodeOnPath(): Promise<boolean> {
		try {
			await execFileAsync(process.platform === 'win32' ? 'where' : 'which', [process.platform === 'win32' ? 'code.cmd' : 'code'], { timeout: 5000, windowsHide: true });
			return true;
		} catch {
			return false;
		}
	}

	/** Opens the workspace root with a detected editor or terminal (ZCode editor launch). */
	async openWorkspaceWith(cwd: string, openerId: string): Promise<void> {
		if (typeof cwd !== 'string' || !cwd || cwd.includes('\0') || !isAbsolute(cwd)) throw new Error('工作区路径无效');
		if (typeof openerId !== 'string' || !openerId || openerId === 'explorer') throw new Error('打开方式无效');
		// Any known workspace is a valid target: the conversation and project
		// context menus can open folders outside the currently active workspace.
		const root = await this.workspaceRoot(cwd);
		// The VS Code button prefers a saved multi-root workspace file in the project
		// root; exactly one match removes the ambiguity, more fall back to the folder.
		if (openerId === 'vscode') {
			const workspaceFile = await soleCodeWorkspaceFile(root);
			if (workspaceFile) {
				const editor = (await this.detectedEditors()).find((item) => item.definition.id === 'vscode');
				if (editor) { await launchEditor(editor, workspaceFile); return; }
				await runVsCodeCli([workspaceFile]);
				return;
			}
		}
		const editor = (await this.detectedEditors()).find((item) => item.definition.id === openerId);
		if (editor) { await launchEditor(editor, root); return; }
		if (openerId !== 'vscode') throw new Error('未找到该应用，可能已被卸载，请刷新后重试');
		// Fallback: the `code` CLI must live on PATH.
		try {
			await runVsCodeCli([root]);
		} catch (error) {
			throw new Error(`未找到 VS Code，请安装后重试：${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async openWorkspaceInVsCode(cwd: string): Promise<void> {
		await this.openWorkspaceWith(cwd, 'vscode');
	}

	/**
	 * The project remark (备用名) lives in the root's sole .code-workspace file
	 * under wpmanager.wpnickname. Absent or ambiguous workspace files report no
	 * nickname; reading never creates or writes anything.
	 */
	async readProjectNickname(cwd: string): Promise<WorkspaceProjectNickname> {
		const root = await this.workspaceRoot(cwd);
		const file = await soleCodeWorkspaceFile(root);
		if (!file) return { nickname: null, hasWorkspaceFile: false };
		return { nickname: await readWorkspaceNickname(file), hasWorkspaceFile: true };
	}

	/**
	 * Writes wpmanager.wpnickname into the existing sole .code-workspace file,
	 * preserving every other field and the trailing newline. The file itself is
	 * never created: without a workspace file there is nothing to persist.
	 */
	writeProjectNickname(cwd: string, nickname: string): Promise<void> {
		return this.enqueueFileWrite(() => this.saveProjectNickname(cwd, nickname, false));
	}

	private async saveProjectNickname(cwd: string, nickname: string, useStore: boolean): Promise<void> {
		if (typeof nickname !== 'string' || nickname.includes('\0')) throw new Error('备注名无效');
		const trimmed = nickname.trim();
		if (trimmed.length > 80) throw new Error('备注名过长（最多 80 个字符）');
		const root = await this.workspaceRoot(cwd).catch(error => {
			if (useStore) return null;
			throw error;
		});
		const file = root && await soleCodeWorkspaceFile(root);
		if (!file) {
			if (!useStore || !this.nicknameStore) throw new Error('项目根目录没有 .code-workspace 文件，无法保存备注名');
			if (trimmed) await this.nicknameStore.write(cwd, trimmed);
			else await this.nicknameStore.clear(cwd);
			return;
		}
		let original: Awaited<ReturnType<typeof workspaceConfig>>;
		try {
			original = await workspaceConfig(file);
		} catch (error) {
			throw new Error(`读取 .code-workspace 文件失败：${error instanceof Error ? error.message : String(error)}`);
		}
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(original.text) as Record<string, unknown>;
		} catch {
			throw new Error('.code-workspace 文件不是有效的 JSON，无法保存备注名');
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('.code-workspace 文件不是 JSON 对象，无法保存备注名');
		const manager = parsed.wpmanager && typeof parsed.wpmanager === 'object' && !Array.isArray(parsed.wpmanager)
			? parsed.wpmanager as Record<string, unknown>
			: {};
		if (trimmed) manager.wpnickname = trimmed;
		else delete manager.wpnickname;
		if (Object.keys(manager).length > 0) parsed.wpmanager = manager;
		else delete parsed.wpmanager;
		const bom = original.bytes.subarray(0, 3).equals(Buffer.from('\uFEFF')) ? '\uFEFF' : '';
		const newline = original.text.includes('\r\n') ? '\r\n' : '\n';
		const suffix = original.text.endsWith('\n') ? newline : '';
		// A compact workspace may grow past our own read limit just from indentation.
		const pretty = original.text.trimEnd().includes('\n');
		let serialized = bom + JSON.stringify(parsed, null, pretty ? 2 : undefined).replaceAll('\n', newline) + suffix;
		if (pretty && Buffer.byteLength(serialized) > NICKNAME_FILE_LIMIT) serialized = bom + JSON.stringify(parsed) + suffix;
		if (Buffer.byteLength(serialized) > NICKNAME_FILE_LIMIT) throw new Error('保存后 .code-workspace 文件超过 1 MB 限制');
		// Same-directory temp file + rename keeps a crash from truncating the workspace file.
		const staging = `${file}.${randomUUID()}.pi-nickname-tmp`;
		let ownsStaging = false;
		try {
			const handle = await open(staging, 'wx', 0o600);
			ownsStaging = true;
			try { await handle.writeFile(serialized, 'utf8'); }
			finally { await handle.close(); }
			// Editors can replace the project settings while staging. Compare the
			// bytes too: same-size changes can share a filesystem timestamp.
			if (!(await workspaceConfig(file)).bytes.equals(original.bytes)) throw new Error('.code-workspace 文件已更改，请重试');
			await rename(staging, file);
		} catch (error) {
			if (ownsStaging) await rm(staging, { force: true }).catch(() => {});
			throw new Error(`保存备注名失败：${error instanceof Error ? error.message : String(error)}`);
		}
		if (useStore && this.nicknameStore) await this.nicknameStore.clear(cwd).catch(() => {});
	}

	/**
	 * The visible remark: the .code-workspace file wins; without the file the
	 * injected app-side store answers and nothing on disk is created. Unreadable
	 * projects (deleted folders and the like) degrade to the app-side store.
	 */
	async getProjectNickname(cwd: string): Promise<WorkspaceProjectNickname> {
		const file = await this.readProjectNickname(cwd).catch(() => ({ nickname: null, hasWorkspaceFile: false }));
		if (file.nickname) return file;
		const stored = this.nicknameStore ? await this.nicknameStore.read(cwd).catch(() => null) : null;
		return { nickname: stored, hasWorkspaceFile: file.hasWorkspaceFile };
	}

	/**
	 * Saves the remark into the sole .code-workspace file when one exists
	 * (clearing any shadowed app-side copy), otherwise into the app-side store;
	 * the file itself is never created. An empty remark clears everywhere.
	 */
	setProjectNickname(cwd: string, nickname: string): Promise<void> {
		return this.enqueueFileWrite(() => this.saveProjectNickname(cwd, nickname, true));
	}

	/**
	 * Opens a file at an optional line (4.7 file:line jumps) in the preferred
	 * editor, falling back to VS Code. Terminals and the file manager never
	 * receive file jumps.
	 */
	async openPathInEditor(relativePath: string, line?: number, column?: number, editorId = 'vscode'): Promise<void> {
		const { path } = await this.resolveEntry(relativePath);
		const validLine = typeof line === 'number' && Number.isSafeInteger(line) && line > 0 ? line : undefined;
		const validColumn = validLine && typeof column === 'number' && Number.isSafeInteger(column) && column > 0 ? column : undefined;
		const editors = (await this.detectedEditors()).filter((item) => item.definition.kind === 'editor');
		const editor = editors.find((item) => item.definition.id === editorId) ?? editors.find((item) => item.definition.id === 'vscode');
		if (editor) { await launchEditor(editor, path, validLine, validColumn); return; }
		const target = validLine ? `${path}:${validLine}${validColumn ? `:${validColumn}` : ''}` : path;
		try {
			await runVsCodeCli(['-g', target]);
		} catch (error) {
			throw new Error(`未找到可用的代码编辑器，请安装 VS Code 等编辑器后重试：${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** Reveals a workspace file in the OS file manager (4.7). */
	async revealPathInFolder(relativePath: string, reveal: (path: string) => void): Promise<void> {
		const { path } = await this.resolveEntry(relativePath);
		reveal(path);
	}

	private async resolveEntry(relativePath: string, root?: string): Promise<{ root: string; path: string; relativePath: string }> {
		// Beneath semantics (workspaceBeneath): the realpathed target must stay
		// inside the realpathed workspace root; escapes are rejected, never fallen back.
		return resolveBeneathRoot(root ?? await this.workspaceRoot(), relativePath);
	}

	// The tree omits links. A stale selection may now point through a link at
	// another entry in the same workspace. Never rename or trash its referent.
	private async resolveTreeSelection(relativePath: string) {
		const entry = await this.resolveEntry(relativePath);
		if (relative(resolve(entry.root, relativePath), entry.path)) throw new Error('所选路径包含链接或已变化，请刷新文件列表后重试');
		return entry;
	}

	private gitPrefix(root: string): string[] {
		this.safeHooksPath ??= mkdtempSync(join(tmpdir(), 'pi-desktop-no-git-hooks-'));
		return ['-C', root, '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${this.safeHooksPath}`];
	}

	/** Hosted pai windows list from their own folder root instead of the active workspace. */
	async listEntries(relativePath = '', cwd?: string): Promise<WorkspaceEntry[]> {
		return (await this.listEntriesPage(relativePath, cwd)).entries;
	}

	/** Share only the names of the last directory across a short page burst.
	 * Refresh and workspace changes invalidate it; page metadata is always live. */
	private async pageNames(root: string, path: string, offset: number) {
		const info = await stat(path, { bigint: true });
		if (!info.isDirectory()) throw new Error('不是文件夹');
		if (offset + MAX_ENTRIES > CACHED_DIRECTORY_NAMES) return directoryNames(path, offset, MAX_ENTRIES);
		const key = [root, path, info.dev, info.ino, info.mtimeNs, info.ctimeNs].join('\0');
		let index = this.directoryIndex;
		if (!index || index.key !== key || index.ready && (offset === 0 || index.expires <= Date.now())) {
			index = { key, ready: false, expires: Date.now() + 3000, result: directoryNames(path, 0, CACHED_DIRECTORY_NAMES) };
			this.directoryIndex = index;
		}
		try {
			const { names, total } = await index.result;
			index.ready = true;
			return { names: names.slice(offset, offset + MAX_ENTRIES), total };
		} catch (error) {
			if (this.directoryIndex === index) this.directoryIndex = undefined;
			throw error;
		}
	}

	/**
	 * One page of a directory (audit P2: large folders render their first page,
	 * then the rest streams in). Children are ordered folders-first by name from
	 * the cheap dirent pass, so offsets are stable while the folder is unchanged;
	 * only the page being returned pays for lstat. A child that vanishes or turns
	 * out to be a link between the two passes is skipped, so a page may hold
	 * fewer than MAX_ENTRIES entries while nextOffset still advances.
	 */
	async listEntriesPage(relativePath = '', cwd?: string, offset = 0): Promise<WorkspaceEntryPage> {
		if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('列表偏移无效');
		const { root, path } = await this.resolveEntry(relativePath, cwd === undefined ? undefined : await this.workspaceRoot(cwd));
		const { names: page, total } = await this.pageNames(root, path, offset);
		const entries: WorkspaceEntry[] = [];
		for (let index = 0; index < page.length; index += 16) {
			const batch = await Promise.all(page.slice(index, index + 16).map(async (name): Promise<WorkspaceEntry | null> => {
				const childPath = join(path, name);
				try {
					const details = await lstat(childPath);
					if (details.isSymbolicLink() || (!details.isFile() && !details.isDirectory())) return null;
					return { name, path: relative(root, childPath).split(sep).join('/'),
						kind: details.isDirectory() ? 'directory' : 'file', ...(details.isFile() ? { size: details.size } : {}) };
				} catch (error) {
					if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
					throw error;
				}
			}));
			entries.push(...batch.filter((entry): entry is WorkspaceEntry => entry !== null));
		}
		const end = offset + page.length;
		return {
			entries: entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'directory' ? -1 : 1),
			nextOffset: end < total ? end : null,
			total,
		};
	}

	async readFile(relativePath: string, cwd?: string): Promise<string> {
		return (await this.readFileSnapshot(relativePath, cwd)).content;
	}

	async readFileSnapshot(relativePath: string, cwd?: string): Promise<WorkspaceFileSnapshot> {
		const { path } = await this.resolveEntry(relativePath, cwd === undefined ? undefined : await this.workspaceRoot(cwd));
		const details = await stat(path);
		if (!details.isFile()) throw new Error('不是文件');
		if (details.size > MAX_PREVIEW_BYTES) throw new Error('文件超过预览大小限制（1 MB）');
		const bytes = await readCheckedFile(path, details);
		if (bytes.includes(0)) throw new Error('无法预览二进制文件');
		try { return { content: new TextDecoder('utf-8', { fatal: true }).decode(bytes), revision: fileRevision(bytes) }; }
		catch { throw new Error('文件不是有效的 UTF-8 文本'); }
	}

	/**
	 * Validate a single path segment for create/rename (4.6). Pure so tests can
	 * cover it directly: separators, forbidden characters, Windows reserved device
	 * names, control characters and trailing dots/spaces are all rejected.
	 */
	static validateEntryName(name: string): string {
		if (typeof name !== 'string' || name.length === 0) throw new Error('名称不能为空');
		if (name.length > 255) throw new Error('名称过长（最多 255 个字符）');
		if (name === '.' || name === '..') throw new Error('名称无效');
		if (/[\\/]/.test(name)) throw new Error('名称不能包含路径分隔符');
		if (/[<>:"|?*]/.test(name)) throw new Error('名称包含无效字符 <>:"|?*');
		if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error('名称包含控制字符');
		if (/[. ]$/.test(name)) throw new Error('名称不能以点或空格结尾');
		if (/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)) throw new Error('名称与 Windows 保留设备名冲突');
		return name;
	}

	private assertCurrentWorkspace(generation: number, approvedCwd: string): void {
		if (this.commandGeneration !== generation || this.getWorkspace() !== approvedCwd) throw new Error('工作区已切换，请重试');
	}

	private async mutateGuard(generation: number, approvedCwd: string, root: string): Promise<void> {
		this.assertCurrentWorkspace(generation, approvedCwd);
		if (resolve(await this.workspaceRoot(approvedCwd)) !== resolve(root)) throw new Error('工作区已切换，请重试');
		this.assertCurrentWorkspace(generation, approvedCwd);
	}

	/** Creates an empty file or folder inside a workspace directory (4.6). */
	async createEntry(parentRelativePath: string, name: string, kind: 'file' | 'directory'): Promise<void> {
		if (kind !== 'file' && kind !== 'directory') throw new Error('类型无效');
		WorkbenchService.validateEntryName(name);
		const generation = this.commandGeneration;
		const approvedCwd = this.getWorkspace();
		const { root, path: parent } = await this.resolveEntry(parentRelativePath);
		if (!(await stat(parent)).isDirectory()) throw new Error('目标不是文件夹');
		const target = resolve(parent, name);
		if (!isBeneath(root, target)) throw new Error('目标不属于当前工作区');
		await this.mutateGuard(generation, approvedCwd, root);
		if (kind === 'directory') {
			try { await mkdir(target); }
			catch (error) { throw new Error(`创建文件夹失败：${error instanceof Error && (error as NodeJS.ErrnoException).code === 'EEXIST' ? '同名项目已存在' : error instanceof Error ? error.message : String(error)}`); }
		} else {
			let handle;
			try { handle = await open(target, 'wx'); }
			catch (error) { throw new Error(`创建文件失败：${error instanceof Error && (error as NodeJS.ErrnoException).code === 'EEXIST' ? '同名文件已存在' : error instanceof Error ? error.message : String(error)}`); }
			await handle.close();
		}
	}

	static validatePageContent(content: unknown): asserts content is string {
		// NUL is treated as binary on reopen. UTF-8 encoding would silently
		// replace an unpaired surrogate (but valid pairs such as emoji are fine).
		if (typeof content !== 'string' || /[\0\uD800-\uDFFF]/u.test(content)) throw new Error('文件内容无效');
		if (Buffer.byteLength(content, 'utf8') > MAX_PREVIEW_BYTES) throw new Error('文件内容超过保存限制（1 MB）');
	}

	/** Writes UTF-8 text content to a workspace file (new or existing), guarding workspace boundaries. */
	async writeWorkspaceFile(
		relativePath: string,
		content: string,
		options: WorkspaceFileWriteOptions = {},
	): Promise<WorkspaceFileWriteResult> {
		if (this.shutdown) throw new Error('工作台已关闭');
		if (typeof relativePath !== 'string' || !relativePath.trim()) throw new Error('文件路径不能为空');
		WorkbenchService.validatePageContent(content);
		const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
		const segments = normalized.split('/');
		if (segments.length === 0) throw new Error('文件路径无效');
		for (const segment of segments) WorkbenchService.validateEntryName(segment);
		const fileName = segments.pop()!;
		const parentRelative = segments.join('/');
		const generation = this.commandGeneration;
		const approvedCwd = this.getWorkspace();
		// Enqueue before the first await. This preserves the order of competing
		// saves and lets shutdown drain even a save still resolving its path.
		return this.enqueueFileWrite(async () => {
			this.assertCurrentWorkspace(generation, approvedCwd);
			const { root, path: parent } = await this.resolveEntry(parentRelative);
			if (!(await stat(parent)).isDirectory()) throw new Error('目标目录不是文件夹');
			const target = resolve(parent, fileName);
			if (!isBeneath(root, target)) throw new Error('目标不属于当前工作区');
			await this.mutateGuard(generation, approvedCwd, root);
			return this.savePage(target, content, options, () => this.assertCurrentWorkspace(generation, approvedCwd));
		});
	}

	private async savePage(target: string, content: string, { overwrite, expectedRevision }: WorkspaceFileWriteOptions, guard: () => void): Promise<WorkspaceFileWriteResult> {
		const existing = await lstat(target).catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
			throw error;
		});
		if (!existing) {
			if (typeof expectedRevision === 'string') return { saved: false, reason: 'conflict', revision: null };
			return await createPageFile(target, content, guard)
				? { saved: true, revision: fileRevision(content) }
				: { saved: false, reason: 'save-as' };
		}
		if (existing.isSymbolicLink() || !existing.isFile()) throw new Error('目标不是可写文件');
		const result = await withExclusivePageFile<WorkspaceFileWriteResult>(target, MAX_PREVIEW_BYTES, async (original, replace) => {
			const revision = fileRevision(original);
			if (expectedRevision === null) return { saved: false, reason: 'conflict', revision };
			if (overwrite === false || expectedRevision === undefined) return { saved: false, reason: 'exists', revision };
			if (revision !== expectedRevision) return { saved: false, reason: 'conflict', revision };
			// TextDecoder consumes the BOM and the textarea normalizes line
			// breaks to LF. Recover the original format from the locked bytes.
			const previous = original.toString('utf8');
			if (previous.includes('\r\n') && !/(?<!\r)\n|\r(?!\n)/.test(previous) && !content.includes('\r')) {
				content = content.replaceAll('\n', '\r\n');
			}
			if (previous.startsWith('\uFEFF') && !content.startsWith('\uFEFF')) content = '\uFEFF' + content;
			WorkbenchService.validatePageContent(content);
			const bytes = Buffer.from(content, 'utf8');
			guard();
			await replace(bytes);
			return { saved: true, revision: fileRevision(bytes) };
		});
		return result ?? { saved: false, reason: 'save-as' };
	}

	/** Renames a file or folder inside its directory (4.6). */
	async renameEntry(relativePath: string, newName: string): Promise<void> {
		WorkbenchService.validateEntryName(newName);
		const generation = this.commandGeneration;
		const approvedCwd = this.getWorkspace();
		const { root, path } = await this.resolveTreeSelection(relativePath);
		const parent = resolve(path, '..');
		if (!isBeneath(root, parent) || resolve(root) === resolve(path)) throw new Error('不能重命名工作区根目录');
		const target = resolve(parent, newName);
		if (!isBeneath(root, target)) throw new Error('目标不属于当前工作区');
		if (resolve(target) === resolve(path)) return;
		// A case-only rename may address the source itself. A link occupying
		// the new name is still a separate entry, even if it points at us.
		const existing = await lstat(target, { bigint: true }).catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
			throw error;
		});
		if (existing) {
			const source = await lstat(path, { bigint: true });
			if (existing.isSymbolicLink() || existing.ino !== source.ino || existing.dev !== source.dev) throw new Error('同名项目已存在');
		}
		await this.mutateGuard(generation, approvedCwd, root);
		try { await rename(path, target); }
			catch (error) { throw new Error(`重命名失败：${error instanceof Error ? error.message : String(error)}`); }
	}

	/** Moves a file or folder to the OS trash; the renderer confirms first (4.6). */
	async deleteEntry(relativePath: string, trash: (path: string) => Promise<void>): Promise<void> {
		const generation = this.commandGeneration;
		const approvedCwd = this.getWorkspace();
		const { root, path } = await this.resolveTreeSelection(relativePath);
		if (resolve(root) === resolve(path)) throw new Error('不能删除工作区根目录');
		await this.mutateGuard(generation, approvedCwd, root);
		try { await trash(path); }
		catch (error) { throw new Error(`移入回收站失败：${error instanceof Error ? error.message : String(error)}`); }
	}

	async gitStatus(cwd?: string): Promise<WorkspaceGitStatus> {
		const root = await this.workspaceRoot(cwd);
		const prefix = this.gitPrefix(root);
		let repositoryRoot: string;
		try {
			const result = await execFileAsync('git', [...prefix, 'rev-parse', '--show-toplevel'], { timeout: 8000, maxBuffer: 1024 * 1024, env: SAFE_GIT_ENV });
			repositoryRoot = result.stdout.replace(/\r?\n$/, '');
		} catch {
			return { isRepository: false, branch: null, entries: [] };
		}
		const [branchResult, statusResult, tracking] = await Promise.all([
			execFileAsync('git', [...prefix, 'branch', '--show-current'], { timeout: 8000, maxBuffer: 1024 * 1024, env: SAFE_GIT_ENV }),
			this.gitReadOutput([...prefix, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'], MAX_GIT_STATUS_BYTES),
			this.gitTracking(prefix),
		]);
		const entries = this.parseGitStatus(statusResult.stdout, root, repositoryRoot);
		return { isRepository: true, branch: branchResult.stdout.trim() || null, entries, ...tracking, ...(statusResult.truncated ? { truncated: true } : {}) };
	}

	/** Upstream and ahead/behind from local refs only (no network); failures degrade to "no upstream". */
	private async gitTracking(prefix: string[]): Promise<Pick<WorkspaceGitStatus, 'upstream' | 'ahead' | 'behind' | 'hasRemote'>> {
		const options = { timeout: 8000, maxBuffer: 64 * 1024, env: SAFE_GIT_ENV };
		const [upstream, remotes] = await Promise.all([
			execFileAsync('git', [...prefix, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], options).then((result) => result.stdout.trim() || null, () => null),
			execFileAsync('git', [...prefix, 'remote'], options).then((result) => result.stdout.split('\n').map((line) => line.trim()).filter(Boolean), () => [] as string[]),
		]);
		if (!upstream) return { upstream: null, ahead: 0, behind: 0, hasRemote: remotes.length > 0 };
		const counts = await execFileAsync('git', [...prefix, 'rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], options).then((result) => result.stdout.trim().split(/\s+/).map(Number), () => [0, 0]);
		return { upstream, ahead: Number.isFinite(counts[0]) ? counts[0]! : 0, behind: Number.isFinite(counts[1]) ? counts[1]! : 0, hasRemote: true };
	}

	/**
	 * Network sync for the current branch (ZCode git action menu). Pull is
	 * fast-forward only so it never creates merge commits or conflicts; the first
	 * push of a branch without an upstream sets it on origin (or the only remote).
	 * Credential prompts cannot block: the terminal prompt is disabled, while
	 * GUI credential helpers (Git Credential Manager) still work.
	 */
	async gitSync(action: 'fetch' | 'pull' | 'push', expected?: WorkspaceGitPushExpectation): Promise<WorkspaceGitSyncResult | void> {
		if (action !== 'fetch' && action !== 'pull' && action !== 'push') throw new Error('Git 同步操作无效');
		const generation = this.commandGeneration;
		const currentCwd = this.getWorkspace();
		if (expected !== undefined && (!expected || typeof expected !== 'object' || Array.isArray(expected) || action !== 'push'
			|| typeof expected.cwd !== 'string' || (expected.cwd !== currentCwd && !this.pushPreviewCwds.has(expected.cwd))
			|| typeof expected.branch !== 'string' || !expected.branch || expected.branch.length > 1024
			|| typeof expected.head !== 'string' || !/^[a-f0-9]{7,64}$/i.test(expected.head)
			|| !expected.target || typeof expected.target !== 'object'
			|| !['remote', 'url', 'ref', 'fingerprint'].every(key => typeof expected!.target[key as keyof WorkspaceGitPushTarget] === 'string'))) throw new Error('工作区或推送预览已变化，请刷新提交窗口后重试');
		const singleBranchConfirmed = expected !== undefined;
		// A confirmed push is bound to the previewed directory, commit and destination.
		// It keeps running there after the user switches to another project.
		const approvedCwd = expected?.cwd ?? currentCwd;
		expected = expected ? { ...expected, target: { ...expected.target } } : undefined;
		const root = await this.workspaceRoot(approvedCwd);
		const prefix = this.gitPrefix(root);
		if (action === 'push' && !expected) {
			const options = { timeout: 8000, env: SAFE_GIT_ENV };
			const branch = (await execFileAsync('git', [...prefix, 'branch', '--show-current'], options)).stdout.trim();
			if (!branch) throw new Error('分离 HEAD 状态无法推送，请先切换到分支');
			const head = (await execFileAsync('git', [...prefix, 'rev-parse', '--verify', 'HEAD'], options)).stdout.trim();
			expected = { cwd: approvedCwd, branch, head, target: (await this.gitPushDestination(prefix, branch, singleBranchConfirmed)).target };
		}
		const approved = expected ? await this.gitApprovedPush(prefix, expected, singleBranchConfirmed) : undefined;
		const tracking = approved ? undefined : await this.gitTracking(prefix);
		let args: string[];
		if (approved) args = approved.args;
		else if (action === 'fetch') args = ['fetch', '--prune'];
		else if (action === 'pull') {
			if (!tracking?.upstream) throw new Error('当前分支没有上游分支，无法拉取');
			args = ['pull', '--ff-only', '--no-rebase'];
		} else throw new Error('推送预览无效，请刷新后重试');
		if (!singleBranchConfirmed && (generation !== this.commandGeneration || approvedCwd !== this.getWorkspace())) throw new Error('工作区已切换，请重试');
		try {
			await execFileAsync('git', [...prefix, ...args], { timeout: 120_000, maxBuffer: 1024 * 1024, windowsHide: true, env: { ...SAFE_GIT_ENV, GIT_TERMINAL_PROMPT: '0' } });
		} catch (error) {
			const detail = approved ? WorkbenchService.gitPushDetail(error, approved.url) : WorkbenchService.execDetail(error);
			const label = action === 'fetch' ? '获取' : action === 'pull' ? '拉取' : '推送';
			if (/Not possible to fast-forward|diverging branches|not possible because you have unmerged/i.test(detail)) throw new Error(`${label}失败：本地与远程分支已分叉，无法快进合并。请在终端中合并或变基后再试。`);
			if (/rejected|non-fast-forward|fetch first/i.test(detail)) throw new Error(`${label}失败：远程有本地没有的提交，请先拉取。\n${detail}`);
			if (/terminal prompts disabled|could not read Username|Authentication failed|Permission denied \(publickey\)/i.test(detail)) throw new Error(`${label}失败：需要身份验证。请先在终端中完成一次 Git 登录或配置凭据管理器。\n${detail}`);
			throw new Error(`${label}失败：${detail}`);
		}
		if (approved && expected) {
			if (approved.firstPush) {
				try {
					// Publication is already complete. A local config error must not
					// advertise a failed push or invite another network operation.
					await this.gitSetPushUpstream(prefix, expected.branch, approved.remote, approved.ref);
				} catch (error) { return { pushed: true, upstreamWarning: WorkbenchService.execDetail(error) }; }
			}
			return { pushed: true };
		}
	}

	private async gitSetPushUpstream(prefix: string[], branch: string, remote: string, ref: string): Promise<void> {
		const options = { timeout: 8000, env: SAFE_GIT_ENV };
		await execFileAsync('git', [...prefix, 'config', `branch.${branch}.remote`, remote], options);
		await execFileAsync('git', [...prefix, 'config', `branch.${branch}.merge`, ref], options);
	}

	/** Local-only target preview, including unborn branches that are about to be committed. */
	async gitPushTarget(cwd: string, branch: string): Promise<WorkspaceGitPushTarget> {
		if (typeof cwd !== 'string' || cwd !== this.getWorkspace() || typeof branch !== 'string' || !branch || branch.length > 1024) throw new Error('工作区或分支已变化，请刷新提交窗口后重试');
		const generation = this.commandGeneration;
		const prefix = this.gitPrefix(await this.workspaceRoot(cwd));
		const current = (await execFileAsync('git', [...prefix, 'branch', '--show-current'], { timeout: 8000, env: SAFE_GIT_ENV })).stdout.trim();
		if (current !== branch) throw new Error('分支已变化，请刷新提交窗口后重试');
		const { target } = await this.gitPushDestination(prefix, branch, true);
		if (cwd !== this.getWorkspace() || generation !== this.commandGeneration) throw new Error('工作区已切换，请重试');
		this.pushPreviewCwds.add(cwd);
		return target;
	}

	/** Bind dialog retries to an immutable commit and explicit destination, never HEAD. */
	private async gitApprovedPush(prefix: string[], expected: WorkspaceGitPushExpectation, singleBranchConfirmed: boolean): Promise<{ args: string[]; remote: string; ref: string; url: string; firstPush: boolean }> {
		const options = { timeout: 8000, maxBuffer: 64 * 1024, windowsHide: true, env: SAFE_GIT_ENV };
		const git = async (...args: string[]) => (await execFileAsync('git', [...prefix, ...args], options)).stdout.trim();
		const [branch, head, approvedHead] = await Promise.all([
			git('branch', '--show-current').catch(() => ''),
			git('rev-parse', '--verify', 'HEAD').catch(() => ''),
			git('rev-parse', '--verify', '--end-of-options', `${expected.head}^{commit}`).catch(() => ''),
		]);
		if (branch !== expected.branch || !/^[a-f0-9]{40,64}$/i.test(approvedHead) || head !== approvedHead) throw new Error('分支或提交已变化，请刷新提交窗口后重试');
		const { target, url, firstPush } = await this.gitPushDestination(prefix, expected.branch, singleBranchConfirmed);
		if (target.fingerprint !== expected.target.fingerprint || target.remote !== expected.target.remote || target.ref !== expected.target.ref || target.url !== expected.target.url) throw new Error('推送远程地址或目标分支已变化，请刷新提交窗口并重新确认后再推送');
		let args: string[];
		try { args = await pinnedPushArgs(git, target.remote, url, approvedHead, target.ref); }
		catch (error) { throw new Error(WorkbenchService.gitPushDetail(error, url)); }
		return { args, remote: target.remote, ref: target.ref, url, firstPush };
	}

	private async gitPushDestination(prefix: string[], branch: string, singleBranchConfirmed: boolean): Promise<{ target: WorkspaceGitPushTarget; url: string; firstPush: boolean }> {
		const options = { timeout: 8000, maxBuffer: 64 * 1024, windowsHide: true, env: SAFE_GIT_ENV };
		const git = async (...args: string[]) => (await execFileAsync('git', [...prefix, ...args], options)).stdout.trim();
		const remotes = (await git('remote')).split('\n').filter(Boolean);
		const config = (key: string) => git('config', '--get', key).catch((error: unknown) => { if ((error as { code?: number }).code === 1) return ''; throw error; });
		const [branchRemote, pushDefault, upstreamRemote, upstreamRef, pushMode] = await Promise.all([
			config(`branch.${branch}.pushRemote`), config('remote.pushDefault'), config(`branch.${branch}.remote`),
			config(`branch.${branch}.merge`), config('push.default'),
		]);
		const remote = branchRemote || pushDefault || upstreamRemote || (remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0]! : '');
		if (!remote || !remotes.includes(remote)) throw new Error(remotes.length ? '有多个远程仓库或上游无效，请在终端中指定推送目标' : '没有配置远程仓库，无法推送');
		const unsupported = () => new Error('推送配置无法限定为当前确认的分支，请在终端中检查推送目标后操作');
		const localRef = `refs/heads/${branch}`;
		const refspecs = await git('config', '--get-all', `remote.${remote}.push`).catch((error: unknown) => { if ((error as { code?: number }).code === 1) return ''; throw error; });
		if ((await config(`remote.${remote}.mirror`)).toLowerCase() === 'true') throw unsupported();
		let ref = localRef;
		if (refspecs) {
			// Multiple, wildcard and forced refspecs require a wider approval than
			// this dialog's single branch. Never silently replace them with upstream.
			const specs = refspecs.split('\n'), match = /^([^:+*]+):([^:+*]+)$/.exec(specs[0]!);
			if (specs.length !== 1 || !match || ![localRef, branch, 'HEAD'].includes(match[1]!)) throw unsupported();
			ref = match[2]!.startsWith('refs/') ? match[2]! : `refs/heads/${match[2]}`;
		} else {
			const mode = pushMode || 'simple';
			// Matching selects all branches present on both ends. Only an explicit
			// dialog confirmation may narrow that set to one branch or create it.
			if (mode === 'matching' && !singleBranchConfirmed) throw new Error('工作台直接推送不支持 push.default=matching，请在终端中确认待推送分支后执行 git push');
			if (mode === 'upstream' || mode === 'tracking') {
				// Preserve the first-push flow: a new branch has no upstream yet,
				// so publish its approved SHA under its own name and set tracking.
				if (upstreamRemote && upstreamRef) {
					if (remote !== upstreamRemote) throw unsupported();
					ref = upstreamRef;
				}
			} else if (mode === 'simple') {
				if (upstreamRef && remote === upstreamRemote && upstreamRef !== localRef) throw unsupported();
			} else if (mode !== 'current' && mode !== 'matching') throw unsupported();
		}
		if (!ref.startsWith('refs/heads/')) throw new Error('上游不是远程分支，请刷新推送配置');
		await git('check-ref-format', ref);
		const urls = (await git('remote', 'get-url', '--push', '--all', remote)).split(/\r?\n/).filter(Boolean);
		if (urls.length !== 1) throw new Error('远程仓库配置了多个推送地址，请在终端中确认目标后操作');
		const url = urls[0]!;
		// Credentials affect the fingerprint but never appear in the renderer preview.
		const displayUrl = displayGitUrl(url);
		const fingerprint = createHash('sha256').update(JSON.stringify([remote, url, ref])).digest('hex');
		return { target: { remote, url: displayUrl, ref, fingerprint }, url, firstPush: !upstreamRemote || !upstreamRef };
	}

	/** Parse only complete NUL-delimited entries, including the source record of renames. */
	private parseGitStatus(output: string, root: string, repositoryRoot: string, stagedRenames?: Map<string, string>): WorkspaceGitStatus['entries'] {
		const records = output.slice(0, output.lastIndexOf('\0') + 1).split('\0');
		const entries: WorkspaceGitStatus['entries'] = [];
		for (let index = 0; index < records.length; index += 1) {
			const record = records[index];
			if (!record || record.length < 4) continue;
			// Keep both porcelain columns: "M " (staged) and " M" (worktree) differ.
			const status = record.slice(0, 2);
			let source: string | undefined;
			if (status.includes('R') || status.includes('C')) {
				if (!records[index + 1]) break;
				source = records[++index]; // porcelain -z adds the source path.
			}
			// Porcelain paths are relative to the repository, even when -C selects a subdirectory.
			const candidate = resolve(repositoryRoot, record.slice(3));
			if (!isBeneath(root, candidate)) continue;
			const path = relative(root, candidate).split(sep).join('/');
			if (stagedRenames && status[0] === 'R' && source) {
				const original = resolve(repositoryRoot, source);
				if (isBeneath(root, original)) stagedRenames.set(path, relative(root, original).split(sep).join('/'));
			}
			entries.push({ path, status });
		}
		return entries;
	}

	// Filtering status to a rename destination makes Git report a plain add.
	// Recover the pair from the same workspace scope as the changes pane. A
	// copy, in contrast, must leave the source's staged content alone.
	private async stagedSelection(root: string, prefix: string[], paths: string[]) {
		const [repo, status] = await Promise.all([
			execFileAsync('git', [...prefix, 'rev-parse', '--show-toplevel'], { timeout: 8000, env: SAFE_GIT_ENV }),
			this.gitReadOutput([...prefix, 'status', '--porcelain=v1', '-z', '--untracked-files=no', '--', '.'], 32 * 1024 * 1024, false, 30000),
		]);
		const renames = new Map<string, string>();
		const entries = this.parseGitStatus(status.stdout, root, repo.stdout.replace(/\r?\n$/, ''), renames);
		const selected = new Set(paths);
		for (const path of paths) {
			const source = renames.get(path);
			if (source) selected.add(source);
		}
		return { paths: [...selected], entries, renames };
	}

	/** Local branches plus the checked-out ref for the composer branch picker. */
	async gitBranches(cwd?: string): Promise<WorkspaceBranches> {
		const root = await this.workspaceRoot(cwd);
		const prefix = this.gitPrefix(root);
		try {
			await execFileAsync('git', [...prefix, 'rev-parse', '--show-toplevel'], { timeout: 8000, maxBuffer: 1024 * 1024, env: SAFE_GIT_ENV });
		} catch {
			return { isRepository: false, current: null, detached: false, branches: [] };
		}
		const [currentResult, refsResult] = await Promise.all([
			execFileAsync('git', [...prefix, 'branch', '--show-current'], { timeout: 8000, maxBuffer: 64 * 1024, env: SAFE_GIT_ENV }),
			execFileAsync('git', [...prefix, 'for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads'], { timeout: 8000, maxBuffer: 256 * 1024, env: SAFE_GIT_ENV }),
		]);
		const current = currentResult.stdout.trim() || null;
		const branches = refsResult.stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0 && line !== current).sort((a, b) => a.localeCompare(b));
		// Empty --show-current means detached HEAD; keep the branch list usable.
		return { isRepository: true, current, detached: current === null, branches: current ? [current, ...branches] : branches };
		}

	/** Check out an existing local branch. Branch names are matched against
	 * the real ref list, so odd-looking names can never become git flags. */
	async gitCheckout(branch: string): Promise<WorkspaceGitCheckoutResult> {
		if (typeof branch !== 'string' || branch.length === 0 || branch.length > 250 || branch.includes('\0')) throw new Error('无效的分支名');
		const generation = this.commandGeneration, approvedCwd = this.getWorkspace();
		const root = await this.workspaceRoot(approvedCwd);
		const listed = await this.gitBranches(root);
		this.assertCurrentWorkspace(generation, approvedCwd);
		if (!listed.isRepository) throw new Error('当前工作区不是 git 仓库');
		if (!listed.branches.includes(branch)) throw new Error('分支不存在');
		if (listed.current === branch) return { ok: true, branch, previous: listed.current, didChange: false };
		const prefix = this.gitPrefix(root);
		await this.mutateGuard(generation, approvedCwd, root);
		try {
			// `git switch` has no pathspec semantics; names are whitelisted against real refs.
			await execFileAsync('git', [...prefix, 'switch', branch], { timeout: 30000, maxBuffer: 1024 * 1024, env: SAFE_GIT_ENV });
			return { ok: true, branch, previous: listed.current, didChange: true };
		} catch (error) {
			const raw = error instanceof Error ? (error as ExecFileException).stderr : undefined;
			const detail = (typeof raw === 'string' ? raw : undefined)?.trim() || (error instanceof Error ? error.message : String(error));
			return { ok: false, branch, previous: listed.current, issue: parseCheckoutFailure(detail) };
		}
	}

	/** Validates a git pathspec stays inside the workspace and returns a normalized relative path. */
	private validateGitPath(input: string, root: string): string {
		if (typeof input !== 'string' || input.length === 0 || input.length > 4096 || input.includes('\0') || isAbsolute(input)) throw new Error('文件路径无效');
		const candidate = resolve(root, input);
		if (!isBeneath(root, candidate)) throw new Error('文件不属于当前工作区');
		const path = relative(root, candidate);
		if (!path) throw new Error('请选择文件');
		return path.split(sep).join('/');
	}

	private static execDetail(error: unknown): string {
		const raw = error instanceof Error ? (error as ExecFileException).stderr : undefined;
		return (typeof raw === 'string' ? raw : undefined)?.trim() || (error instanceof Error ? error.message : String(error));
	}

	private static gitPushDetail(error: unknown, url: string): string {
		return redactGitDetail(WorkbenchService.execDetail(error), url);
	}

	// A literal pathspec still selects an entire directory. In particular a
	// file replaced by a folder appears as one deletion plus separate new files.
	private async gitStageArgs(root: string, prefix: string[], paths: string[], staged: boolean): Promise<string[]> {
		const conflict = () => new Error('所选路径涉及其他文件，请刷新并分别处理文件和目录的更改');
		if (!staged) {
			const selection = await this.stagedSelection(root, prefix, paths);
			const selected = new Set(selection.paths);
			// Restoring a child from HEAD can silently evict a staged file at
			// its parent, even if the parent did not match the pathspec.
			let restoresChildren = false;
			for (const { path, status } of selection.entries) {
				if (selected.has(path) || status[0] === ' ') continue;
				if (status[0] !== 'D' && selection.paths.some(item => item.startsWith(path + '/') || path.startsWith(item + '/'))) throw conflict();
				if (status[0] === 'D' && selection.paths.some(item => path.startsWith(item + '/'))) restoresChildren = true;
			}
			for (const source of selection.renames.values()) {
				if (!selected.has(source) && selection.paths.some(item => source.startsWith(item + '/'))) restoresChildren = true;
			}
			if (restoresChildren) {
				// Unstage just the newly added file, leaving the former folder's
				// staged deletions for their own rows. Never touch the worktree.
				if (selected.size !== 1 || !selection.entries.some(entry => selected.has(entry.path) && entry.status[0] === 'A')) throw conflict();
				return ['update-index', '--force-remove', '--', ...selection.paths];
			}
			return ['reset', '--quiet', '--', ...selection.paths];
		}
		const selected = new Set(paths);
		const result = await this.gitReadOutput([...prefix, 'ls-files', '--cached', '-z', '--', ...paths], MAX_GIT_STATUS_BYTES, false);
		const indexed = new Set(result.stdout.split('\0').filter(Boolean));
		for (const path of indexed) if (!selected.has(path)) throw conflict();
		// -u stages only the tracked deletion, even if new children appeared.
		if (paths.every(path => indexed.has(path))) return ['add', '-u', '--', ...paths];
		for (const path of paths) {
			const info = await lstat(join(root, path)).catch((error: NodeJS.ErrnoException) => {
				if (error.code === 'ENOENT' && indexed.has(path)) return null;
				throw error;
			});
			if (info?.isDirectory()) throw conflict();
		}
		// Adding a child can also remove an indexed file at its parent path.
		const blocked = await this.gitReadOutput([...prefix, 'ls-files', '--killed', '-z', '--', ...paths], MAX_GIT_STATUS_BYTES, false);
		if (blocked.stdout) throw conflict();
		return ['add', '--', ...paths];
	}

	/** Stage or unstage specific paths (4.5). */
	async gitSetStaged(paths: string[], staged: boolean): Promise<void> {
		if (!Array.isArray(paths) || paths.length === 0 || paths.length > 200 || !paths.every((path) => typeof path === 'string')) throw new Error('文件列表无效');
		const generation = this.commandGeneration, approvedCwd = this.getWorkspace();
		const root = await this.workspaceRoot(approvedCwd);
		this.assertCurrentWorkspace(generation, approvedCwd);
		const relativePaths = paths.map((path) => this.validateGitPath(path, root));
		const prefix = this.gitPrefix(root);
		// Path-scoped reset also handles an unborn HEAD as an empty tree; restore
		// --staged requires an existing commit and cannot unstage initial files.
		const args = await this.gitStageArgs(root, prefix, relativePaths, staged);
		await this.mutateGuard(generation, approvedCwd, root);
		try {
			await execFileAsync('git', [...prefix, ...args], { timeout: 30000, maxBuffer: 1024 * 1024, env: SAFE_GIT_ENV });
		} catch (error) {
			throw new Error(`${staged ? '暂存' : '取消暂存'}失败：${WorkbenchService.execDetail(error)}`);
		}
	}

	// Git may remove an ignored directory or a file blocking a parent directory
	// while restoring a deletion. Neither appears in the selected file's diff.
	private async canRestoreSingleFile(root: string, path: string): Promise<boolean> {
		let current = root;
		const parts = path.split('/');
		for (const [index, part] of parts.entries()) {
			current = join(current, part);
			const entry = await lstat(current).catch((error: NodeJS.ErrnoException) => {
				if (error.code === 'ENOENT') return null;
				throw error;
			});
			if (!entry) return true; // Git can recreate a missing subtree.
			if (index === parts.length - 1) return entry.isFile() || entry.isSymbolicLink();
			if (!entry.isDirectory()) return false;
		}
		return false;
	}

	/** Discard worktree changes (tracked restore / untracked clean) — destructive, caller confirms with the real diff (4.5). */
	async gitDiscard(paths: string[], expectedDiff?: string): Promise<void> {
		if (!Array.isArray(paths) || paths.length === 0 || paths.length > 200 || !paths.every((path) => typeof path === 'string')) throw new Error('文件列表无效');
		const generation = this.commandGeneration;
		const approvedCwd = this.getWorkspace();
		const root = await this.workspaceRoot();
		const relativePaths = paths.map((path) => this.validateGitPath(path, root));
		const prefix = this.gitPrefix(root);
		let changes: WorkspaceGitStatus['entries'];
		try {
			const repositoryRoot = (await execFileAsync('git', [...prefix, 'rev-parse', '--show-toplevel'], { timeout: 8000, env: SAFE_GIT_ENV })).stdout.replace(/\r?\n$/, '');
			// Mutations must never act on a truncated status preview.
			const status = await this.gitReadOutput([...prefix, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...relativePaths], 32 * 1024 * 1024, false, 30000);
			changes = this.parseGitStatus(status.stdout, root, repositoryRoot);
		} catch (error) {
			throw new Error(`丢弃更改失败：${WorkbenchService.execDetail(error)}`);
		}
		const tracked: string[] = [];
		const untracked: string[] = [];
		for (const { status, path } of changes) {
			if (status.includes('?')) untracked.push(path);
			else tracked.push(path);
		}
		// A confirmation covers one tracked file, never a replacement folder
		// or new edits made while the user was reading the preview.
		if (expectedDiff !== undefined) {
			const path = relativePaths[0]!;
			if (!expectedDiff || relativePaths.length !== 1 || tracked.length !== 1 || tracked[0] !== path
				|| untracked.length || await this.gitDiff(path, 'unstaged', root) !== expectedDiff
				|| !await this.canRestoreSingleFile(root, path)) {
				throw new Error('差异已变化，请重新查看并确认');
			}
		}
		if (generation !== this.commandGeneration || approvedCwd !== this.getWorkspace()) throw new Error('工作区已切换，请重试');
		try {
			for (const [args, changedPaths] of [[['restore', '--worktree'], tracked], [['clean', '-f'], untracked]] as const) {
				// Keep expanded directory selections below Windows' command-line limit.
				let batch: string[] = [];
				let length = 0;
				const run = async () => { if (batch.length) await execFileAsync('git', [...prefix, ...args, '--', ...batch], { timeout: 30000, maxBuffer: 1024 * 1024, env: SAFE_GIT_ENV }); };
				for (const path of changedPaths) {
					if (length + path.length + 3 > 6000) { await run(); batch = []; length = 0; }
					batch.push(path); length += path.length + 3;
				}
				await run();
			}
		} catch (error) {
			throw new Error(`丢弃更改失败：${WorkbenchService.execDetail(error)}`);
		}
	}

	/** Recent commit history for the git pane (4.5). */
	async gitLog(limit = 30): Promise<WorkspaceGitLogEntry[]> {
		const capped = Math.min(Math.max(Math.trunc(limit) || 30, 1), 100);
		const root = await this.workspaceRoot();
		const prefix = this.gitPrefix(root);
		try {
			// Git bounds individual fields before emitting them, so oversized commit
			// subjects cannot overflow the complete (at most 100 entry) history.
			const output = (await execFileAsync('git', [...prefix, 'log', `-n${capped}`, '--pretty=format:%H%x1f%h%x1f%<(200,trunc)%an%x1f%aI%x1f%<(1000,trunc)%s'], { timeout: 15000, maxBuffer: 2 * 1024 * 1024, env: SAFE_GIT_ENV })).stdout;
			return output.split('\n').filter((line) => line.trim()).map((line) => {
				const [hash, shortHash, author, date, ...subject] = line.split('\x1f');
				return { hash: hash ?? '', shortHash: shortHash ?? '', author: author?.trimEnd() ?? '', date: date ?? '', subject: subject.join('\x1f').trimEnd() };
			});
		} catch {
			return []; // not a repository or no commits yet
		}
	}

	/**
	 * Commit history with parent topology and local refs for the git graph.
	 * Runs one bounded log plus for-each-ref; both fail soft to an empty graph.
	 */
	async gitGraph(limit = 60): Promise<WorkspaceGitGraphCommit[]> {
		const capped = Math.min(Math.max(Math.trunc(limit) || 60, 1), 200);
		const root = await this.workspaceRoot();
		const prefix = this.gitPrefix(root);
		try {
			const output = (await execFileAsync('git', [...prefix, 'log', `-n${capped}`, '--pretty=format:%H%x1f%h%x1f%<(200,trunc)%an%x1f%aI%x1f%P%x1f%<(1000,trunc)%s'], { timeout: 15000, maxBuffer: 2 * 1024 * 1024, env: SAFE_GIT_ENV })).stdout;
			const commits: WorkspaceGitGraphCommit[] = output.split('\n').filter((line) => line.trim()).map((line) => {
				const [hash, shortHash, author, date, parents, ...subject] = line.split('\x1f');
				return { hash: hash ?? '', shortHash: shortHash ?? '', author: author?.trimEnd() ?? '', date: date ?? '',
					parents: parents ? parents.trim().split(' ').filter(Boolean) : [], subject: subject.join('\x1f').trimEnd(), refs: [] };
			});
			// Local branch tips and HEAD decorate the matching hashes.
			const refs = new Map<string, string[]>();
			const addRef = (hash: string, label: string): void => { const list = refs.get(hash) ?? []; list.push(label); refs.set(hash, list); };
			for (const line of (await execFileAsync('git', [...prefix, 'for-each-ref', '--format=%(objectname) %(refname:lstrip=2)', 'refs/heads'], { timeout: 8000, maxBuffer: 256 * 1024, env: SAFE_GIT_ENV })).stdout.split('\n')) {
				const [hash, ...name] = line.trim().split(' ');
				if (hash && name.length) addRef(hash, name.join(' '));
			}
			try {
				const head = (await execFileAsync('git', [...prefix, 'rev-parse', 'HEAD'], { timeout: 8000, maxBuffer: 256, env: SAFE_GIT_ENV })).stdout.trim();
				// HEAD leads its commit's labels, ahead of the branch names.
				if (head) refs.set(head, ['HEAD', ...(refs.get(head) ?? [])]);
			} catch { /* unborn HEAD keeps plain refs */ }
			for (const commit of commits) commit.refs = (refs.get(commit.hash) ?? []).slice(0, 8);
			return commits;
		} catch {
			return []; // not a repository or no commits yet
		}
	}

	/** Create a local branch, optionally switching to it (4.5). */
	async gitCreateBranch(name: string, checkout: boolean): Promise<void> {
		if (typeof name !== 'string' || name.length === 0 || name.length > 250 || name.includes('\0') || name.startsWith('-')) throw new Error('无效的分支名');
		const generation = this.commandGeneration, approvedCwd = this.getWorkspace();
		const root = await this.workspaceRoot(approvedCwd);
		const prefix = this.gitPrefix(root);
		try {
			await execFileAsync('git', [...prefix, 'check-ref-format', '--branch', name], { timeout: 8000, maxBuffer: 64 * 1024, env: SAFE_GIT_ENV });
		} catch {
			throw new Error('无效的分支名');
		}
		await this.mutateGuard(generation, approvedCwd, root);
		try {
			// Names are validated (no leading '-', check-ref-format) so they cannot become flags; `switch -c` takes no `--` separator.
			await execFileAsync('git', checkout ? [...prefix, 'switch', '-c', name] : [...prefix, 'branch', '--', name], { timeout: 30000, maxBuffer: 1024 * 1024, env: SAFE_GIT_ENV });
		} catch (error) {
			throw new Error(`创建分支失败：${WorkbenchService.execDetail(error)}`);
		}
	}

	/**
	 * Assemble the textual context the LLM sees when generating a commit
	 * message: porcelain status, a diffstat plus a capped full diff versus HEAD,
	 * untracked file names, and recent commit subjects for style matching.
	 */
	async gitCommitContext(): Promise<string> {
		const root = await this.workspaceRoot();
		const prefix = this.gitPrefix(root);
		try {
			await execFileAsync('git', [...prefix, 'rev-parse', '--show-toplevel'], { timeout: 8000, maxBuffer: 1024 * 1024, env: SAFE_GIT_ENV });
		} catch {
			throw new Error('当前工作区不是 git 仓库');
		}
		const [statusResult, statResult, logResult] = await Promise.all([
			this.gitTextPreview([...prefix, 'status', '--porcelain=v1', '--untracked-files=all', '--', '.'], 64 * 1024),
			this.gitTextPreview([...prefix, 'diff', 'HEAD', '--stat', '--no-color', '--no-ext-diff', '--no-textconv', '--', '.'], 32 * 1024).catch(() => ({ stdout: '' })),
			this.gitTextPreview([...prefix, 'log', '--oneline', '-n', '8', '--no-color', '--', '.'], 16 * 1024).catch(() => ({ stdout: '' })),
		]);
		if (!statusResult.stdout.trim()) throw new Error('没有可提交的更改');
		// diff vs HEAD covers staged and unstaged tracked changes; a missing HEAD
		// (unborn branch) degrades to the file list only.
		const diff = await this.gitDiffPreview([...prefix, 'diff', 'HEAD', '--no-color', '--no-ext-diff', '--no-textconv', '--', '.'], 24 * 1024).catch(() => '');
		const sections = [
			`# git status --porcelain\n${statusResult.stdout.trim()}`,
			statResult.stdout.trim() ? `# git diff HEAD --stat\n${statResult.stdout.trim()}` : '',
			diff ? `# git diff HEAD\n${diff}` : '',
			logResult.stdout.trim() ? `# recent commits (style reference)\n${logResult.stdout.trim()}` : '',
		];
		return sections.filter(Boolean).join('\n\n');
	}

	/**
	 * Stage everything and create one commit for the current workspace state.
	 */
	async gitCommit(message: string, approvedCwd = this.getWorkspace()): Promise<string> {
		if (typeof message !== 'string') throw new Error('提交消息无效');
		const trimmed = message.trim();
		if (!trimmed) throw new Error('提交消息不能为空');
		if (trimmed.length > 4000) throw new Error('提交消息过长');
		if (message.includes('\0')) throw new Error('提交消息包含无效字符');
		const generation = this.commandGeneration;
		const root = await this.workspaceRoot();
		if (this.commandGeneration !== generation || this.getWorkspace() !== approvedCwd) {
			throw new Error('工作区已切换，请重新提交');
		}
		const prefix = this.gitPrefix(root);
		try {
			const repositoryRoot = (await execFileAsync('git', [...prefix, 'rev-parse', '--show-toplevel'], { timeout: 8000, env: SAFE_GIT_ENV })).stdout.replace(/\r?\n$/, '');
			if (this.commandGeneration !== generation || this.getWorkspace() !== approvedCwd) throw new Error('工作区已切换，请重新提交');
			if (relative(root, resolve(repositoryRoot))) {
				// commit --only re-reads paths from disk, including ignored files
				// removed from the index. Use the commit dialog's scoped index.
				const scoped = new WorkspaceCommitService(this.getWorkspace);
				try {
					const preview = await scoped.preview({ cwd: approvedCwd, scope: 'all' });
					await this.mutateGuard(generation, approvedCwd, root);
					return await scoped.commit({ id: preview.id, message: trimmed });
				} finally { await scoped.dispose(); }
			}
			// Keep full-repository commits compatible with merge/cherry-pick commits.
			await execFileAsync('git', [...prefix, 'add', '-A', '--', '.'], { timeout: 30000, maxBuffer: 1024 * 1024, env: SAFE_GIT_ENV });
			const commit = await execFileAsync('git', [...prefix, 'commit', '--quiet', '-m', trimmed], { timeout: 30000, maxBuffer: 1024 * 1024, env: SAFE_GIT_ENV });
			const hash = await execFileAsync('git', [...prefix, 'rev-parse', '--short', 'HEAD'], { timeout: 8000, maxBuffer: 256, env: SAFE_GIT_ENV });
			return hash.stdout.trim() || commit.stdout.trim().slice(0, 200);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			// Re-wrap so stderr from git stays actionable (identity missing, hooks, ...).
			throw new Error(`提交失败：${detail}`);
		}
	}

	async gitDiff(relativePath: string, source: 'staged' | 'unstaged' | 'all' = 'all', cwd?: string): Promise<string> {
		if (!['staged', 'unstaged', 'all'].includes(source)) throw new Error('差异来源无效');
		if (typeof relativePath !== 'string' || relativePath.includes('\0') || isAbsolute(relativePath)) throw new Error('文件路径无效');
		const root = await this.workspaceRoot(cwd);
		const prefix = this.gitPrefix(root);
		const candidate = resolve(root, relativePath);
		if (!isBeneath(root, candidate)) throw new Error('文件不属于当前工作区');
		const safePath = relative(root, candidate).split(sep).join('/');
		if (!safePath) throw new Error('请选择文件');
		const status = await execFileAsync('git', [...prefix, 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--', safePath], {
			timeout: 8000, maxBuffer: MAX_PREVIEW_BYTES, env: SAFE_GIT_ENV,
		});
		if (!status.stdout) return '';
		// After rm --cached, porcelain emits both "D " and "??" for the
		// same repository-relative path. A replacement directory ends in "/"
		// and must never be opened as the new contents of the deleted file.
		const [first, second] = status.stdout.split('\0', 2);
		const replacement = first?.startsWith('D  ') && second === `?? ${first.slice(3)}`;
		const untrackedDiff = async (maximumBytes: number) => {
			// The selection may change while Git runs. Resolve against the root
			// captured for this diff, including the same symlink boundary checks.
			const { path } = await this.resolveEntry(safePath, root);
			const details = await stat(path);
			if (!details.isFile()) throw new Error('不是文件');
			const file = await open(path, 'r');
			const bytes = Buffer.alloc(Math.min(details.size, maximumBytes));
			let bytesRead = 0;
			try {
				while (bytesRead < bytes.length) {
					const result = await file.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
					if (result.bytesRead === 0) break;
					bytesRead += result.bytesRead;
				}
			}
			finally { await file.close(); }
			const sample = bytes.subarray(0, bytesRead);
			if (sample.includes(0)) throw new Error('无法预览二进制文件');
			let content: string;
			try {
				// A capped sample may end inside a character. Only defer that final
				// incomplete sequence; invalid bytes and incomplete full files fail.
				content = new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: details.size > bytesRead });
			} catch { throw new Error('文件不是有效的 UTF-8 文本'); }
			const lines = content ? content.replace(/\n$/, '').split('\n') : [];
			const diff = `--- /dev/null\n+++ b/${safePath}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`;
			const preview = Buffer.from(diff, 'utf8');
			return details.size > bytesRead || preview.length > maximumBytes
				? new TextDecoder().decode(preview.subarray(0, maximumBytes), { stream: true }) + this.diffTruncatedNotice(maximumBytes)
				: diff;
		};
		if (status.stdout.startsWith('?? ')) return source === 'staged' ? '' : untrackedDiff(MAX_PREVIEW_BYTES);
		if (replacement && source === 'unstaged') return untrackedDiff(MAX_PREVIEW_BYTES);
		let base: string;
		try {
			const result = await execFileAsync('git', [...prefix, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
				timeout: 8000, maxBuffer: 1024, env: SAFE_GIT_ENV,
			});
			base = result.stdout.trim();
		} catch (error) {
			if (!(error && typeof error === 'object' && 'code' in error && error.code === 1)) throw error;
			// An unborn branch has no HEAD. Git recognizes its empty-tree hash without writing an object.
			// Ask Git for the hash so SHA-256 repositories work as well as SHA-1 repositories.
			const emptyTree = execFileAsync('git', [...prefix, 'hash-object', '-t', 'tree', '--stdin'], {
				timeout: 8000, maxBuffer: 1024, env: SAFE_GIT_ENV,
			});
			emptyTree.child.stdin?.end();
			base = (await emptyTree).stdout.trim();
		}
		const sections: { title: string; args: string[] }[] = [];
		// Include both complete object IDs even when the preview is binary or clipped.
		const diffArgs = [...prefix, 'diff', '--full-index', '--no-ext-diff', '--no-textconv'];
		if (source !== 'unstaged' && status.stdout[0] !== ' ') {
			const paths = status.stdout[0] === 'A' || status.stdout[0] === 'R'
				? (await this.stagedSelection(root, prefix, [safePath])).paths : [safePath];
			sections.push({ title: '已暂存 / Staged', args: [...diffArgs, '--cached', ...(paths.length > 1 ? ['--find-renames'] : []), base, '--', ...paths] });
		}
		if (source !== 'staged' && status.stdout[1] !== ' ') sections.push({ title: '未暂存 / Unstaged', args: [...diffArgs, '--', safePath] });
		const includeReplacement = replacement && source === 'all';
		const maximumBytes = Math.floor(MAX_PREVIEW_BYTES / Math.max(1, sections.length + (includeReplacement ? 1 : 0)));
		const previews = await Promise.all(sections.map(async ({ title, args }) => {
			const preview = await this.gitDiffPreview(args, maximumBytes);
			return preview ? `${title}\n${preview}` : '';
		}));
		if (includeReplacement) previews.push(`未暂存 / Unstaged\n${await untrackedDiff(maximumBytes)}`);
		return previews.filter(Boolean).join('\n');
	}

	private async gitTextPreview(args: string[], maximumBytes: number): Promise<{ stdout: string }> {
		const result = await this.gitReadOutput(args, maximumBytes);
		return { stdout: result.stdout + (result.truncated ? '\n… 输出已截断 / Output truncated.\n' : '') };
	}

	private diffTruncatedNotice(maximumBytes: number): string {
		return maximumBytes === MAX_PREVIEW_BYTES ? DIFF_TRUNCATED_NOTICE
			: DIFF_TRUNCATED_NOTICE.replaceAll('1 MB', `${maximumBytes / 1024} KB`);
	}

	private async gitDiffPreview(args: string[], maximumBytes = MAX_PREVIEW_BYTES): Promise<string> {
		const result = await this.gitReadOutput(args, maximumBytes);
		return result.stdout + (result.truncated ? this.diffTruncatedNotice(maximumBytes) : '');
	}

	private gitReadOutput(args: string[], maximumBytes: number, allowTruncation = true, timeout = 8000): Promise<{ stdout: string; truncated: boolean }> {
		return new Promise((resolve, reject) => {
			const child = spawn('git', args, { env: SAFE_GIT_ENV, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
			const chunks: Buffer[] = [];
			let size = 0;
			let stderr = '';
			let truncated = false;
			let timedOut = false;
			let settled = false;
			const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
			const finish = (error?: Error, text?: string): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (error) reject(error);
				else resolve({ stdout: text ?? '', truncated });
			};
			child.stdout.on('data', (value: Buffer) => {
				if (truncated) return;
				const remaining = maximumBytes - size;
				if (value.length > remaining) {
					if (remaining > 0) chunks.push(value.subarray(0, remaining));
					size = maximumBytes;
					truncated = true;
					child.kill();
				} else {
					chunks.push(value);
					size += value.length;
				}
			});
			child.stderr.on('data', (value: Buffer) => { stderr = (stderr + value.toString('utf8')).slice(-4096); });
			child.on('error', (error) => finish(error));
			child.on('close', (code) => {
				if (timedOut) return finish(new Error('Git 输出读取超时'));
				if (truncated && !allowTruncation) return finish(new Error('Git 状态超出安全读取限制，请缩小文件选择范围后重试 / Git status exceeds the safe limit; select fewer files.'));
				if (!truncated && code !== 0) return finish(new Error(stderr.trim() || `Git exited with code ${code}`));
				const output = new TextDecoder().decode(Buffer.concat(chunks, size), { stream: truncated });
				finish(undefined, output);
			});
		});
	}

	/** A native confirmation can stay open across a trip to another project and back. */
	get workspaceGeneration(): number { return this.commandGeneration; }

	async startCommand(command: string, approvedCwd = this.getWorkspace(), deliver?: (batch: WorkspaceCommandEvent[]) => void): Promise<string> {
		if (this.shutdown) throw new Error('工作台已关闭');
		if (this.resettingCommands) throw new Error('工作区已切换，请重新运行命令');
		if (typeof command !== 'string' || !command.trim() || command.length > 4000) throw new Error('命令无效或过长');
		if (this.commands.size >= 4) throw new Error('同时最多运行 4 条命令');
		const generation = this.commandGeneration;
		const cwd = await this.workspaceRoot();
		if (this.shutdown || this.commandGeneration !== generation || this.getWorkspace() !== approvedCwd) {
			throw new Error('工作区已切换，请重新运行命令');
		}
		if (this.commands.size >= 4) throw new Error('同时最多运行 4 条命令');
		const id = randomUUID();
		// Unlike the interactive PTY, this panel has no input channel. Leave
		// stdin at EOF so a command reading to the end cannot wait forever.
		const child = process.platform === 'win32'
			? spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-Command', `$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n${command}`], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
			: spawn('/bin/sh', ['-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
		if (!child.stdout || !child.stderr) {
			// A failed spawn can return no pipes and emit its error on the next tick.
			child.once('error', () => {});
			if (child.pid) child.kill();
			throw new Error('命令进程管道创建失败');
		}
		this.commands.set(id, child);
		let bytes = 0;
		let stopped = false;
		let batch: WorkspaceCommandEvent[] = [];
		let buffered = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const flush = () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
			const events = batch;
			batch = [];
			buffered = 0;
			if (deliver) deliver(events);
			else for (const event of events) this.emit(event);
		};
		const fail = (message: string, stop: boolean) => {
			if (stopped) return;
			stopped = true;
			batch.push({ id, type: 'error', data: message });
			flush();
			if (stop) void this.stopCommand(id);
		};
		const forward = (type: 'stdout' | 'stderr', value: string): void => {
			if (stopped) return;
			bytes += Buffer.byteLength(value);
			if (bytes > MAX_COMMAND_OUTPUT_BYTES) {
				fail('输出超过 1 MB，命令已停止', true);
				return;
			}
			// Batch IPC even when pipes alternate, but only concatenate adjacent
			// writes from the same pipe so stderr highlighting stays accurate.
			const last = batch.at(-1);
			if (last?.type === type) last.data += value;
			else batch.push({ id, type, data: value });
			buffered += value.length;
			if (buffered >= 16 * 1024 || batch.length >= 128) flush();
			else timer ??= setTimeout(flush, 16);
		};
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (value: string) => forward('stdout', value));
		child.stderr.on('data', (value: string) => forward('stderr', value));
		child.stdout.on('error', error => fail(error.message, true));
		child.stderr.on('error', error => fail(error.message, true));
		child.on('error', error => fail(error.message, false));
		// "exit" can precede the last stdout/stderr chunks; close ends the output stream.
		child.once('close', code => {
			this.commands.delete(id);
			stopped = true;
			batch.push({ id, type: 'exit', code });
			flush();
		});
		return id;
	}

	async stopCommand(id: string): Promise<void> {
		const stopping = this.stoppingCommands.get(id);
		if (stopping) return stopping;
		const child = this.commands.get(id);
		if (!child) return;
		// Keep the command tracked while termination runs, so reset can await an in-flight stop.
		const pending = (async () => {
			if (process.platform === 'win32' && child.pid) {
				try { await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { timeout: 5000, windowsHide: true }); }
				catch { child.kill(); }
			} else if (process.platform !== 'win32' && child.pid) {
				// A detached Unix shell owns its process group, including spawned commands.
				try { process.kill(-child.pid, 'SIGTERM'); }
				catch { child.kill('SIGTERM'); }
			} else child.kill('SIGTERM');
		})().finally(() => { this.stoppingCommands.delete(id); });
		this.stoppingCommands.set(id, pending);
		return pending;
	}

	async reset(): Promise<void> {
		this.directoryIndex = undefined;
		this.commandGeneration += 1;
		this.resettingCommands++;
		try {
			const stops = [...this.commands.keys()].map((id) => this.stopCommand(id));
			await Promise.allSettled([...stops, ...this.stoppingCommands.values()]);
			if (this.safeHooksPath) {
				const target = resolve(this.safeHooksPath);
				// Detach first: a git call during the removal creates a fresh directory.
				this.safeHooksPath = null;
				if (isBeneath(resolve(tmpdir()), target) && basename(target).startsWith('pi-desktop-no-git-hooks-')) {
					try { await rm(target, { recursive: true, force: true }); }
					catch { /* A stale empty temporary directory does not affect the workspace. */ }
				}
			}
		} finally { this.resettingCommands--; }
	}

	dispose(): Promise<void> {
		// A system file write can still be between replacement and truncation.
		// Finish all accepted saves before invalidating their workspace generation.
		return this.shutdown ??= this.fileWrites.then(() => this.reset());
	}
}
