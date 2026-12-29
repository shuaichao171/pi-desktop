import { createHash, randomUUID } from 'node:crypto';
import { lstat, opendir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { literalSearchPattern } from '@pidesktop/shared/dataFeatures';
import type { IndexedSessionResult, ProjectSearchMatch, ProjectSearchPage, ProjectSearchRequest, ProjectSearchRules, SessionSearchMetadata, SessionSearchPage, SessionSearchRequest, UiSessionPreview } from '@pidesktop/shared';
import { readSessionForIndex, sessionBranch, type ParsedSession, type SearchMessage } from './searchService.ts';
import { writeStateFileAsync } from './stateFiles.ts';

const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const MAX_SCAN_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
const MAX_TIME = 8000;
/** Time that checking the listed files always gets, even when listing them used up MAX_TIME. */
const MIN_CHECK_TIME = 2000;
/** Concurrent metadata checks for path matches; the pool stays small and result order is kept. */
const VERIFY_BATCH = 64;
const DEFAULT_RULES: ProjectSearchRules = {
	ignoredDirectories: ['.git', '.hg', '.svn', 'node_modules', '.pnpm', '.yarn', '.next', '.nuxt', '.cache', '__pycache__', '.venv'],
	include: [], exclude: [], maxFileBytes: 2 * 1024 * 1024,
};
const rulesByWorkspace = new Map<string, ProjectSearchRules>();
const anonymousGenerations = { sessions: 0, files: 0 };
const cancelledIds = new Set<string>();
export function cancelDataSearch(id: string): void {
	if (typeof id !== 'string' || id.length > 200) throw new Error('搜索请求编号无效');
	cancelledIds.add(id);
	if (cancelledIds.size > 1000) cancelledIds.delete(cancelledIds.values().next().value!);
}
function begin(kind: keyof typeof anonymousGenerations, requestId?: string) {
	if (requestId !== undefined && (typeof requestId !== 'string' || requestId.length > 200)) throw new Error('搜索请求编号无效');
	// Each dialog cancels its own request by ID, even if cancellation arrives
	// before workspace metadata. Only legacy, anonymous lookups supersede one another.
	const generation = requestId ? undefined : ++anonymousGenerations[kind];
	const started = Date.now();
	let deadline = started + MAX_TIME;
	const cancelled = () => requestId ? cancelledIds.has(requestId) : anonymousGenerations[kind] !== generation;
	// Running out of time ends the scan but keeps what was found; only a cancelled search returns nothing.
	return { started, cancelled, stopped: () => cancelled() || Date.now() > deadline,
		reserve: (time: number) => { deadline = Math.max(deadline, Date.now() + time); } };
}
function queryTerms(query: unknown, sensitive = false): string[] {
	if (typeof query !== 'string' || query.length > 500 || query.includes('\0')) throw new Error('搜索内容无效或过长');
	return [...new Set((sensitive ? query : query.toLocaleLowerCase()).trim().split(/\s+/u).filter(Boolean))];
}
function within(root: string, path: string): boolean { const value = relative(root, path); return !value || !isAbsolute(value) && value !== '..' && !value.startsWith(`..${sep}`); }
export function piSessionDirectory(root: string, cwd: string): string { return join(root, `--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`); }
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function snippet(text: string, terms: string[]): string {
	const normalized = text.replace(/\s+/gu, ' ').trim(), lower = normalized.toLocaleLowerCase();
	const offsets = terms.map((term) => lower.indexOf(term.toLocaleLowerCase())).filter((index) => index >= 0);
	const start = Math.max(0, (offsets.length ? Math.min(...offsets) : 0) - 65);
	return `${start ? '…' : ''}${normalized.slice(start, start + 220)}${normalized.length > start + 220 ? '…' : ''}`;
}
type Snapshot = { key: string; created: number; results: unknown[]; extra: Record<string, unknown> };
const snapshots = new Map<string, Snapshot>();
function page<T>(key: string, results: T[], extra: Record<string, unknown>, cursor?: string, limit = 80): { results: T[]; nextCursor?: string; total: number; extra: Record<string, unknown> } {
	if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('分页大小须为 1–200');
	let id = randomUUID(), offset = 0;
	if (cursor) {
		try {
			const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
			id = decoded.id; offset = decoded.offset;
			if (typeof id !== 'string' || !Number.isSafeInteger(offset) || offset < 0) throw new Error();
		} catch { throw new Error('分页游标无效，请重新搜索'); }
		const saved = snapshots.get(id);
		if (!saved || saved.key !== key || Date.now() - saved.created > 300_000) throw new Error('搜索结果已过期，请重新搜索');
		results = saved.results as T[]; extra = saved.extra;
	} else {
		for (const [oldId, saved] of snapshots) if (Date.now() - saved.created > 300_000) snapshots.delete(oldId);
		if (results.length > limit) {
			while (snapshots.size >= 20) snapshots.delete(snapshots.keys().next().value!);
			snapshots.set(id, { key, results, extra, created: Date.now() });
		}
	}
	const next = offset + limit;
	return { results: results.slice(offset, next), total: results.length, extra,
		...(next < results.length ? { nextCursor: Buffer.from(JSON.stringify({ id, offset: next })).toString('base64url') } : {}) };
}

type CachedSession = { fingerprint: string; parsed: ParsedSession | null; oversized?: boolean };
type SessionRead = { fingerprint: string; readers: Set<() => boolean>; result: Promise<CachedSession> };
type SessionCache = { entries: Map<string, CachedSession>; pending: Map<string, SessionRead>; load?: Promise<void>; dirty: boolean; save: Promise<void> };
const sessionCaches = new Map<string, SessionCache>();
function validParsed(value: unknown): value is ParsedSession {
	if (!value || typeof value !== 'object') return false;
	const parsed = value as ParsedSession;
	return !!parsed.summary && typeof parsed.summary.path === 'string' && typeof parsed.summary.cwd === 'string'
		&& typeof parsed.summary.id === 'string' && typeof parsed.summary.firstMessage === 'string' && typeof parsed.summary.modified === 'string'
		&& Array.isArray(parsed.nodes) && parsed.nodes.every((node) => Array.isArray(node) && typeof node[0] === 'string' && !!node[1] && (typeof node[1].parentId === 'string' || node[1].parentId === null) && (!node[1].message || typeof node[1].message.text === 'string'))
		&& [parsed.messages, parsed.otherMessages].every((list) => Array.isArray(list) && list.every((item) => !!item && typeof item.text === 'string' && ['user', 'assistant'].includes(item.role)));
}
async function loadIndex(root: string, cache: SessionCache): Promise<void> {
	try {
		const path = join(root, '.desktop-search-v1.json');
		if ((await stat(path)).size > MAX_SCAN_BYTES) throw new Error('oversized index');
		const value = JSON.parse(await readFile(path, 'utf8'));
		if (value.version !== 1 || !Array.isArray(value.entries) || !value.entries.every((entry: unknown) => Array.isArray(entry) && typeof entry[0] === 'string' && entry[1] && typeof entry[1].fingerprint === 'string' && (entry[1].parsed === null || validParsed(entry[1].parsed)))) throw new Error('invalid index');
		cache.entries = new Map(value.entries);
		// Only clipped entries from the old, oldest-first budget need re-reading.
		if (!value.keepsRecentText) for (const [path, entry] of cache.entries) {
			if (entry.parsed?.truncated) { cache.entries.delete(path); cache.dirty = true; }
		}
	} catch { cache.entries.clear(); /* Index is disposable; original sessions are untouched. */ }
}
async function cacheFor(root: string): Promise<SessionCache> {
	let cache = sessionCaches.get(root);
	if (!cache) { cache = { entries: new Map(), pending: new Map(), dirty: false, save: Promise.resolve() }; sessionCaches.set(root, cache); }
	// Searches overlap while typing. All of them wait for the same load, otherwise a
	// later one would see an empty index and parse every session again.
	await (cache.load ??= loadIndex(root, cache));
	return cache;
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
		cache.entries.set(path, entry);
		cache.dirty = true;
		return entry;
	}
	if (diagnostics) { diagnostics.filesRead++; diagnostics.bytesRead += size; }
	const readers = new Set([stopped]);
	const allStopped = () => {
		for (const done of readers) if (!done()) return false;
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
			cache.entries.set(path, entry);
			cache.dirty = true;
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
		if (cached?.fingerprint === fingerprint && cached.parsed) return cached.parsed;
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
	const cache: SessionCache = { entries: new Map(), pending: new Map(), load: Promise.resolve(), dirty: true, save: sessionCaches.get(resolve(root))?.save ?? Promise.resolve() };
	sessionCaches.set(resolve(root), cache);
	const result = await searchSessionsPage(root, workspaces, { query: '', limit: 1 });
	return { indexed: result.diagnostics.indexed };
}
export async function searchSessionsPage(sessionsRoot: string, workspaces: string[], request: SessionSearchRequest, metadata: Record<string, SessionSearchMetadata> = {}, currentBranchHeads: Record<string, string | null> = {}, excludedPaths: string[] = []): Promise<SessionSearchPage> {
	if (!request || typeof request !== 'object') throw new Error('搜索参数无效');
	const terms = queryTerms(request.query), token = begin('sessions', request.requestId);
	if (!Array.isArray(workspaces) || workspaces.some((cwd) => typeof cwd !== 'string' || !isAbsolute(cwd))) throw new Error('工作区路径无效');
	if (request.workspace !== undefined && !workspaces.includes(request.workspace)) throw new Error('未知搜索工作区');
	if (request.archived !== undefined && !['all', 'exclude', 'only'].includes(request.archived)) throw new Error('归档筛选无效');
	for (const value of [request.after, request.before]) if (value !== undefined && !Number.isFinite(Date.parse(value))) throw new Error('搜索日期无效');
	if (!Array.isArray(excludedPaths) || excludedPaths.some((path) => typeof path !== 'string')) throw new Error('搜索排除路径无效');
	const excluded = new Set(excludedPaths);
	const key = digest([resolve(sessionsRoot), workspaces, { ...request, requestId: undefined, cursor: undefined, limit: undefined }, [...excluded].sort()]);
	const diagnostics = { elapsedMs: 0, filesRead: 0, bytesRead: 0, indexed: 0 };
	const cancelled = (): SessionSearchPage => ({ sessions: [], total: 0, truncated: true, cancelled: true, diagnostics: { ...diagnostics, elapsedMs: Date.now() - token.started } });
	if (token.cancelled()) return cancelled();
	if (request.cursor) {
		const result = page<IndexedSessionResult>(key, [], {}, request.cursor, request.limit);
		return { sessions: result.results, total: result.total, nextCursor: result.nextCursor, truncated: !!result.nextCursor || !!result.extra.truncated, skipped: result.extra.skipped as number | undefined, diagnostics };
	}
	let realRoot: string;
	try { realRoot = await realpath(sessionsRoot); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { sessions: [], total: 0, truncated: false, diagnostics }; throw error; }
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
			if (token.stopped() || live.size >= 5000) { truncated = true; listingComplete = false; break; }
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
				const { messages, visited: seen, branchLeafId } = sessionBranch(nodes, head, head === null ? null : parsed.branchLeafId);
				const parents = new Set([...nodes.values()].map((node) => node.parentId)), otherMessages: SearchMessage[] = [];
				for (const candidate of nodes.keys()) {
					if (parents.has(candidate)) continue;
					let next: string | null = candidate;
					while (next && !seen.has(next)) { seen.add(next); const node = nodes.get(next); if (!node) break; if (node.message) otherMessages.push({ ...node.message, branchLeafId: candidate }); next = node.parentId; }
				}
				parsed = { ...parsed, messages, otherMessages, branchLeafId,
					summary: { ...parsed.summary, firstMessage: messages.find((message) => message.role === 'user')?.text.slice(0, 500) ?? '' } };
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
	if (listingComplete && !request.workspace) for (const path of cache.entries.keys()) if (!live.has(path)) { cache.entries.delete(path); cache.dirty = true; }
	if (cache.dirty && sessionCaches.get(resolve(sessionsRoot)) === cache) {
		const payload = { version: 1, keepsRecentText: true, entries: [...cache.entries] };
		cache.dirty = false;
		cache.save = cache.save.then(() => writeStateFileAsync(join(resolve(sessionsRoot), '.desktop-search-v1.json'), payload))
			.catch(() => { cache.dirty = true; }); // Keep results usable and retry persistence on a future search.
		await cache.save;
		if (token.cancelled()) return cancelled();
	}
	results.sort((a, b) => Number(!!a.otherBranch) - Number(!!b.otherBranch) || Date.parse(b.modified) - Date.parse(a.modified) || a.resultId.localeCompare(b.resultId));
	const result = page(key, results, { truncated, skipped }, undefined, request.limit);
	return { sessions: result.results, total: result.total, nextCursor: result.nextCursor, truncated: truncated || !!result.nextCursor,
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
	rulesByWorkspace.set(key, next); projectCaches.delete(key);
}
/** Compiled once per pattern: linear-time NFA avoids ReDoS on nested wildcards while matching up to 20,000 paths. */
function globMatcher(pattern: string): (path: string) => boolean {
	// State kinds: 0=lit, 1=any(?), 2=star(*), 3=globstar(**), 4=globstarSlashEntry(**/), 5=globstarSlashLoop
	const normalized = pattern.replace(/\\/g, '/').toLowerCase();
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
	return (path) => {
		const text = path.toLowerCase();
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
type ProjectCache = { key: string; dirs: Map<string, number>; files: ProjectSearchMatch[]; ignored: number; unreadable: number; truncated: boolean };
const projectCaches = new Map<string, ProjectCache>();
async function enumerateProject(root: string, rules: ProjectSearchRules, refresh: boolean, cancelled: () => boolean): Promise<ProjectCache> {
	const key = digest(rules), previous = projectCaches.get(root);
	if (!refresh && previous?.key === key) {
		let changed = false;
		for (const [path, modified] of previous.dirs) { if (cancelled()) break; try { if ((await lstat(path)).mtimeMs !== modified) { changed = true; break; } } catch { changed = true; break; } }
		if (!changed && !cancelled()) return previous;
	}
	const cache: ProjectCache = { key, dirs: new Map(), files: [], ignored: 0, unreadable: 0, truncated: false }, pending = [root];
	const excluded = rules.exclude.map(globMatcher), ignoredDirectories = new Set(rules.ignoredDirectories.map((name) => name.toLocaleLowerCase()));
	let count = 0;
	while (pending.length) {
		if (cancelled() || count >= MAX_ENTRIES) { cache.truncated = true; break; }
		const path = pending.shift()!;
		try {
			const details = await lstat(path);
			if (!details.isDirectory() || details.isSymbolicLink() || !within(root, await realpath(path))) continue;
			cache.dirs.set(path, details.mtimeMs);
			for await (const entry of await opendir(path)) {
				if (++count > MAX_ENTRIES || cancelled()) { cache.truncated = true; break; }
				if (entry.isSymbolicLink() || !entry.isFile() && !entry.isDirectory()) continue;
				if (entry.isDirectory() && ignoredDirectories.has(entry.name.toLocaleLowerCase())) { cache.ignored++; continue; }
				const child = join(path, entry.name), relativePath = relative(root, child).split(sep).join('/');
				if (excluded.some((matches) => matches(relativePath) || entry.isDirectory() && matches(`${relativePath}/`))) { cache.ignored++; continue; }
				if (entry.isDirectory()) pending.push(child);
				cache.files.push({ name: entry.name, path: relativePath, kind: entry.isDirectory() ? 'directory' : 'file', resultId: relativePath });
			}
		} catch { cache.unreadable++; }
	}
	cache.files.sort((a, b) => a.path.localeCompare(b.path));
	// An access error can disappear without a directory mtime change.
	if (!cancelled()) {
		if (cache.unreadable) projectCaches.delete(root);
		else projectCaches.set(root, cache);
	}
	// Out of time: the last full listing finds more than a barely started one, and every match is checked on disk anyway.
	else if (cache.truncated && previous?.key === key && previous.files.length > cache.files.length) return { ...previous, truncated: true };
	return cache;
}
export async function searchProjectFiles(cwd: string, request: ProjectSearchRequest): Promise<ProjectSearchPage> {
	if (!request || typeof request !== 'object') throw new Error('搜索参数无效');
	const terms = queryTerms(request.query, true), token = begin('files', request.requestId);
	if (typeof cwd !== 'string' || !cwd || !isAbsolute(cwd)) throw new Error('请先打开工作区');
	if (request.mode !== undefined && !['path', 'content'].includes(request.mode)) throw new Error('文件搜索模式无效');
	if (request.caseSensitive !== undefined && typeof request.caseSensitive !== 'boolean') throw new Error('大小写选项无效');
	const rules = request.rules ? validateProjectSearchRules(request.rules) : getProjectSearchRules(cwd);
	const root = await realpath(cwd), key = digest([root, { ...request, cursor: undefined, requestId: undefined, limit: undefined, refresh: undefined }, rules]);
	if (!(await stat(root)).isDirectory()) throw new Error('工作区不是文件夹');
	const diagnostics = { elapsedMs: 0, filesRead: 0, bytesRead: 0, indexed: 0 };
	const cancelled = (): ProjectSearchPage => ({ files: [], total: 0, truncated: true, cancelled: true, ignoredDirectories: rules.ignoredDirectories, rules,
		skipReasons: { binary: 0, large: 0, unreadable: 0, ignored: 0 }, diagnostics });
	if (token.cancelled()) return cancelled();
	if (request.cursor) {
		const result = page<ProjectSearchMatch>(key, [], {}, request.cursor, request.limit);
		return { ...result.extra, files: result.results, nextCursor: result.nextCursor, total: result.total, truncated: !!result.nextCursor || !!result.extra.truncated, diagnostics } as ProjectSearchPage;
	}
	const cache = await enumerateProject(root, rules, !!request.refresh, token.stopped);
	token.reserve(MIN_CHECK_TIME);
	const skipReasons = { binary: 0, large: 0, unreadable: cache.unreadable, ignored: cache.ignored }, results: ProjectSearchMatch[] = [];
	let truncated = cache.truncated;
	const included = rules.include.map(globMatcher);
	const pathTerms = terms.map(term => literalSearchPattern(term.replace(/\\/g, '/'), request.caseSensitive));
	const content = request.mode === 'content' && terms.length ? literalSearchPattern(request.query, request.caseSensitive) : null;
	// An entry that is not a link itself resolves inside the root exactly when its
	// directory does, so one realpath per directory covers all of its matches.
	const directories = new Map<string, Promise<boolean>>();
	const detailsOf = async (entry: ProjectSearchMatch) => {
		const path = join(root, entry.path), details = await lstat(path);
		if (details.isSymbolicLink() || entry.kind === 'file' && !details.isFile()) return null;
		const directory = dirname(path);
		let inside = directories.get(directory);
		if (!inside) directories.set(directory, inside = realpath(directory).then((target) => within(root, target)));
		return await inside ? { path, details } : null;
	};
	const candidates: ProjectSearchMatch[] = [];
	for (const entry of cache.files) {
		if (entry.kind === 'directory' && (!request.includeDirectories || request.mode === 'content')) continue;
		if (included.length && !included.some((matches) => matches(entry.path))) { skipReasons.ignored++; continue; }
		diagnostics.indexed++;
		if (request.mode !== 'content' && !pathTerms.every(term => entry.path.search(term) >= 0)) continue;
		candidates.push(entry);
	}
	if (request.mode !== 'content') for (let start = 0; start < candidates.length; start += VERIFY_BATCH) {
		if (token.stopped()) { truncated = true; break; }
		const checked = await Promise.all(candidates.slice(start, start + VERIFY_BATCH).map(async (entry) => {
			try {
				const found = await detailsOf(entry);
				return found && { ...entry, ...(found.details.isFile() ? { size: found.details.size } : {}) };
			} catch { skipReasons.unreadable++; return null; }
		}));
		for (const match of checked) if (match) results.push(match);
	} else if (content) for (const entry of candidates) {
		if (token.stopped() || diagnostics.bytesRead >= MAX_SCAN_BYTES) { truncated = true; break; }
		try {
			const found = await detailsOf(entry);
			if (!found) continue;
			const { path, details } = found;
			if (details.size > rules.maxFileBytes) { skipReasons.large++; continue; }
			if (diagnostics.bytesRead + details.size > MAX_SCAN_BYTES) { truncated = true; break; }
			const bytes = await readFile(path); diagnostics.filesRead++; diagnostics.bytesRead += bytes.length;
			if (bytes.includes(0)) { skipReasons.binary++; continue; }
			let text: string;
			try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { skipReasons.binary++; continue; }
			// A few MiB of short lines can expand to millions of strings with split().
			// Walk the original UTF-16 offsets, yielding periodically for cancellation.
			let start = 0, line = 1, lastYield = 0;
			for (let end = 0; end <= text.length; end++) {
				if (end - lastYield >= 256 * 1024) {
					lastYield = end;
					await setImmediate();
					if (token.stopped()) { truncated = true; break; }
				}
				const code = text.charCodeAt(end);
				if (code !== 10 && code !== 13 && end !== text.length) continue;
				const column = end - start >= request.query.length ? text.slice(start, end).search(content) : -1;
				if (column >= 0) {
					const excerpt = text.slice(start + Math.max(0, column - 65), Math.min(end, start + column + request.query.length + 155));
					// A paginated snippet must not retain the complete decoded file in V8.
					results.push({ ...entry, size: details.size, resultId: `${entry.path}:${line}:${column + 1}`, line, column: column + 1,
						snippet: Buffer.from(excerpt, 'utf16le').toString('utf16le') });
					if (results.length >= MAX_ENTRIES) { truncated = true; break; }
				}
				if (code === 13 && text.charCodeAt(end + 1) === 10) end++;
				start = end + 1;
				line++;
			}
		} catch { skipReasons.unreadable++; }
		if (results.length >= MAX_ENTRIES) { truncated = true; break; }
	}
	if (token.cancelled()) return { files: [], total: 0, truncated: true, cancelled: true, ignoredDirectories: rules.ignoredDirectories, rules, skipReasons, diagnostics };
	truncated ||= token.stopped();
	const skipped = skipReasons.binary + skipReasons.large + skipReasons.unreadable;
	const extra = { truncated, skipped, ignoredDirectories: rules.ignoredDirectories, rules, skipReasons };
	const result = page(key, results, extra, undefined, request.limit);
	return { ...extra, files: result.results, total: result.total, nextCursor: result.nextCursor, truncated: truncated || !!result.nextCursor, diagnostics: { ...diagnostics, elapsedMs: Date.now() - token.started } };
}

export async function searchSessions(root: string, workspaces: string[], query: string, branchHeads: Record<string, string | null> = {}) {
	const result = await searchSessionsPage(root, workspaces, { query }, {}, branchHeads);
	return { sessions: result.sessions.map(({ resultId: _id, branchLeafId: _branch, ...item }) => item), truncated: result.truncated, ...(result.skipped ? { skipped: result.skipped } : {}) };
}
export async function searchWorkspaceFiles(cwd: string, query: string, options?: { includeDirectories?: boolean }) {
	if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some((key) => key !== 'includeDirectories') || options.includeDirectories !== undefined && typeof options.includeDirectories !== 'boolean')) throw new Error('文件搜索选项无效');
	const result = await searchProjectFiles(cwd, { query, ...options });
	return { files: result.files.map(({ resultId: _id, ...item }) => item), truncated: result.truncated, ...(result.skipped ? { skipped: result.skipped } : {}), ignoredDirectories: result.ignoredDirectories };
}
