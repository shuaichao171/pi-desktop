import { createHash, randomUUID } from 'node:crypto';
import type { Dirent, Stats } from 'node:fs';
import { lstat, opendir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { literalSearchPattern } from '@pidesktop/shared/dataFeatures';
import type { IndexedSessionResult, ProjectSearchMatch, ProjectSearchPage, ProjectSearchRequest, ProjectSearchRules, SessionSearchMetadata, SessionSearchPage, SessionSearchRequest, UiSessionPreview } from '@pidesktop/shared';
import { otherBranchMessages, readSessionForIndex, sessionBranch, textPrefix, type ParsedSession, type SearchMessage } from './searchService.ts';
import { readSearchIndex, writeSearchIndex } from './searchIndexFile.ts';
import { readCheckedFile } from './workspaceFileRead.ts';

const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const MAX_SESSIONS = 5000;
const SESSION_CACHE_BUDGET = 128 * 1024 * 1024;
const MAX_SCAN_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
const MAX_CACHED_PROJECTS = 32;
const MAX_CACHED_PATHS = 4 * MAX_ENTRIES;
const MAX_SNAPSHOT_ROWS = 4 * MAX_ENTRIES;
const SNAPSHOT_TTL_MS = 300_000;
const MAX_TIME = 8000;
/** Time that checking the listed files always gets, even when listing them used up MAX_TIME. */
const MIN_CHECK_TIME = 2000;
/** Concurrent metadata checks for path matches; the pool stays small and result order is kept. */
const VERIFY_BATCH = 64;
// A content batch may include one larger file allowed by the project's rules.
const CONTENT_BATCH_FILES = 16;
const CONTENT_BATCH_BYTES = 2 * 1024 * 1024;
const FILTER_SLICE_MS = 8;
const DEFAULT_RULES: ProjectSearchRules = {
	ignoredDirectories: ['.git', '.hg', '.svn', 'node_modules', '.pnpm', '.yarn', '.next', '.nuxt', '.cache', '__pycache__', '.venv'],
	include: [], exclude: [], maxFileBytes: 2 * 1024 * 1024,
};
const rulesByWorkspace = new Map<string, ProjectSearchRules>();
const anonymousGenerations = { sessions: 0, files: 0 };
const cancelledIds = new Set<string>();
// Early cancellation history is bounded. An active search must stay cancelled
// even if a burst of later requests evicts its ID from that history.
const activeSearches = new Map<string, Set<() => void>>();
type Snapshot = { key: string; requestId?: string; created: number; results: unknown[]; extra: Record<string, unknown>; timer: ReturnType<typeof setTimeout> };
const snapshots = new Map<string, Snapshot>();
function dropSnapshot(id: string): void {
	const saved = snapshots.get(id);
	if (!saved) return;
	clearTimeout(saved.timer);
	snapshots.delete(id);
}
export function cancelDataSearch(id: string): void {
	if (typeof id !== 'string' || id.length > 200) throw new Error('搜索请求编号无效');
	for (const cancel of activeSearches.get(id) ?? []) cancel();
	// Closing a dialog or editing its query makes its remaining pages unreachable.
	for (const [cursor, saved] of snapshots) if (saved.requestId === id) dropSnapshot(cursor);
	cancelledIds.add(id);
	if (cancelledIds.size > 1000) cancelledIds.delete(cancelledIds.values().next().value!);
}
type SearchToken<T> = { terms: string[]; started: number; cancelled(): boolean; stopped(): boolean; reserve(time: number): void; cancelledPage?: () => T };
async function runSearch<T>(kind: keyof typeof anonymousGenerations, request: SessionSearchRequest | ProjectSearchRequest,
	scan: (token: SearchToken<T>) => Promise<T>): Promise<T> {
	if (!request || typeof request !== 'object') throw new Error('搜索参数无效');
	const terms = queryTerms(request.query, kind === 'files'), { requestId } = request;
	if (requestId !== undefined && (typeof requestId !== 'string' || requestId.length > 200)) throw new Error('搜索请求编号无效');
	// Each dialog cancels its own request by ID, even if cancellation arrives
	// before workspace metadata. Only legacy, anonymous lookups supersede one another.
	const generation = requestId ? undefined : ++anonymousGenerations[kind];
	let cancelledById = !!requestId && cancelledIds.has(requestId);
	const started = Date.now();
	let deadline = started + MAX_TIME;
	const cancelled = () => requestId ? cancelledById : anonymousGenerations[kind] !== generation;
	// Running out of time ends the scan but keeps what was found; only a cancelled search returns nothing.
	const token: SearchToken<T> = { terms, started, cancelled, stopped: () => cancelled() || Date.now() > deadline,
		reserve: time => { deadline = Math.max(deadline, Date.now() + time); } };
	if (!requestId || cancelledById) return scan(token);
	// Return to the cancelled dialog immediately. The scan still observes its
	// sticky flag and unwinds when the shared I/O needed by other readers ends.
	const readers = activeSearches.get(requestId) ?? new Set<() => void>();
	activeSearches.set(requestId, readers);
	let cancel!: () => void;
	const early = new Promise<T>(resolve => {
		cancel = () => {
			cancelledById = true;
			if (token.cancelledPage) resolve(token.cancelledPage());
		};
	});
	readers.add(cancel);
	try {
		return await Promise.race([scan(token), early]);
	} finally {
		readers.delete(cancel);
		if (!readers.size) activeSearches.delete(requestId);
	}
}
function queryTerms(query: unknown, sensitive = false): string[] {
	if (typeof query !== 'string' || query.length > 500 || query.includes('\0')) throw new Error('搜索内容无效或过长');
	return [...new Set((sensitive ? query : query.toLocaleLowerCase()).trim().split(/\s+/u).filter(Boolean))];
}
function within(root: string, path: string): boolean { const value = relative(root, path); return !value || !isAbsolute(value) && value !== '..' && !value.startsWith(`..${sep}`); }
export function piSessionDirectory(root: string, cwd: string): string { return join(root, `--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`); }
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
/** A result page must not retain the whole source string or half an emoji. */
function copyExcerpt(text: string, start: number, end: number): string {
	const excerpt = text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, '');
	return Buffer.from(excerpt, 'utf16le').toString('utf16le');
}
function snippet(text: string, terms: string[]): string {
	const normalized = text.replace(/\s+/gu, ' ').trim(), lower = normalized.toLocaleLowerCase();
	const offsets = terms.map((term) => lower.indexOf(term.toLocaleLowerCase())).filter((index) => index >= 0);
	const start = Math.max(0, (offsets.length ? Math.min(...offsets) : 0) - 65);
	const excerpt = copyExcerpt(normalized, start, start + 220);
	return `${start ? '…' : ''}${excerpt}${normalized.length > start + 220 ? '…' : ''}`;
}
function page<T>(key: string, results: T[], extra: Record<string, unknown>,
	{ cursor, limit = 80, requestId }: SessionSearchRequest | ProjectSearchRequest, paginate = true):
	{ results: T[]; nextCursor?: string; total: number; extra: Record<string, unknown> } {
	if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('分页大小须为 1–200');
	let id = randomUUID(), offset = 0;
	if (cursor) {
		try {
			const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
			id = decoded.id; offset = decoded.offset;
			if (typeof id !== 'string' || !Number.isSafeInteger(offset) || offset < 0) throw new Error();
		} catch { throw new Error('分页游标无效，请重新搜索'); }
		const saved = snapshots.get(id);
		if (!saved || saved.key !== key || Date.now() - saved.created >= SNAPSHOT_TTL_MS) throw new Error('搜索结果已过期，请重新搜索');
		// Prefer the dialog still paging through its results. Its original
		// expiry time is unchanged.
		snapshots.delete(id);
		snapshots.set(id, saved);
		results = saved.results as T[]; extra = saved.extra;
	} else {
		if (paginate && results.length > limit) {
			let rows = results.length;
			for (const saved of snapshots.values()) rows += saved.results.length;
			while (snapshots.size && (snapshots.size >= 20 || rows > MAX_SNAPSHOT_ROWS)) {
				const [oldest, saved] = snapshots.entries().next().value!;
				rows -= saved.results.length;
				dropSnapshot(oldest);
			}
			// Idle windows may never issue a follow-up search to sweep their results.
			const timer = setTimeout(dropSnapshot, SNAPSHOT_TTL_MS, id);
			timer.unref?.();
			snapshots.set(id, { key, requestId, results, extra, created: Date.now(), timer });
		}
	}
	const next = offset + limit;
	return { results: results.slice(offset, next), total: results.length, extra,
		...(paginate && next < results.length ? { nextCursor: Buffer.from(JSON.stringify({ id, offset: next })).toString('base64url') } : {}) };
}

