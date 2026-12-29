import { readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { join, resolve } from 'node:path';
import type { WorkspaceChangeEvent } from '@pidesktop/shared';

/**
 * Workspace change signal for the workbench (ZCode gitAutoRefresh): one
 * debounced event tells the renderer to re-read the file tree and/or Git
 * status. No file contents or paths cross IPC; the renderer re-reads through
 * the existing bounded services.
 *
 * Windows and macOS watch the tree recursively with native APIs. Linux
 * recursive watching walks every directory (node_modules), so it watches only
 * the workspace root and its .git directory, like ZCode.
 */

const DEBOUNCE_MS = 400;
// Dependency and build folders churn during installs/builds without changing what
// the tree pane shows at the top level. Git metadata is filtered separately:
// e.g. a branch named target/feature is unrelated to build output.
const IGNORED_SEGMENTS = new Set(['node_modules', '.pnpm-store', '.next', '.turbo', '.cache', '__pycache__', '.venv', 'target']);
const GIT_STATUS_FILES = new Set(['HEAD', 'index', 'MERGE_HEAD', 'packed-refs', 'config', 'config.worktree']);

/** Classifies a watcher filename (relative, either separator) as file-tree and/or Git relevant. */
export function classifyWorkspaceChange(filename: string | null): { files: boolean; git: boolean } | null {
	// Some platforms omit the filename; treat it as a change to everything.
	if (!filename) return { files: true, git: true };
	const segments = filename.split(/[\\/]+/).filter(Boolean);
	if (segments[0] === '.git') {
		const inner = segments.slice(1).join('/');
		if (!inner || GIT_STATUS_FILES.has(inner) || inner.startsWith('refs/')) return { files: false, git: true };
		return null;
	}
	if (segments.some((segment) => IGNORED_SEGMENTS.has(segment))) return null;
	// Working-tree edits change both the tree and the Git status.
	return { files: true, git: true };
}

const MAX_GIT_POINTER_BYTES = 8192;

function isUnsafeGitPointerPath(value: string): boolean {
	return /[\u0000-\u001f\u007f]/.test(value) || /^[\\/]{2}/.test(value);
}

function resolveGitDirectories(workspaceCwd: string): { gitDir: string; commonDir: string; external: boolean } | null {
	const dotGit = join(workspaceCwd, '.git');
	let info;
	try { info = statSync(dotGit); } catch { return null; }
	if (info.isDirectory()) return { gitDir: dotGit, commonDir: dotGit, external: false };
	if (!info.isFile() || info.size > MAX_GIT_POINTER_BYTES) return null;
	try {
		const raw = readFileSync(dotGit, 'utf8');
		const match = /^gitdir:\s*(.+)$/im.exec(raw);
		const rawGitDir = match?.[1]?.trim();
		if (!rawGitDir || isUnsafeGitPointerPath(rawGitDir)) return null;
		const gitDir = resolve(workspaceCwd, rawGitDir);
		if (isUnsafeGitPointerPath(gitDir)) return null;
		let commonDir = gitDir;
		try {
			const commonPath = join(gitDir, 'commondir');
			const commonInfo = statSync(commonPath);
			if (commonInfo.isFile() && commonInfo.size <= MAX_GIT_POINTER_BYTES) {
				const commonRaw = readFileSync(commonPath, 'utf8').trim();
				if (commonRaw && !isUnsafeGitPointerPath(commonRaw)) {
					const resolvedCommon = resolve(gitDir, commonRaw);
					if (!isUnsafeGitPointerPath(resolvedCommon)) commonDir = resolvedCommon;
				}
			}
		} catch { /* submodule or non-worktree gitdir file without commondir */ }
		return { gitDir, commonDir, external: true };
	} catch {
		return null;
	}
}

export function createWorkspaceWatcher(emit: (event: WorkspaceChangeEvent) => void, platform: NodeJS.Platform = process.platform) {
	let watchers: FSWatcher[] = [];
	let cwd: string | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let pending = { files: false, git: false };

	const flush = (): void => {
		timer = null;
		if (!cwd || (!pending.files && !pending.git)) return;
		emit({ cwd, files: pending.files, git: pending.git });
		pending = { files: false, git: false };
	};
	const record = (prefix: string, filename: string | Buffer | null): void => {
		const name = filename === null ? null : prefix + String(filename);
		const change = classifyWorkspaceChange(name);
		if (!change) return;
		pending = { files: pending.files || change.files, git: pending.git || change.git };
		timer ??= setTimeout(flush, DEBOUNCE_MS);
	};
	const open = (path: string, prefix: string, recursive: boolean): void => {
		try {
			const watcher = watch(path, { recursive, persistent: false }, (_event, filename) => record(prefix, filename));
			// A deleted or inaccessible directory ends its watcher; refresh still works manually.
			watcher.on('error', () => { watcher.close(); watchers = watchers.filter((item) => item !== watcher); });
			watchers.push(watcher);
		} catch { /* .git may not exist; the root may be unreadable */ }
	};

	return {
		/** Watches `next` (or stops with null). Calling again with the same path is a no-op. */
		watch(next: string | null): void {
			if (next === cwd) return;
			this.stop();
			cwd = next;
			if (!next) return;
			const recursive = platform !== 'linux';
			open(next, '', recursive);
			const gitDirs = resolveGitDirectories(next);
			if (gitDirs) {
				if (recursive) {
					if (gitDirs.external) {
						// Worktrees/submodules store HEAD/index outside <cwd>; watch them directly.
						open(gitDirs.gitDir, '.git/', true);
						if (gitDirs.commonDir !== gitDirs.gitDir) {
							open(gitDirs.commonDir, '.git/', false);
							open(join(gitDirs.commonDir, 'refs'), '.git/refs/', true);
						}
					}
				} else {
					open(gitDirs.gitDir, '.git/', false);
					if (gitDirs.commonDir !== gitDirs.gitDir) open(gitDirs.commonDir, '.git/', false);
					open(join(gitDirs.commonDir, 'refs'), '.git/refs/', false);
					open(join(gitDirs.commonDir, 'refs', 'heads'), '.git/refs/heads/', false);
				}
			}
		},
		stop(): void {
			for (const watcher of watchers) watcher.close();
			watchers = [];
			if (timer) clearTimeout(timer);
			timer = null;
			pending = { files: false, git: false };
			cwd = null;
		},
	};
}
