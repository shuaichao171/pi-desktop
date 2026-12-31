import type { BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { ExtensionFactory, SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent';
import type { UiFileChange, UiFileChangesView, UiFileCheckpoint, UiFileDiff, UiFileDiffScope } from '@pidesktop/shared';
import { FileCheckpoint, editRewindSuffix, type CheckpointRecord } from './fileCheckpoint.ts';
import { activeRunIdFromEntries, readConversationRuns } from './conversationRuns.ts';

const execFileAsync = promisify(execFile);
const ENTRY_TYPE = 'pi-desktop:file-changes-v1';
const UNCERTAIN_SHELL = '并发或不完整 Shell 扫描，无法准确归因';
const PARTIAL_SCAN = '文件扫描未覆盖整个项目，未列出的改动不在撤销范围内。';
const MAX_FILE_BYTES = 64 * 1024;
const MAX_HASH_BYTES = 8 * 1024 * 1024;
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_DIFF_CHARS = 96 * 1024;
const MAX_SCAN_FILES = 3000;
// A full baseline must not crowd out all confirmed additions. They share
// the ordinary byte budgets and cannot displace a captured preimage.
const MAX_EXTRA_ADDITIONS = 200;
const MAX_SCAN_TEXT = 4 * 1024 * 1024;
const MAX_SAVED_FILES = 1000;
const MAX_SAVED_TEXT = 2 * 1024 * 1024;
/** A file touched this recently may change again without a new timestamp, so it is always read again. */
const TIMESTAMP_SETTLE_MS = 3000;
const SKIP_DIRECTORIES = new Set(['.git', 'node_modules', '.pnpm', 'out', 'dist', 'release', '.cache', '.next', 'coverage', '__pycache__']);

type FileState = { exists: boolean; fingerprint: string; text: string | null; mode?: number; preview?: UiFileChange['preview'] };
type SavedFile = { path: string; before: FileState; after: FileState; uncertainShell?: true };
/** What a file held while its metadata had `signature`. `complete` is false when only the text budget hid its text. */
type ObservedFile = { signature: string; size: number; state: FileState; complete: boolean };
// null means the ignored-name scan failed independently of the normal file scan.
type Listing = { paths: string[]; complete: boolean; excluded?: string[] | null };
type ToolBaseline = { sessionId: string; broad: boolean; complete: boolean; partial: boolean; candidates: Set<string> | null; files: Map<string, FileState> };
type PendingTool = { concurrent: boolean; baseline?: ToolBaseline };
type BranchSnapshot = { branch: SessionEntry[]; entryRuns: ReadonlyMap<string, string> };
const missing = (): FileState => ({ exists: false, fingerprint: 'missing', text: '' });

const signatureOf = (info: BigIntStats): string => [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(':');

/** Paths are display-only and must never cause reads outside the workspace. */
function relativeFilePath(cwd: string, input: unknown): string | null {
	if (typeof input !== 'string' || !input || /[\u0000-\u001f\u007f]/.test(input)) return null;
	const path = relative(cwd, resolve(cwd, input));
	if (!path || isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`) || path.split(sep).includes('.git')) return null;
	return path.split(sep).join('/');
}

const candidateKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;

/** A path absent from the captured files may have been ignored, unreadable or
 * outside the scan budget. Never invent a missing preimage for those paths. */
function canAssumeNew(path: string, baseline: ToolBaseline): boolean {
	if (!baseline.complete || !baseline.candidates) return false;
	let key = candidateKey(path);
	while (!baseline.candidates.has(key)) {
		const slash = key.lastIndexOf('/');
		if (slash < 0) return true;
		key = key.slice(0, slash);
	}
	return false;
}

function validState(value: unknown): value is FileState {
	if (!value || typeof value !== 'object') return false;
	const state = value as FileState;
	return typeof state.exists === 'boolean' && typeof state.fingerprint === 'string' && state.fingerprint.length <= 200 &&
		(state.text === null || (typeof state.text === 'string' && state.text.length <= MAX_FILE_BYTES)) &&
		(state.preview === undefined || ['binary', 'too-large', 'unavailable'].includes(state.preview));
}

/** One tracker belongs to one SDK session manager and is recreated with its runtime. */
export class SessionFileChanges {
	private readonly cwd: string;
	private readonly manager: SessionManager;
	private readonly changed: (view: UiFileChangesView) => void;
	private readonly files = new Map<string, SavedFile>();
	private readonly pending = new Map<string, PendingTool>();
	/** Files seen by the last shell scan; unchanged ones are not read again before and after every command. */
	private readonly observed = new Map<string, ObservedFile>();
	private workspaceReal: string | null = null;
	private savedText = 0;
	/** Per-turn aggregates in first-change order; runId null groups pre-run-tracking records. */
	private readonly turns: { runId: string | null; files: Map<string, SavedFile> }[] = [];
	private readonly turnsByRun = new Map<string, { runId: string | null; files: Map<string, SavedFile> }>();
	private readonly diffCache = new WeakMap<SavedFile, UiFileDiff>();
	private readonly checkpoint: FileCheckpoint;
	private pendingTreeAction: { targetId: string; apply(): Promise<void>; failed: boolean; error?: unknown } | null = null;

	constructor(cwd: string, manager: SessionManager, changed: (view: UiFileChangesView) => void, snapshot?: BranchSnapshot) {
		this.cwd = cwd;
		this.manager = manager;
		this.changed = changed;
		this.checkpoint = new FileCheckpoint(cwd, manager);
		this.load(snapshot);
	}

	readonly extension: ExtensionFactory = (pi) => {
		// This inline extension is loaded last. Earlier extension vetoes run before
		// any file write; a failed file transaction also vetoes the tree change.
		pi.on('session_before_tree', async (event) => {
			const pending = this.pendingTreeAction;
			if (!pending || event.preparation.targetId !== pending.targetId) return;
			try { await pending.apply(); }
			catch (error) { pending.failed = true; pending.error = error; return { cancel: true }; }
		});
		pi.on('agent_start', async () => { await this.checkpoint.begin(); });
		pi.on('agent_end', async () => { await this.checkpoint.complete(); });
		// Inline extensions follow user extensions. The awaited tool_call hook
		// sees validated arguments after their mutations, before actual execution.
		pi.on('tool_call', async (event) => { await this.beforeTool(event.toolCallId, event.toolName, event.input); });
		pi.on('tool_execution_end', async (event) => { await this.afterTool(event.toolCallId); });
	};
	getCheckpoint() { return this.checkpoint.preview(); }
	rewindCheckpoint(request: { id: string; version: string }) { return this.checkpoint.rewind(request); }
	async withBeforeTree<T>(targetId: string, apply: () => Promise<void>, navigate: () => Promise<T>): Promise<T> {
		if (this.pendingTreeAction) throw new Error('会话文件回退正在进行');
		const pending = { targetId, apply, failed: false, error: undefined as unknown };
		this.pendingTreeAction = pending;
		try {
			const result = await navigate();
			if (pending.failed) throw pending.error;
			return result;
		} finally { this.pendingTreeAction = null; }
	}

	/** Historical-turn rewind preview for message editing (edit-rewind). */
	async editRewindPreview(entryId: string): Promise<UiFileCheckpoint | null> {
		if (typeof entryId !== 'string' || !entryId) return null;
		const built = this.buildEditRewind(entryId);
		if (!built || !built.files.length) return null;
		return this.checkpoint.saveEditRewind(entryId, built.files, built.warning);
	}
	rewindEditCheckpoint(entryId: string, request: { id: string; version: string }) { return this.checkpoint.rewind(request, editRewindSuffix(entryId)); }

	/** Parse and validate one persisted file-changes entry payload. */
	private readEntryFiles(data: unknown): SavedFile[] {
		if (!data || typeof data !== 'object') return [];
		const files = (data as { files?: unknown }).files;
		if (!Array.isArray(files) || files.length > MAX_SAVED_FILES) return [];
		const result: SavedFile[] = [];
		for (const value of files) {
			if (!value || typeof value !== 'object') continue;
			const record = value as SavedFile;
			const path = relativeFilePath(this.cwd, record.path);
			if (!path || path !== record.path || !validState(record.before) || !validState(record.after)) continue;
			result.push({ path, before: { ...record.before }, after: { ...record.after }, ...(record.uncertainShell === true && { uncertainShell: true }) });
		}
		return result;
	}

	/** Synthesize per-file before/after states at a historical user entry from branch records. */
	private buildEditRewind(entryId: string): { files: CheckpointRecord[]; warning?: string } | null {
		const branch = this.manager.getBranch();
		const target = branch.findIndex((entry) => entry.id === entryId && entry.type === 'message' && entry.message.role === 'user');
		if (target < 0) return null;
		const atEntry = new Map<string, SavedFile>();
		const touched = new Map<string, CheckpointRecord>();
		let partial = false;
		branch.forEach((entry, index) => {
			if (entry.type !== 'custom' || entry.customType !== ENTRY_TYPE) return;
			if (index > target && (entry.data as { partial?: unknown } | null)?.partial === true) partial = true;
			const records = this.readEntryFiles(entry.data);
			for (const record of records) {
				const key = candidateKey(record.path);
				if (index <= target) { atEntry.set(key, record); continue; }
				const existing = touched.get(key);
				if (existing) {
					if (record.uncertainShell) existing.reason ??= UNCERTAIN_SHELL;
					// A new baseline that is neither the cumulative preimage nor the
					// last captured result contains edits outside this tool chain.
					if (record.before.fingerprint !== existing.before.fingerprint && record.before.fingerprint !== existing.after.fingerprint) {
						existing.reason ??= '修改链中存在外部改动，无法安全还原该文件';
					}
					existing.path = record.path;
					existing.after = { ...record.after }; continue;
				}
				// A contiguous edit chain crossing the entry hides the exact intermediate
				// state; restoring the pre-chain baseline would discard work that
				// predates the edit point.
				const previous = atEntry.get(key);
				const crossing = previous?.before.fingerprint === record.before.fingerprint && previous.after.fingerprint !== record.before.fingerprint;
				touched.set(key, {
					path: record.path,
					before: { ...record.before },
					after: { ...record.after },
					...(record.uncertainShell ? { reason: UNCERTAIN_SHELL } : crossing ? { reason: '编辑点位于连续修改链中间，无法精确还原该文件' } : {}),
				});
			}
		});
		const files = [...touched.values()].slice(0, 500);
		for (const file of files) {
			for (const state of [file.before, file.after]) {
					if (state.text !== null && state.exists && createHash('sha256').update(Buffer.from(state.text)).digest('hex') !== state.fingerprint) {
						state.text = null;
						file.reason ??= '文本编码无法无损还原原始字节';
					}
			}
			if (file.before.text === null || file.after.text === null) file.reason ??= '二进制、超大或未完整捕获的文件，无法自动还原';
		}
		const warning = touched.size > 500 ? '超过 500 个文件，仅列出前 500 个；未列出的改动不在回退范围内。' : partial ? PARTIAL_SCAN : undefined;
		return { files, ...(warning && { warning }) };
	}

	/** Share the branch and run membership used to construct the history window. */
	restore(snapshot?: BranchSnapshot): UiFileChangesView {
		return this.view(this.load(snapshot));
	}

	private load(snapshot?: BranchSnapshot): SessionEntry[] {
		this.pending.clear();
		this.files.clear();
		this.turns.length = 0;
		this.turnsByRun.clear();
		this.savedText = 0;
		const branch = snapshot?.branch ?? this.manager.getBranch();
		const entryRuns = snapshot?.entryRuns ?? readConversationRuns(branch).entryRuns;
		for (const entry of branch) {
			if (entry.type !== 'custom' || entry.customType !== ENTRY_TYPE) continue;
			const runId = entryRuns.get(entry.id) ?? null;
			for (const record of this.readEntryFiles(entry.data)) {
				const key = candidateKey(record.path);
				if (!this.files.has(key) && this.files.size >= MAX_SAVED_FILES) continue;
				// Persisted records store the merged conversation baseline. The raw
				// per-tool preimage is recovered from chain contiguity so every turn
				// replays with its own starting state (legacy entries included).
				const previous = this.files.get(key);
				const rawBefore = previous && previous.before.fingerprint === record.before.fingerprint ? previous.after : record.before;
				this.applyTurn(this.saveRecord(record), rawBefore, runId);
			}
		}
		return branch;
	}

	snapshot(): UiFileChange[] {
		return this.itemsOf(this.files);
	}

	/** Conversation summary plus per-turn groups for turn-level settlement cards. */
	view(branch = this.manager.getBranch()): UiFileChangesView {
		return {
			items: this.itemsOf(this.files),
			turns: this.turns
				.map((bucket) => ({ runId: bucket.runId, items: this.itemsOf(bucket.files) }))
				.filter((turn) => turn.items.length > 0),
			activeRunId: activeRunIdFromEntries(branch),
		};
	}

	/** Lazily computed diffs for one scope; patch text is never pushed with events. */
	diffs(scope: UiFileDiffScope): UiFileDiff[] {
		const files = scope.kind === 'conversation' ? this.files : this.turnsByRun.get(scope.runId)?.files;
		if (!files) return [];
		const diffs: UiFileDiff[] = [];
		for (const record of files.values()) {
			if (record.before.fingerprint === record.after.fingerprint) continue;
			let diff = this.diffCache.get(record);
			if (!diff) this.diffCache.set(record, diff = toDiff(record));
			diffs.push({ ...diff });
		}
		return diffs.sort((a, b) => a.path.localeCompare(b.path));
	}

	private itemsOf(files: Map<string, SavedFile>): UiFileChange[] {
		const items: UiFileChange[] = [];
		for (const record of files.values()) {
			if (record.before.fingerprint === record.after.fingerprint) continue;
			items.push(toChange(record));
		}
		return items.sort((a, b) => a.path.localeCompare(b.path));
	}

	/** Turn-scoped aggregate: the conversation rule, with the chain restarting each turn. */
	private applyTurn(record: SavedFile, rawBefore: FileState, runId: string | null): void {
		const key = runId ?? '';
		let bucket = this.turnsByRun.get(key);
		if (!bucket) {
			bucket = { runId, files: new Map<string, SavedFile>() };
			this.turnsByRun.set(key, bucket);
			this.turns.push(bucket);
		}
		const fileKey = candidateKey(record.path);
		const previous = bucket.files.get(fileKey);
		const initial = previous?.after.fingerprint === rawBefore.fingerprint ? previous.before : rawBefore;
		bucket.files.set(fileKey, { path: record.path, before: { ...initial }, after: record.after });
	}

	async beforeTool(id: string, tool: string, args: unknown): Promise<void> {
		const sessionId = this.manager.getSessionId();
		const pending: PendingTool = { concurrent: this.pending.size > 0 };
		try {
			const broad = tool === 'bash' || tool === 'powershell';
			if (!broad && tool !== 'edit' && tool !== 'write') return;
			const path = !broad && args && typeof args === 'object' ? relativeFilePath(this.cwd, (args as { path?: unknown }).path) : null;
			if (!broad && !path) return;
			// Remember overlaps throughout both scans, regardless of which tool finishes first.
			for (const active of this.pending.values()) active.concurrent = true;
			if (this.pending.size >= 16) { this.checkpoint.uncovered(PARTIAL_SCAN); return; }
			this.pending.set(id, pending);
			const listing: Listing = broad ? await this.listFiles(true) : { paths: [path!], complete: true };
			const files = await this.capture(listing.paths, broad);
			if (sessionId !== this.manager.getSessionId() || this.pending.get(id) !== pending) return;
			// Enumerating names and successfully reading contents are distinct.
			// Unreadable preimages must still count as existing names.
			const partial = !listing.complete || listing.excluded === null || files.size < listing.paths.length;
			if (partial) this.checkpoint.uncovered(PARTIAL_SCAN);
			const candidates = listing.excluded === null ? null : new Set(listing.paths.map(candidateKey));
			for (const path of listing.excluded ?? []) candidates?.add(candidateKey(path));
			pending.baseline = { sessionId, broad, complete: listing.complete, partial, candidates, files };
		} catch { /* Change previews must never prevent a tool from running. */ }
		finally { if (!pending.baseline && this.pending.get(id) === pending) this.pending.delete(id); }
	}

	async afterTool(id: string): Promise<void> {
		const pending = this.pending.get(id);
		if (!pending?.baseline) return;
		const baseline = pending.baseline;
		delete pending.baseline;
		try {
			if (baseline.sessionId !== this.manager.getSessionId()) return;
			const paths = [...baseline.files.keys()];
			const baselineKeys = new Set(paths.map(candidateKey));
			let complete = baseline.complete;
			if (baseline.broad) {
				const listing = await this.listFiles();
				complete &&= listing.complete;
				for (const path of listing.paths) {
					const key = candidateKey(path);
					if (!baselineKeys.has(key) && canAssumeNew(path, baseline)) {
						baselineKeys.add(key);
						paths.push(path);
					}
				}
			}
			const after = await this.capture(paths, baseline.broad, baseline.files.size);
			if (baseline.sessionId !== this.manager.getSessionId() || this.pending.get(id) !== pending) return;
			let partial = baseline.partial || !complete || after.size < paths.length;
			if (partial) this.checkpoint.uncovered(PARTIAL_SCAN);
			const uncertainShell = baseline.broad && (!complete || pending.concurrent);
			const runId = activeRunIdFromEntries(this.manager.getBranch());
			const updates: SavedFile[] = [];
			for (const path of paths) {
				const before = baseline.files.get(path) ?? missing();
				const current = after.get(path);
				// An inaccessible/symlink replacement does not authorize reading its target.
				if (!current || before.fingerprint === current.fingerprint) continue;
				this.checkpoint.record(path, before, current, uncertainShell ? UNCERTAIN_SHELL : undefined);
				const fileKey = candidateKey(path);
				const previous = this.files.get(fileKey);
				if (!previous && this.files.size >= MAX_SAVED_FILES) { partial = true; continue; }
				// Preserve the first baseline across contiguous tool edits. If another
				// actor changed the file between tools, rebase before attributing new edits.
				const initial = previous?.after.fingerprint === before.fingerprint ? previous.before : before;
				const record = this.saveRecord({ path, before: { ...initial }, after: current, ...(uncertainShell && { uncertainShell: true }) });
				this.applyTurn(record, before, runId);
				updates.push(record);
			}
			if (!updates.length && !partial) return;
			this.manager.appendCustomEntry(ENTRY_TYPE, { files: updates, ...(partial && { partial: true }) });
			if (updates.length) this.changed(this.view());
		} catch { /* A failed preview must not replace the actual tool result. */ }
		finally { if (this.pending.get(id) === pending) this.pending.delete(id); }
	}


	private saveRecord(record: SavedFile): SavedFile {
		const key = candidateKey(record.path);
		const previous = this.files.get(key);
		this.savedText -= (previous?.before.text?.length ?? 0) + (previous?.after.text?.length ?? 0);
		for (const state of [record.before, record.after]) {
			if (state.text && this.savedText + state.text.length > MAX_SAVED_TEXT) { state.text = null; state.preview = 'too-large'; }
			this.savedText += state.text?.length ?? 0;
		}
		this.files.set(key, record);
		return record;
	}

	private async capture(paths: string[], scan: boolean, preimages = 0): Promise<Map<string, FileState>> {
		const result = new Map<string, FileState>();
		let textBytes = 0;
		let cursor = 0;
		const budget = { bytes: 0 };
		const selected = paths.slice(0, Math.max(MAX_SCAN_FILES, preimages + MAX_EXTRA_ADDITIONS));
		if (scan) {
			const current = new Set(selected);
			for (const path of this.observed.keys()) if (!current.has(path)) this.observed.delete(path);
		}
		await Promise.all(Array.from({ length: 8 }, async () => {
			while (cursor < selected.length) {
				const path = selected[cursor++]!;
				const state = await this.readState(path, textBytes < MAX_SCAN_TEXT, budget, scan);
				if (!state) continue;
				if (state.text && textBytes + state.text.length > MAX_SCAN_TEXT) {
					state.text = null;
					state.preview = 'too-large';
				}
				textBytes += state.text?.length ?? 0;
				result.set(path, state);
			}
		}));
		return result;
	}

	/** Shell scans reuse the state of files whose identity, size and timestamps did not move. */
	private async readState(path: string, includeText: boolean, budget: { bytes: number }, scan: boolean): Promise<FileState | null> {
		if (!scan) return (await this.readFile(path, includeText, budget))?.state ?? null;
		const known = this.observed.get(path);
		if (known && (known.complete || !includeText) && budget.bytes + known.size <= MAX_SCAN_BYTES) {
			const info = await lstat(resolve(this.cwd, path), { bigint: true }).catch(() => null);
			if (info?.isFile() && signatureOf(info) === known.signature) {
				if (budget.bytes + known.size > MAX_SCAN_BYTES) return null;
				budget.bytes += known.size;
				return includeText || known.state.text === null ? { ...known.state } : { ...known.state, text: null, preview: 'too-large' };
			}
		}
		const startedAt = Date.now();
		const read = await this.readFile(path, includeText, budget);
		this.observed.delete(path);
		if (!read) return null;
		if (read.info) {
			const size = Number(read.info.size);
			const newest = Math.max(Number(read.info.mtimeMs), Number(read.info.ctimeMs));
			if (startedAt - newest >= TIMESTAMP_SETTLE_MS) {
				this.observed.set(path, { signature: signatureOf(read.info), size, state: { ...read.state },
					complete: read.state.text !== null || read.state.preview !== 'too-large' || size > MAX_FILE_BYTES });
			}
		}
		return read.state;
	}

	/** `info` is taken before the content is read, so a concurrent write always invalidates it. */
	private async readFile(path: string, includeText: boolean, budget: { bytes: number }): Promise<{ state: FileState; info?: BigIntStats } | null> {
		let handle: Awaited<ReturnType<typeof open>> | undefined;
		try {
			this.workspaceReal ??= await realpath(this.cwd);
			const absolute = resolve(this.cwd, path);
			let current = this.cwd;
			for (const part of path.split('/')) {
				current = resolve(current, part);
				try { if ((await lstat(current)).isSymbolicLink()) return null; }
				catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: missing() }; throw error; }
			}
			const target = await realpath(absolute);
			const rel = relative(this.workspaceReal, target);
			if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return null;
			handle = await open(absolute, 'r');
			const info = await handle.stat({ bigint: true });
			if (!info.isFile()) return null;
			const size = Number(info.size);
			const openedTarget = await realpath(absolute);
			const openedRel = relative(this.workspaceReal, openedTarget);
			const currentInfo = await lstat(absolute, { bigint: true });
			if (isAbsolute(openedRel) || openedRel === '..' || openedRel.startsWith(`..${sep}`) || currentInfo.isSymbolicLink() || currentInfo.ino !== info.ino || currentInfo.dev !== info.dev) return null;
			if (size > MAX_HASH_BYTES || budget.bytes + size > MAX_SCAN_BYTES) return null;
			budget.bytes += size;
			if (size > MAX_FILE_BYTES) {
				const hash = createHash('sha256');
				const chunk = Buffer.alloc(64 * 1024);
				let offset = 0;
				while (offset < size) {
					const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
					if (!bytesRead) break;
					hash.update(chunk.subarray(0, bytesRead)); offset += bytesRead;
				}
				if (offset !== size || (await handle.stat()).size !== size) return null;
				return { info: currentInfo, state: { exists: true, fingerprint: hash.digest('hex'), text: null, preview: 'too-large' } };
			}
			const buffer = Buffer.alloc(size + 1);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
			if ((await handle.stat()).size !== bytesRead) return null;
			const bytes = buffer.subarray(0, bytesRead);
			const fingerprint = createHash('sha256').update(bytes).digest('hex');
			if (bytesRead > MAX_FILE_BYTES || bytesRead > size) return { state: { exists: true, fingerprint, text: null, preview: 'too-large' } };
			if (bytes.includes(0)) return { info: currentInfo, state: { exists: true, fingerprint, text: null, preview: 'binary' } };
			try {
				// Preserve the BOM as U+FEFF so re-encoding the snapshot reproduces the original bytes.
				const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
				return { info: currentInfo, state: { exists: true, fingerprint, text: includeText ? text : null, mode: Number(info.mode), ...(includeText ? {} : { preview: 'too-large' as const }) } };
			} catch { return { info: currentInfo, state: { exists: true, fingerprint, text: null, preview: 'binary' } }; }
		} catch { return null; }
		finally { await handle?.close().catch(() => {}); }
	}

	private async listFiles(before = false): Promise<Listing> {
		const list = async (...args: string[]) => {
			const { stdout } = await execFileAsync('git', ['-C', this.cwd, 'ls-files', '-z', '--others', '--exclude-standard', ...args, '--', '.'], { windowsHide: true, timeout: 2000, maxBuffer: 1024 * 1024 });
			return stdout.split('\0').map(path => relativeFilePath(this.cwd, path)).filter((path): path is string => Boolean(path));
		};
		try {
			const paths = [...new Set(await list('--cached'))].sort();
			if (!before) return { paths, complete: true };
			// A command can unignore a file or stage it with git add -f. Keep
			// names only, collapsing ignored directories instead of reading them.
			try { return { paths, complete: true, excluded: await list('--ignored', '--directory') }; }
			catch { return { paths, complete: true, excluded: null }; }
		} catch {
			const paths: string[] = [];
			const excluded: string[] = [];
			const directories = [''];
			let visited = 0;
			while (directories.length && visited++ < 1000 && paths.length < MAX_SCAN_FILES) {
				const directory = directories.shift()!;
				const entries = await readdir(resolve(this.cwd, directory), { withFileTypes: true }).catch(() => null);
				if (!entries) return { paths: paths.sort(), complete: false };
				for (const entry of entries) {
					const path = directory ? `${directory}/${entry.name}` : entry.name;
					if (entry.isDirectory() && !SKIP_DIRECTORIES.has(entry.name)) directories.push(path);
					else if (entry.isFile() && paths.length < MAX_SCAN_FILES && relativeFilePath(this.cwd, path)) paths.push(path);
					else if (before) excluded.push(path);
				}
			}
			return { paths: paths.sort(), excluded, complete: !directories.length && paths.length < MAX_SCAN_FILES };
		}
	}
}

function toChange({ path, before, after }: SavedFile): UiFileChange {
	const kind = !before.exists ? 'added' : !after.exists ? 'deleted' : 'modified';
	if (before.text === null || after.text === null) return { path, kind, preview: before.preview ?? after.preview ?? 'unavailable' };
	return { path, kind };
}

function toDiff({ path, before, after }: SavedFile): UiFileDiff {
	if (before.text === null || after.text === null) return { path, diff: null, preview: before.preview ?? after.preview ?? 'unavailable' };
	const lines = lineDiff(before.text, after.text);
	const diff = `--- ${before.exists ? `a/${path}` : '/dev/null'}\n+++ ${after.exists ? `b/${path}` : '/dev/null'}\n${lines.join('\n')}\n`;
	if (diff.length > MAX_DIFF_CHARS) return { path, diff: null, preview: 'too-large' };
	return { path, diff };
}

/** A bounded LCS yields ordinary unified line diffs without subprocesses or temp files. */
function lineDiff(before: string, after: string): string[] {
	const lines = (text: string) => {
		if (!text) return [];
		const result = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
		if (!text.endsWith('\n')) result[result.length - 1] += '\0';
		return result;
	};
	const render = (line: string, prefix: string) => line.endsWith('\0') ? [`${prefix}${line.slice(0, -1)}`, '\\ No newline at end of file'] : [`${prefix}${line}`];
	const a = lines(before), b = lines(after);
	let prefix = 0, suffix = 0;
	while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
	while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
	const old = a.slice(prefix, a.length - suffix), next = b.slice(prefix, b.length - suffix);
	const changes: string[] = [];
	if (old.length * next.length <= 500_000) {
		const width = next.length + 1;
		const table = new Uint32Array((old.length + 1) * width);
		for (let i = old.length - 1; i >= 0; i--) for (let j = next.length - 1; j >= 0; j--) table[i * width + j] = old[i] === next[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
		let i = 0, j = 0;
		while (i < old.length || j < next.length) {
			if (i < old.length && j < next.length && old[i] === next[j]) { changes.push(...render(old[i++]!, ' ')); j++; }
			else if (j < next.length && (i === old.length || table[i * width + j + 1]! > table[(i + 1) * width + j]!)) changes.push(...render(next[j++]!, '+'));
			else changes.push(...render(old[i++]!, '-'));
		}
	} else {
		for (const line of old) changes.push(...render(line, '-'));
		for (const line of next) changes.push(...render(line, '+'));
	}
	const start = Math.max(0, prefix - 3), end = Math.min(3, suffix);
	const contextBefore = a.slice(start, prefix).flatMap((line) => render(line, ' '));
	const contextAfter = suffix ? a.slice(a.length - suffix, a.length - suffix + end).flatMap((line) => render(line, ' ')) : [];
	if (!changes.length) return before === after ? [] : ['\\ Line endings changed'];
	const oldCount = prefix - start + old.length + end, newCount = prefix - start + next.length + end;
	return [`@@ -${oldCount ? start + 1 : 0},${oldCount} +${newCount ? start + 1 : 0},${newCount} @@`, ...contextBefore, ...changes, ...contextAfter];
}