type CachedSession = { fingerprint: string; parsed: ParsedSession | null; oversized?: boolean };
type SessionRead = { fingerprint: string; readers: Set<() => boolean>; result: Promise<CachedSession> };
type SessionCache = {
	entries: Map<string, CachedSession & { weight: number }>;
	weight: number;
	pending: Map<string, SessionRead>;
	load?: Promise<void>;
	dirty: boolean;
	save: Promise<void>;
	queued?: Promise<void>;
};
const sessionCaches = new Map<string, SessionCache>();
// Keep the cache pathname stable for storage management. Version 2 stores
// just the tree: serializing the derived branch arrays doubled the text and
// could make a valid cache exceed the loader's own size limit.
const INDEX_FILE = '.desktop-search-v1.json';
type StoredSession = Omit<ParsedSession, 'messages' | 'otherMessages'>;
function storedEntry(entry: CachedSession) {
	if (!entry.parsed) return { fingerprint: entry.fingerprint, parsed: null, oversized: entry.oversized };
	const { summary, nodes, branchLeafId, truncated, incomplete } = entry.parsed;
	return { fingerprint: entry.fingerprint, parsed: { summary, nodes, branchLeafId, truncated, incomplete } };
}
/** Charge text as UTF-16 and include a per-node allowance for branches and metadata. */
function entryWeight(path: string, entry: CachedSession): number {
	let bytes = 512 + 2 * (path.length + entry.fingerprint.length);
	if (entry.parsed) {
		const { summary, nodes } = entry.parsed;
		bytes += 2 * (summary.path.length + summary.cwd.length + summary.id.length + summary.firstMessage.length + (summary.name?.length ?? 0));
		for (const [id, node] of nodes) bytes += 320 + 2 * (id.length + (node.parentId?.length ?? 0) + (node.message?.text.length ?? 0));
	}
	return bytes;
}
function forgetEntry(cache: SessionCache, path: string): void {
	const entry = cache.entries.get(path);
	if (entry) {
		cache.entries.delete(path);
		cache.weight -= entry.weight;
		cache.dirty = true;
	}
}
function rememberEntry(cache: SessionCache, path: string, entry: CachedSession, preview = false): boolean {
	const weight = entryWeight(path, entry);
	forgetEntry(cache, path);
	if (weight > SESSION_CACHE_BUDGET) return false;
	while (cache.entries.size >= MAX_SESSIONS || cache.weight + weight > SESSION_CACHE_BUDGET) {
		// A full scan must not evict its own earlier hits in a loop. Overflow
		// entries still participate in this query. A direct preview takes priority.
		if (!preview) return false;
		forgetEntry(cache, cache.entries.keys().next().value!);
	}
	cache.entries.set(path, { ...entry, weight });
	cache.weight += weight;
	cache.dirty = true;
	return true;
}
function validTree(value: unknown): value is StoredSession {
	if (!value || typeof value !== 'object') return false;
	const parsed = value as StoredSession;
	return !!parsed.summary && typeof parsed.summary.path === 'string' && typeof parsed.summary.cwd === 'string'
		&& typeof parsed.summary.id === 'string' && typeof parsed.summary.firstMessage === 'string' && typeof parsed.summary.modified === 'string'
		&& (parsed.summary.name === undefined || typeof parsed.summary.name === 'string')
		&& Number.isSafeInteger(parsed.summary.messageCount) && parsed.summary.messageCount >= 0
		&& typeof parsed.truncated === 'boolean' && typeof parsed.incomplete === 'boolean'
		&& Array.isArray(parsed.nodes) && parsed.nodes.every(node => Array.isArray(node) && typeof node[0] === 'string' && !!node[1]
			&& (typeof node[1].parentId === 'string' || node[1].parentId === null)
			&& (node[1].message === undefined || (typeof node[1].message?.text === 'string'
				&& ['user', 'assistant'].includes(node[1].message.role)
				&& (node[1].message.id === undefined || node[1].message.id === node[0]))));
}
function restoreSession(value: unknown): ParsedSession | null {
	if (!validTree(value)) return null;
	const { summary, nodes, branchLeafId, truncated, incomplete } = value;
	const entries = new Map(nodes);
	if (entries.size !== nodes.length) return null;
	if (branchLeafId === undefined ? entries.size > 0 : !entries.has(branchLeafId)) return null;
	const { messages, visited } = sessionBranch(entries, branchLeafId);
	return { summary, nodes, branchLeafId, truncated, incomplete, messages, otherMessages: otherBranchMessages(entries, visited) };
}
async function loadIndex(root: string, cache: SessionCache): Promise<void> {
	try {
		cache.dirty = await readSearchIndex(join(root, INDEX_FILE), MAX_SCAN_BYTES, (pair, recent) => {
			if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1]?.fingerprint !== 'string') return false;
			const [file, entry] = pair;
			// Version 1 already contained the tree. Only clipped entries from the
			// old budget and damaged trees need re-reading from the source JSONL.
			if (!recent && entry.parsed?.truncated) return false;
			const parsed = entry.parsed === null ? null : restoreSession(entry.parsed);
			if (entry.parsed !== null && (!parsed || parsed.summary.path !== file)) return false;
			return rememberEntry(cache, file, { fingerprint: entry.fingerprint, parsed, ...(entry.oversized === true ? { oversized: true } : {}) });
		});
	} catch { cache.entries.clear(); cache.weight = 0; /* The source sessions remain untouched. */ }
}
function newSessionCache(root: string, rebuild = false): SessionCache {
	const cache: SessionCache = { entries: new Map(), weight: 0, pending: new Map(), dirty: rebuild,
		save: sessionCaches.get(root)?.save ?? Promise.resolve(), load: rebuild ? Promise.resolve() : undefined };
	sessionCaches.set(root, cache);
	return cache;
}
async function cacheFor(root: string): Promise<SessionCache> {
	const cache = sessionCaches.get(root) ?? newSessionCache(root);
	// Searches overlap while typing. All of them wait for the same load, otherwise a
	// later one would see an empty index and parse every session again.
	await (cache.load ??= loadIndex(root, cache));
	return cache;
}
/** At most one writer and one queued refresh. Build an immutable row list only when the writer starts. */
function saveIndex(root: string, cache: SessionCache): Promise<void> {
	if (cache.queued) return cache.queued;
	cache.queued = cache.save.then(async () => {
		cache.queued = undefined;
		if (!cache.dirty || sessionCaches.get(root) !== cache) return;
		cache.dirty = false;
		const entries = Array.from(cache.entries, ([path, entry]) => [path, storedEntry(entry)]);
		await writeSearchIndex(join(root, INDEX_FILE), entries);
	}).catch(() => { cache.dirty = true; });
	cache.save = cache.queued;
	return cache.queued;
}
/** Retire stopped readers once, instead of rechecking every cancelled query for every line or path. */
function hasActiveReader(readers: Set<() => boolean>): boolean {
	for (const stopped of readers) {
		if (!stopped()) return true;
		readers.delete(stopped);
	}
	return false;
}
/** Share the parse, but never let one dialog cancel another or an older read overwrite a newer edit. */
async function readIntoCache(cache: SessionCache, path: string, cwd: string, fingerprint: string, size: number,
	stopped: () => boolean, diagnostics?: { filesRead: number; bytesRead: number }): Promise<CachedSession> {
	const pending = cache.pending.get(path);
	if (pending?.fingerprint === fingerprint) {
		pending.readers.add(stopped);
		return pending.result;
	}
	if (size > MAX_SESSION_BYTES) {
		const entry = { fingerprint, parsed: null, oversized: true };
		cache.pending.delete(path);
		rememberEntry(cache, path, entry);
		return entry;
	}
	if (diagnostics) { diagnostics.filesRead++; diagnostics.bytesRead += size; }
	const readers = new Set([stopped]);
	const allStopped = () => {
		if (hasActiveReader(readers)) return false;
		// A new search must not join a parse that is already unwinding.
		if (cache.pending.get(path)?.readers === readers) cache.pending.delete(path);
		return true;
	};
	const result = readSessionForIndex(path, cwd, allStopped).then(parsed => ({ fingerprint, parsed }));
	const read = { fingerprint, readers, result };
	cache.pending.set(path, read);
	try {
		const entry = await result;
		if (cache.pending.get(path) === read) {
			rememberEntry(cache, path, entry, !diagnostics);
		}
		return entry;
	} finally {
		if (cache.pending.get(path) === read) cache.pending.delete(path);
	}
}
/** One session's parsed form through the shared index cache; re-read once when its fingerprint changed. */
async function cachedSessionFor(sessionsRoot: string, cwd: string, path: string): Promise<ParsedSession | null> {
	const cache = await cacheFor(resolve(sessionsRoot));
	try {
		const details = await lstat(path);
		if (!details.isFile() || details.isSymbolicLink()) return null;
		const fingerprint = `${cwd}:${details.size}:${details.mtimeMs}:${details.ctimeMs}`;
		const cached = cache.entries.get(path);
		if (cached?.fingerprint === fingerprint && cached.parsed) {
			cache.entries.delete(path);
			cache.entries.set(path, cached);
			return cached.parsed;
		}
		// Hover must not block on writing the index. The next search saves it.
		return (await readIntoCache(cache, path, cwd, fingerprint, details.size, () => false)).parsed;
	} catch { return null; }
}
/** Messages of the branch the sidebar is viewing; the latest leaf chain when no branch is selected. */
export function messagesForBranchHead(parsed: ParsedSession, branchHead?: string | null): SearchMessage[] {
	if (branchHead == null || branchHead === parsed.branchLeafId) return parsed.messages;
	const selected = sessionBranch(new Map(parsed.nodes), branchHead);
	return selected.branchLeafId ? selected.messages : parsed.messages;
}
/** Single collapsed line for a hover-card summary; never splits a surrogate pair at the cut. */
function previewLine(text: string): string {
	return text.trim().split(/\r?\n/u)[0]!.replace(/\s+/gu, ' ').slice(0, 240).replace(/[\uD800-\uDBFF]$/u, '');
}
/** Pure hover-card extraction so summary semantics stay unit-testable. */
export function sessionPreviewFrom(parsed: ParsedSession | null, branchHead?: string | null): UiSessionPreview | null {
	if (!parsed) return null;
	const messages = messagesForBranchHead(parsed, branchHead);
	const preview: UiSessionPreview = {};
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index]!;
		const field = message.role === 'user' ? 'lastUser' : 'lastAssistant';
		if (preview[field]) continue;
		const line = previewLine(message.text);
		if (line) preview[field] = line;
		if (preview.lastUser && preview.lastAssistant) break;
	}
	return preview.lastUser || preview.lastAssistant ? preview : null;
}
/** Lazily read a hover summary; rejects for foreign paths like readSessionContext does. */
export async function readSessionPreview(sessionsRoot: string, cwd: string, path: string, branchHead?: string | null): Promise<UiSessionPreview | null> {
	if (typeof cwd !== 'string' || !isAbsolute(cwd) || typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new Error('会话路径无效');
	// Same ownership rule as readSessionContext: only transcripts under this workspace's session directory.
	const root = await realpath(sessionsRoot);
	const directory = piSessionDirectory(resolve(sessionsRoot), cwd);
	const realDirectory = await realpath(directory);
	if ((await lstat(directory)).isSymbolicLink() || !within(root, realDirectory)
		|| !within(resolve(directory), resolve(path)) || (await lstat(path)).isSymbolicLink()
		|| !within(realDirectory, await realpath(path))) throw new Error('会话不属于此工作区');
	return sessionPreviewFrom(await cachedSessionFor(sessionsRoot, cwd, path), branchHead);
}
export async function rebuildSearchIndex(root: string, workspaces: string[]): Promise<{ indexed: number }> {
	// Even an empty rebuild must replace the previous index, after any active write.
	newSessionCache(resolve(root), true);
	// Maintenance is independent of the legacy type-ahead search generation.
	const request = { query: '', limit: 1, requestId: randomUUID() };
	const result = await runSearch<SessionSearchPage>('sessions', request, token => scanSessions(root, workspaces, request, token, false));
	return { indexed: result.diagnostics.indexed };
}
export async function searchSessionsPage(sessionsRoot: string, workspaces: string[], request: SessionSearchRequest, metadata: Record<string, SessionSearchMetadata> = {}, currentBranchHeads: Record<string, string | null> = {}, excludedPaths: string[] = []): Promise<SessionSearchPage> {
	return runSearch('sessions', request, token => scanSessions(sessionsRoot, workspaces, request, token, true, metadata, currentBranchHeads, excludedPaths));
}
async function scanSessions(sessionsRoot: string, workspaces: string[], request: SessionSearchRequest,
	token: SearchToken<SessionSearchPage>, paginate: boolean, metadata: Record<string, SessionSearchMetadata> = {},
	currentBranchHeads: Record<string, string | null> = {}, excludedPaths: string[] = []): Promise<SessionSearchPage> {
	const { terms } = token;
	if (!Array.isArray(workspaces) || workspaces.some((cwd) => typeof cwd !== 'string' || !isAbsolute(cwd))) throw new Error('工作区路径无效');
	if (request.workspace !== undefined && !workspaces.includes(request.workspace)) throw new Error('未知搜索工作区');
	if (request.archived !== undefined && !['all', 'exclude', 'only'].includes(request.archived)) throw new Error('归档筛选无效');
	for (const value of [request.after, request.before]) if (value !== undefined && !Number.isFinite(Date.parse(value))) throw new Error('搜索日期无效');
	if (!Array.isArray(excludedPaths) || excludedPaths.some((path) => typeof path !== 'string')) throw new Error('搜索排除路径无效');
	const excluded = new Set(excludedPaths);
	const key = digest([resolve(sessionsRoot), workspaces, { ...request, requestId: undefined, cursor: undefined, limit: undefined }, [...excluded].sort()]);
	const diagnostics = { elapsedMs: 0, filesRead: 0, bytesRead: 0, indexed: 0 };
	const cancelled = (): SessionSearchPage => ({ sessions: [], total: 0, truncated: true, cancelled: true, diagnostics: { ...diagnostics, elapsedMs: Date.now() - token.started } });
	token.cancelledPage = cancelled;
	if (token.cancelled()) return cancelled();
	if (request.cursor) {
		const result = page<IndexedSessionResult>(key, [], {}, request);
		return { sessions: result.results, total: result.total, nextCursor: result.nextCursor, truncated: !!result.nextCursor || !!result.extra.truncated, skipped: result.extra.skipped as number | undefined, diagnostics };
	}
	let realRoot: string;
	try { realRoot = await realpath(sessionsRoot); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { sessions: [], total: 0, truncated: false, diagnostics }; throw error; }
	if (token.cancelled()) return cancelled();
	const cache = await cacheFor(resolve(sessionsRoot)), live = new Set<string>();
	let truncated = false, listingComplete = true, skipped = 0, scanBytes = 0;
	const results: IndexedSessionResult[] = [];
	for (const cwd of [...new Set(workspaces)]) {
		if (token.stopped()) { truncated = true; listingComplete = false; break; }
		if (request.workspace && request.workspace !== cwd) continue;
		const directoryPath = piSessionDirectory(resolve(sessionsRoot), cwd);
		let directory: Awaited<ReturnType<typeof opendir>>;
		try { if ((await lstat(directoryPath)).isSymbolicLink() || !within(realRoot, await realpath(directoryPath))) continue; directory = await opendir(directoryPath); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { skipped++; listingComplete = false; } continue; }
		for await (const entry of directory) {
			if (token.stopped() || live.size >= MAX_SESSIONS) { truncated = true; listingComplete = false; break; }
			if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
			const path = join(directoryPath, entry.name); live.add(path);
			if (excluded.has(path)) continue;
			let cached: CachedSession | undefined;
			try {
				if (!within(realRoot, await realpath(path))) continue;
				const details = await lstat(path);
				if (!details.isFile() || details.isSymbolicLink()) continue;
				if (token.stopped()) { truncated = true; listingComplete = false; break; }
				const fingerprint = `${cwd}:${details.size}:${details.mtimeMs}:${details.ctimeMs}`;
				cached = cache.entries.get(path);
				if (cached?.fingerprint !== fingerprint) {
					// Charge shared reads against each scan's budget, but count physical I/O only once.
					if (details.size <= MAX_SESSION_BYTES) scanBytes += details.size;
					if (scanBytes > MAX_SCAN_BYTES) { truncated = true; listingComplete = false; break; }
					cached = await readIntoCache(cache, path, cwd, fingerprint, details.size, token.stopped, diagnostics);
					// Another reader can keep the shared parse alive past our deadline.
					if (token.stopped()) { truncated = true; listingComplete = false; break; }
				}
			} catch { skipped++; continue; }
			if (cached.oversized) { truncated = true; continue; }
			let parsed = cached.parsed;
			if (!parsed || parsed.summary.cwd !== cwd || parsed.summary.path !== path) { skipped++; continue; }
			if (Object.hasOwn(currentBranchHeads, path) && currentBranchHeads[path] !== parsed.branchLeafId) {
				const nodes = new Map(parsed.nodes), head = currentBranchHeads[path];
				// A live null is an explicit rewind to the root. Missing stored
				// nodes instead fall back to the latest chain, as previews do.
				const { messages, visited, branchLeafId } = sessionBranch(nodes, head, head === null ? null : parsed.branchLeafId);
				const otherMessages = request.otherBranches && terms.length ? otherBranchMessages(nodes, visited) : [];
				parsed = { ...parsed, messages, otherMessages, branchLeafId,
					summary: { ...parsed.summary, firstMessage: textPrefix(messages.find((message) => message.role === 'user')?.text ?? '', 500) } };
			}
			diagnostics.indexed++; truncated ||= parsed.truncated; if (parsed.incomplete) skipped++;
			const meta = metadata[path] ?? {}, date = Date.parse(parsed.summary.modified);
			if (request.after && date < Date.parse(request.after) || request.before && date > Date.parse(request.before)
				|| request.archived === 'only' && !meta.archived || request.archived === 'exclude' && meta.archived) continue;
			const title = `${parsed.summary.name ?? ''}\n${parsed.summary.firstMessage}`.toLocaleLowerCase();
			const body = terms.length ? parsed.messages.map((message) => ({ message, lower: message.text.toLocaleLowerCase() })) : [];
			if (terms.every((term) => title.includes(term) || body.some(({ lower }) => lower.includes(term)))) {
				const match = terms.length ? body.find(({ lower }) => terms.every((term) => lower.includes(term))) ?? body.find(({ lower }) => terms.some((term) => lower.includes(term))) : undefined;
				results.push({ ...parsed.summary, ...meta, resultId: `${path}:current`, branchLeafId: parsed.branchLeafId,
					...(match ? { messageId: match.message.id, snippet: snippet(match.message.text, terms) } : {}) });
			}
			if (request.otherBranches && terms.length) for (const message of parsed.otherMessages) {
				// A single transcript can have many thousands of off-branch
				// matches. Keep scanning later files for higher-priority live hits.
				if (results.length >= MAX_ENTRIES) { truncated = true; break; }
				const lower = message.text.toLocaleLowerCase();
				if (!terms.every((term) => lower.includes(term))) continue;
				results.push({ ...parsed.summary, ...meta, resultId: `${path}:${message.id}`, otherBranch: true, branchLeafId: message.branchLeafId,
					messageId: message.id, snippet: snippet(message.text, terms) });
			}
		}
	}
	if (token.cancelled()) return cancelled();
	truncated ||= token.stopped();
	// Clipping one message does not mean the directory scan missed any files.
	if (listingComplete && !request.workspace) for (const path of cache.entries.keys()) if (!live.has(path)) forgetEntry(cache, path);
	if (cache.dirty && sessionCaches.get(resolve(sessionsRoot)) === cache) {
		await saveIndex(resolve(sessionsRoot), cache);
		if (token.cancelled()) return cancelled();
	}
	results.sort((a, b) => Number(!!a.otherBranch) - Number(!!b.otherBranch) || Date.parse(b.modified) - Date.parse(a.modified) || a.resultId.localeCompare(b.resultId));
	if (results.length > MAX_ENTRIES) { results.length = MAX_ENTRIES; truncated = true; }
	const result = page(key, results, { truncated, skipped }, request, paginate);
	return { sessions: result.results, total: result.total, nextCursor: result.nextCursor, truncated: truncated || result.total > result.results.length,
		...(skipped ? { skipped } : {}), diagnostics: { ...diagnostics, elapsedMs: Date.now() - token.started } };
}

export function validateProjectSearchRules(value: unknown): ProjectSearchRules {
	const rules = value as ProjectSearchRules;
	if (!rules || typeof rules !== 'object' || !['ignoredDirectories', 'include', 'exclude'].every((key) => {
		const items = rules[key as 'include']; return Array.isArray(items) && items.length <= 100 && items.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 300 && !/[\u0000-\u001f]/u.test(item));
	}) || !Number.isInteger(rules.maxFileBytes) || rules.maxFileBytes < 1024 || rules.maxFileBytes > 16 * 1024 * 1024) throw new Error('搜索规则无效，文件上限须为 1 KiB–16 MiB');
	return { ignoredDirectories: [...new Set(rules.ignoredDirectories)], include: [...new Set(rules.include)], exclude: [...new Set(rules.exclude)], maxFileBytes: rules.maxFileBytes };
}
export function getProjectSearchRules(cwd: string): ProjectSearchRules { return structuredClone(rulesByWorkspace.get(resolve(cwd)) ?? DEFAULT_RULES); }
export function setProjectSearchRules(cwd: string, rules: ProjectSearchRules): void {
	const next = validateProjectSearchRules(rules), key = resolve(cwd);
	if (JSON.stringify(rulesByWorkspace.get(key) ?? DEFAULT_RULES) === JSON.stringify(next)) return;
	rulesByWorkspace.set(key, next); projectCaches.delete(key); projectListings.delete(key);
}
/** Compiled once per pattern: linear-time NFA avoids ReDoS on nested wildcards while matching up to 20,000 paths. */
function globMatcher(pattern: string): (path: string) => boolean {
	// State kinds: 0=lit, 1=any(?), 2=star(*), 3=globstar(**), 4=globstarSlashEntry(**/), 5=globstarSlashLoop
	const normalized = pattern.replace(/\\/g, '/').toLowerCase();
	const firstWildcard = normalized.search(/[?*]/u);
	if (firstWildcard < 0) return path => path === normalized;
	const prefix = normalized.slice(0, firstWildcard);
	// The slash in **/ may match zero directories. Leave it to the full matcher.
	const lastWildcard = Math.max(normalized.lastIndexOf('*'), normalized.lastIndexOf('?'));
	const suffix = normalized.slice(lastWildcard + 1).replace(/^\//u, '');
	const kinds: number[] = [];
	const chars: string[] = [];
	for (let index = 0; index < normalized.length; index++) {
		const char = normalized[index]!;
		if (char === '*' && normalized[index + 1] === '*') {
			index++;
			if (normalized[index + 1] === '/') {
				index++;
				// Collapse consecutive "**/" segments; they accept the identical language.
				if (kinds.length >= 2 && kinds[kinds.length - 2] === 4 && kinds[kinds.length - 1] === 5) continue;
				kinds.push(4, 5);
				chars.push('', '');
			} else {
				if (kinds[kinds.length - 1] === 3) continue;
				kinds.push(3);
				chars.push('');
			}
		} else if (char === '*') {
			if (kinds[kinds.length - 1] === 2) continue;
			kinds.push(2);
			chars.push('');
		} else if (char === '?') {
			kinds.push(1);
			chars.push('');
		} else {
			kinds.push(0);
			chars.push(char);
		}
	}
	const stateCount = kinds.length;
	let current = new Uint8Array(stateCount + 1);
	let next = new Uint8Array(stateCount + 1);
	const closeEpsilon = (states: Uint8Array): void => {
		for (let state = 0; state < stateCount; state++) {
			if (!states[state]) continue;
			const kind = kinds[state]!;
			if (kind === 2 || kind === 3) states[state + 1] = 1;
			else if (kind === 4) { states[state + 1] = 1; states[state + 2] = 1; }
		}
	};
	return (text) => {
		if (!text.startsWith(prefix) || !text.endsWith(suffix)) return false;
		current.fill(0);
		current[0] = 1;
		closeEpsilon(current);
		for (let i = 0; i < text.length; i++) {
			const ch = text[i]!;
			next.fill(0);
			let anyActive = false;
			for (let state = 0; state < stateCount; state++) {
				if (!current[state]) continue;
				const kind = kinds[state]!;
				if (kind === 0) {
					if (ch === chars[state]) { next[state + 1] = 1; anyActive = true; }
				} else if (kind === 1) {
					if (ch !== '/') { next[state + 1] = 1; anyActive = true; }
				} else if (kind === 2) {
					if (ch !== '/') { next[state] = 1; anyActive = true; }
				} else if (kind === 3) {
					next[state] = 1; anyActive = true;
				} else if (kind === 5) {
					next[state] = 1;
					if (ch === '/') next[state + 1] = 1;
					anyActive = true;
				}
			}
			if (!anyActive) return false;
			closeEpsilon(next);
			const swap = current;
			current = next;
			next = swap;
		}
		return current[stateCount] === 1;
	};
}
function globFilter(patterns: string[]): ((path: string, directory?: boolean) => boolean) | null {
	if (!patterns.length) return null;
	const matchers = patterns.map(globMatcher);
	return (path, directory) => {
		const lower = path.toLowerCase();
		const folder = directory ? `${lower}/` : null;
		return matchers.some(matches => matches(lower) || folder !== null && matches(folder));
	};
}
// On Windows multiple renames can share the same mtime and ctime, even when
// read at nanosecond precision. Keep a short guard around the filesystem tick.
const DIRECTORY_TICK_GUARD_MS = 100;
type DirectoryStamp = { modified: number; changed: number; recentEntries?: string };
type ProjectCache = { key: string; dirs: Map<string, DirectoryStamp>; files: ProjectSearchMatch[]; ignored: number; unreadable: number; truncated: boolean };
function recordEntry(hash: ReturnType<typeof createHash>, entry: Dirent): void {
	hash.update(entry.isFile() ? 'f' : entry.isDirectory() ? 'd' : 'x').update(entry.name).update('\0');
}

async function directoryUnchanged(root: string, path: string, stamp: DirectoryStamp, cancelled: () => boolean): Promise<boolean> {
	const details = await lstat(path);
	if (!details.isDirectory() || details.isSymbolicLink() || details.mtimeMs !== stamp.modified || details.ctimeMs !== stamp.changed) return false;
	if (!stamp.recentEntries) return true;
	const started = Date.now();
	if (cancelled() || !within(root, await realpath(path))) return false;
	const hash = createHash('sha256');
	let count = 0;
	for await (const entry of await opendir(path)) {
		if (++count > MAX_ENTRIES || cancelled()) return false;
		recordEntry(hash, entry);
	}
	if (hash.digest('hex') !== stamp.recentEntries) return false;
	// A rename during the original tick may only be noticed by a much later
	// query. Retire the extra check only after validating outside that tick.
	if (started - stamp.modified > DIRECTORY_TICK_GUARD_MS) delete stamp.recentEntries;
	return true;
}

const projectCaches = new Map<string, ProjectCache>();
/** Bound both small one-off workspaces and the much larger full-directory listings. */
function rememberProject(root: string, cache: ProjectCache): void {
	projectCaches.delete(root);
	projectCaches.set(root, cache);
	let paths = 0;
	for (const entry of projectCaches.values()) paths += entry.files.length;
	for (const [key, entry] of projectCaches) {
		if (projectCaches.size <= MAX_CACHED_PROJECTS && paths <= MAX_CACHED_PATHS) break;
		projectCaches.delete(key);
		paths -= entry.files.length;
	}
}
type ProjectListing = { key: string; readers: Set<() => boolean>; result: Promise<ProjectCache> };
const projectListings = new Map<string, ProjectListing>();

/** A picker and search dialogs can share a walk, including validation of a warm listing. */
async function projectListing(root: string, rules: ProjectSearchRules, refresh: boolean, stopped: () => boolean): Promise<ProjectCache> {
	// Include patterns and byte limits only apply after the walk.
	const key = digest([rules.ignoredDirectories, rules.exclude]);
	const pending = projectListings.get(root);
	if (!refresh && pending?.key === key) {
		pending.readers.add(stopped);
		return pending.result;
	}
	const readers = new Set([stopped]);
	const allStopped = () => {
		if (hasActiveReader(readers)) return false;
		// Do not let a new reader join a walk already returning partial results.
		if (projectListings.get(root)?.readers === readers) projectListings.delete(root);
		return true;
	};
	const previous = projectCaches.get(root);
	if (!refresh && previous?.key === key) {
		projectCaches.delete(root);
		projectCaches.set(root, previous);
	}
	const result = enumerateProject(root, rules, key, previous, refresh, allStopped);
	const listing = { key, readers, result };
	projectListings.set(root, listing);
	try {
		const cache = await result;
		// An explicit refresh supersedes an older walk, even if that walk finishes last.
		if (projectListings.get(root) === listing && cache !== previous && !allStopped()) {
			if (cache.unreadable) projectCaches.delete(root);
			else rememberProject(root, cache);
		}
		return cache;
	} finally {
		if (projectListings.get(root) === listing) projectListings.delete(root);
	}
}

async function enumerateProject(root: string, rules: ProjectSearchRules, key: string, previous: ProjectCache | undefined, refresh: boolean, cancelled: () => boolean): Promise<ProjectCache> {
	if (!refresh && previous?.key === key) {
		let changed = false;
		for (const [path, stamp] of previous.dirs) {
			if (cancelled()) break;
			try { if (await directoryUnchanged(root, path, stamp, cancelled)) continue; }
			catch { /* Re-enumerate to account for missing or unreadable directories. */ }
			changed = true;
			break;
		}
		if (!changed && !cancelled()) return previous;
	}
	const cache: ProjectCache = { key, dirs: new Map(), files: [], ignored: 0, unreadable: 0, truncated: false }, pending = [root];
	const excluded = globFilter(rules.exclude), ignoredDirectories = new Set(rules.ignoredDirectories.map((name) => name.toLocaleLowerCase()));
	let count = 0;
	for (let index = 0; index < pending.length; index++) {
		if (cancelled() || count >= MAX_ENTRIES) { cache.truncated = true; break; }
		const path = pending[index]!;
		try {
			const started = Date.now();
			const details = await lstat(path);
			if (!details.isDirectory() || details.isSymbolicLink() || !within(root, await realpath(path))) continue;
			const stamp: DirectoryStamp = { modified: details.mtimeMs, changed: details.ctimeMs };
			const hash = started - stamp.modified <= DIRECTORY_TICK_GUARD_MS ? createHash('sha256') : null;
			cache.dirs.set(path, stamp);
			for await (const entry of await opendir(path)) {
				if (++count > MAX_ENTRIES || cancelled()) { cache.truncated = true; break; }
				if (hash) recordEntry(hash, entry);
				if (entry.isSymbolicLink() || !entry.isFile() && !entry.isDirectory()) continue;
				if (entry.isDirectory() && ignoredDirectories.has(entry.name.toLocaleLowerCase())) { cache.ignored++; continue; }
				const child = join(path, entry.name), relativePath = relative(root, child).split(sep).join('/');
				if (excluded?.(relativePath, entry.isDirectory())) { cache.ignored++; continue; }
				if (entry.isDirectory()) pending.push(child);
				cache.files.push({ name: entry.name, path: relativePath, kind: entry.isDirectory() ? 'directory' : 'file', resultId: relativePath });
			}
			if (hash) stamp.recentEntries = hash.digest('hex');
		} catch { cache.unreadable++; }
	}
	cache.files.sort((a, b) => a.path.localeCompare(b.path));
	// Out of time: the last full listing finds more than a barely started one, and every match is checked on disk anyway.
	if (cache.truncated && previous?.key === key && previous.files.length > cache.files.length && cancelled()) return { ...previous, truncated: true };
	return cache;
}

// Only overlap live checks of the same listing entry. Never retain a file's bytes
// or metadata in the directory cache: edits can leave the parent mtime unchanged.
type CheckedEntry = { path: string; details: Stats; contents?: Promise<Buffer> };
const checkingEntries = new WeakMap<ProjectSearchMatch, Promise<CheckedEntry | null>>();

function checkEntry(root: string, entry: ProjectSearchMatch, directories: Map<string, Promise<boolean>>): Promise<CheckedEntry | null> {
	const pending = checkingEntries.get(entry);
	if (pending) return pending;
	const path = join(root, entry.path);
	const check = lstat(path).then(async details => {
		if (details.isSymbolicLink() || (entry.kind === 'file' ? !details.isFile() : !details.isDirectory())) return null;
		const directory = dirname(path);
		let inside = directories.get(directory);
		if (!inside) directories.set(directory, inside = realpath(directory).then(target => within(root, target)));
		return await inside ? { path, details } : null;
	}).finally(() => checkingEntries.delete(entry));
	checkingEntries.set(entry, check);
	return check;
}
export async function searchProjectFiles(cwd: string, request: ProjectSearchRequest): Promise<ProjectSearchPage> {
	return runSearch('files', request, token => scanProject(cwd, request, token, true));
}
async function scanProject(cwd: string, request: ProjectSearchRequest, token: SearchToken<ProjectSearchPage>, paginate: boolean): Promise<ProjectSearchPage> {
	const { terms } = token;
	if (typeof cwd !== 'string' || !cwd || !isAbsolute(cwd)) throw new Error('请先打开工作区');
	if (request.mode !== undefined && !['path', 'content'].includes(request.mode)) throw new Error('文件搜索模式无效');
	if (request.caseSensitive !== undefined && typeof request.caseSensitive !== 'boolean') throw new Error('大小写选项无效');
	const rules = request.rules ? validateProjectSearchRules(request.rules) : getProjectSearchRules(cwd);
	const diagnostics = { elapsedMs: 0, filesRead: 0, bytesRead: 0, indexed: 0 };
	const cancelled = (): ProjectSearchPage => ({ files: [], total: 0, truncated: true, cancelled: true, ignoredDirectories: rules.ignoredDirectories, rules,
		skipReasons: { binary: 0, large: 0, unreadable: 0, ignored: 0 }, diagnostics: { ...diagnostics, elapsedMs: Date.now() - token.started } });
	token.cancelledPage = cancelled;
	if (token.cancelled()) return cancelled();
	const root = await realpath(cwd), key = digest([root, { ...request, cursor: undefined, requestId: undefined, limit: undefined, refresh: undefined }, rules]);
	if (!(await stat(root)).isDirectory()) throw new Error('工作区不是文件夹');
	if (token.cancelled()) return cancelled();
	if (request.cursor) {
		const result = page<ProjectSearchMatch>(key, [], {}, request);
		return { ...result.extra, files: result.results, nextCursor: result.nextCursor, total: result.total, truncated: !!result.nextCursor || !!result.extra.truncated, diagnostics } as ProjectSearchPage;
	}
	const cache = await projectListing(root, rules, !!request.refresh, token.stopped);
	if (token.cancelled()) return cancelled();
	token.reserve(MIN_CHECK_TIME);
	const skipReasons = { binary: 0, large: 0, unreadable: cache.unreadable, ignored: cache.ignored }, results: ProjectSearchMatch[] = [];
	let truncated = cache.truncated;
	const included = globFilter(rules.include);
	const pathTerms = terms.map(term => literalSearchPattern(term.replace(/\\/g, '/'), request.caseSensitive));
	const content = request.mode === 'content' && terms.length ? literalSearchPattern(request.query, request.caseSensitive) : null;
	const multilineQuery = /[\r\n]/.test(request.query);
	// An entry that is not a link itself resolves inside the root exactly when its
	// directory does, so one realpath per directory covers all of its matches.
	const directories = new Map<string, Promise<boolean>>();
	const candidates: ProjectSearchMatch[] = [];
	// A warm cache can filter thousands of paths without any I/O. Give IPC a
	// chance to deliver cancellation even when every candidate is rejected.
	let nextYield = performance.now() + FILTER_SLICE_MS;
	for (let i = 0; i < cache.files.length; i++) {
		if (i > 0 && (i % 512 === 0 || performance.now() >= nextYield)) {
			await setImmediate();
			if (token.cancelled()) return cancelled();
			if (token.stopped()) { truncated = true; break; }
			nextYield = performance.now() + FILTER_SLICE_MS;
		}
		const entry = cache.files[i]!;
		if (entry.kind === 'directory' && (!request.includeDirectories || request.mode === 'content')) continue;
		if (included && !included(entry.path)) { skipReasons.ignored++; continue; }
		diagnostics.indexed++;
		if (request.mode !== 'content' && !pathTerms.every(term => entry.path.search(term) >= 0)) continue;
		candidates.push(entry);
	}
	// Check metadata in parallel, then allocate reads in listing order. A slow
	// file must not change which results fit the scan budget or a given page.
	async function* readContents() {
		let scanBytes = 0;
		for (let start = 0; start < candidates.length; start += CONTENT_BATCH_FILES) {
			if (token.stopped() || scanBytes >= MAX_SCAN_BYTES) { truncated = true; return; }
			const entries = candidates.slice(start, start + CONTENT_BATCH_FILES);
			const checked = await Promise.all(entries.map(entry => checkEntry(root, entry, directories).catch(() => {
				skipReasons.unreadable++;
				return null;
			})));
			for (let i = 0; i < checked.length;) {
				if (token.cancelled()) return;
				if (i > 0 && token.stopped()) { truncated = true; return; }
				const reads: Promise<{ entry: ProjectSearchMatch; bytes: Buffer } | null>[] = [];
				let batchBytes = 0;
				while (i < checked.length) {
					const found = checked[i];
					if (!found) { i++; continue; }
					const { path, details } = found;
					if (details.size > rules.maxFileBytes) { skipReasons.large++; i++; continue; }
					if (scanBytes + details.size > MAX_SCAN_BYTES) { truncated = true; break; }
					if (reads.length && batchBytes + details.size > CONTENT_BATCH_BYTES) break;
					const entry = entries[i]!;
					// Do not retain fulfilled reads in the metadata array across batches.
					checked[i++] = null;
					batchBytes += details.size;
					scanBytes += details.size;
					const shared = !!found.contents;
					reads.push((found.contents ??= readCheckedFile(path, details)).then(bytes => {
						if (!shared) { diagnostics.filesRead++; diagnostics.bytesRead += bytes.length; }
						return { entry, bytes };
					}, () => { skipReasons.unreadable++; return null; }));
				}
				if (!reads.length) {
					if (i < checked.length) return; // Remaining scan budget cannot fit the next file.
					break;
				}
				for (const result of await Promise.all(reads)) if (result) yield result;
			}
		}
	}
	if (request.mode !== 'content') for (let start = 0; start < candidates.length; start += VERIFY_BATCH) {
		if (token.stopped()) { truncated = true; break; }
		const checked = await Promise.all(candidates.slice(start, start + VERIFY_BATCH).map(async (entry) => {
			try {
				const found = await checkEntry(root, entry, directories);
				return found && { ...entry, ...(found.details.isFile() ? { size: found.details.size } : {}) };
			} catch { skipReasons.unreadable++; return null; }
		}));
		for (const match of checked) if (match) results.push(match);
	} else if (content) for await (const { entry, bytes } of readContents()) {
		try {
			if (token.cancelled()) return cancelled();
			if (bytes.includes(0)) { skipReasons.binary++; continue; }
			let text: string;
			try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { skipReasons.binary++; continue; }
			// Locate the next hit once, instead of slicing and searching every
			// intervening line. Results never span lines or repeat on one line.
			if (multilineQuery) continue;
			content.lastIndex = 0;
			let match = content.exec(text);
			if (!match) continue;
			let start = 0, line = 1, lastYield = 0;
			for (let end = 0; end <= text.length; end++) {
				if (end - lastYield >= 256 * 1024) {
					lastYield = end;
					await setImmediate();
					if (token.stopped()) { truncated = true; break; }
				}
				const code = text.charCodeAt(end);
				if (code !== 10 && code !== 13 && end !== text.length) continue;
				if (match.index < end) {
					const column = match.index - start;
					const excerpt = copyExcerpt(text, Math.max(start, match.index - 65), Math.min(end, match.index + request.query.length + 155));
					results.push({ ...entry, size: bytes.length, resultId: `${entry.path}:${line}:${column + 1}`, line, column: column + 1,
						snippet: excerpt });
					if (results.length >= MAX_ENTRIES) { truncated = true; break; }
				}
				if (code === 13 && text.charCodeAt(end + 1) === 10) end++;
				start = end + 1;
				line++;
				if (match.index < start) {
					content.lastIndex = start;
					match = content.exec(text);
					if (!match) break;
				}
			}
		} catch { skipReasons.unreadable++; }
		if (results.length >= MAX_ENTRIES) { truncated = true; break; }
	}
	if (token.cancelled()) return { files: [], total: 0, truncated: true, cancelled: true, ignoredDirectories: rules.ignoredDirectories, rules, skipReasons, diagnostics };
	truncated ||= token.stopped();
	const skipped = skipReasons.binary + skipReasons.large + skipReasons.unreadable;
	const extra = { truncated, skipped, ignoredDirectories: rules.ignoredDirectories, rules, skipReasons };
	const result = page(key, results, extra, request, paginate);
	return { ...extra, files: result.results, total: result.total, nextCursor: result.nextCursor, truncated: truncated || result.total > result.results.length, diagnostics: { ...diagnostics, elapsedMs: Date.now() - token.started } };
}

export async function searchSessions(root: string, workspaces: string[], query: string, branchHeads: Record<string, string | null> = {}) {
	const request = { query };
	const result = await runSearch<SessionSearchPage>('sessions', request, token => scanSessions(root, workspaces, request, token, false, {}, branchHeads));
	return { sessions: result.sessions.map(({ resultId: _id, branchLeafId: _branch, ...item }) => item), truncated: result.truncated, ...(result.skipped ? { skipped: result.skipped } : {}) };
}
export async function searchWorkspaceFiles(cwd: string, query: string, options?: { includeDirectories?: boolean }) {
	if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some((key) => key !== 'includeDirectories') || options.includeDirectories !== undefined && typeof options.includeDirectories !== 'boolean')) throw new Error('文件搜索选项无效');
	const request = { query, ...options };
	const result = await runSearch<ProjectSearchPage>('files', request, token => scanProject(cwd, request, token, false));
	return { files: result.files.map(({ resultId: _id, ...item }) => item), truncated: result.truncated, ...(result.skipped ? { skipped: result.skipped } : {}), ignoredDirectories: result.ignoredDirectories };
}
