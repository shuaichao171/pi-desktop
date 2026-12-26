import { randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import type { UiSessionGroup, UiSidebarGroupChange } from '@pidesktop/shared';
import { normalizeSessionPath } from './sessionPaths';
import { backupCorruptStateFileAsync, CorruptStateFileError, readStateFileAsync, writeStateFileAsync } from './stateFiles';

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isName(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 80
		&& !/[\u0000-\u001f\u007f]/.test(value);
}

function isId(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value);
}

function isSessionPath(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= 32768 && !value.includes('\0');
}

function nameKey(name: string): string { return name.toLowerCase(); }

function isSessionGroups(value: unknown): value is UiSessionGroup[] {
	if (!Array.isArray(value)) return false;
	const ids = new Set<string>();
	const names = new Set<string>();
	const paths = new Set<string>();
	for (const group of value) {
		if (!isRecord(group) || !isId(group.id) || !isName(group.name) || group.name !== group.name.trim()
			|| !Array.isArray(group.sessionPaths) || ids.has(group.id) || names.has(nameKey(group.name))) return false;
		ids.add(group.id);
		names.add(nameKey(group.name));
		for (const path of group.sessionPaths) {
			if (!isSessionPath(path) || paths.has(path)) return false;
			paths.add(path);
		}
	}
	return true;
}

/** Older versions validated resolved paths but saved the original spelling.
 * Prefer an exact, already visible membership when an older alias also exists. */
function normalizeMembership(groups: UiSessionGroup[]): UiSessionGroup[] {
	const paths = new Set(groups.flatMap(group => group.sessionPaths));
	for (const group of groups) {
		group.sessionPaths = group.sessionPaths.flatMap(path => {
			const normalized = isAbsolute(path) ? resolve(path) : path;
			if (normalized !== path && paths.has(normalized)) return [];
			paths.add(normalized);
			return [normalized];
		});
	}
	return groups;
}

function normalizeChange(value: unknown): UiSidebarGroupChange {
	if (!isRecord(value)) throw new Error('分组更新参数无效');
	if (value.type === 'create' || value.type === 'rename') {
		if (!isName(value.name)) throw new Error('分组名称须为 1–80 个字符');
		if (value.type === 'create') return { type: 'create', name: value.name.trim() };
		if (!isId(value.id)) throw new Error('分组编号无效');
		return { type: 'rename', id: value.id, name: value.name.trim() };
	}
	if (value.type === 'delete') {
		if (!isId(value.id)) throw new Error('分组编号无效');
		return { type: 'delete', id: value.id };
	}
	if (value.type === 'move-session') {
		const sessionPath = normalizeSessionPath(value.sessionPath);
		if (value.groupId !== null && !isId(value.groupId)) throw new Error('分组编号无效');
		const index = value.index;
		if (index !== undefined && index !== null && (typeof index !== 'number' || !Number.isInteger(index) || index < 0)) throw new Error('分组位置无效');
		return { type: 'move-session', sessionPath, groupId: value.groupId, index: typeof index === 'number' ? index : undefined };
	}
	if (value.type === 'reorder-groups') {
		if (!Array.isArray(value.ids) || value.ids.length === 0 || !value.ids.every((id: unknown) => isId(id))) throw new Error('分组顺序无效');
		return { type: 'reorder-groups', ids: value.ids };
	}
	throw new Error('分组更新类型无效');
}

/** One queue protects both definitions and membership, including reads and recovery. */
export class SessionGroupService {
	private queue: Promise<void> = Promise.resolve();
	private readonly path: string;
	private readonly validateSessionPath: (path: string) => Promise<void>;
	private readonly onCorruptState?: (backupPath: string) => void;

	constructor(options: {
		path: string;
		validateSessionPath: (path: string) => Promise<void>;
		onCorruptState?: (backupPath: string) => void;
	}) {
		this.path = options.path;
		this.validateSessionPath = options.validateSessionPath;
		this.onCorruptState = options.onCorruptState;
	}

	private enqueue<T>(action: () => Promise<T>): Promise<T> {
		const result = this.queue.then(action);
		this.queue = result.then(() => undefined, () => undefined);
		return result;
	}

	private async read(): Promise<UiSessionGroup[]> {
		try { return normalizeMembership(await readStateFileAsync(this.path, () => [], isSessionGroups)); }
		catch (error) {
			if (!(error instanceof CorruptStateFileError)) throw error;
			const backup = await backupCorruptStateFileAsync(this.path);
			this.onCorruptState?.(backup);
			return [];
		}
	}

	list(): Promise<UiSessionGroup[]> { return this.enqueue(() => this.read()); }

	/** The host verified both paths when staging the move. Keep the original
	 * beside the copy until commit or rollback removes exactly one of them. */
	copyMembership(source: string, target: string): Promise<UiSessionGroup[]> {
		return this.enqueue(async () => {
			source = normalizeSessionPath(source);
			target = normalizeSessionPath(target);
			const groups = await this.read();
			if (groups.some(group => group.sessionPaths.includes(target))) return groups;
			for (const group of groups) {
				const index = group.sessionPaths.indexOf(source);
				if (index < 0) continue;
				group.sessionPaths.splice(index + 1, 0, target);
				await writeStateFileAsync(this.path, groups);
				break;
			}
			return groups;
		});
	}

	/** Drops a session from every group (used when a conversation is deleted). */
	removeSession(path: string): Promise<UiSessionGroup[]> {
		return this.removeSessions([path]);
	}

	/** Drops multiple deleted sessions from every group in a single state write. */
	removeSessions(paths: Iterable<string>): Promise<UiSessionGroup[]> {
		const targets = new Set(Array.from(paths, normalizeSessionPath));
		if (!targets.size) return this.list();
		return this.enqueue(async () => {
			const groups = await this.read();
			let changed = false;
			const next = groups.map((group) => {
				const filtered = group.sessionPaths.filter((entry) => !targets.has(entry));
				if (filtered.length === group.sessionPaths.length) return group;
				changed = true;
				return { ...group, sessionPaths: filtered };
			});
			if (changed) await writeStateFileAsync(this.path, next);
			return next;
		});
	}

	update(value: UiSidebarGroupChange): Promise<UiSessionGroup[]> {
		return this.enqueue(async () => {
			const change = normalizeChange(value);
			const groups = await this.read();
			if (change.type === 'create' || change.type === 'rename') {
				if (groups.some((group) => nameKey(group.name) === nameKey(change.name)
					&& (change.type === 'create' || group.id !== change.id))) throw new Error('分组名称已存在');
			}
			if (change.type === 'create') groups.unshift({ id: randomUUID(), name: change.name, sessionPaths: [] });
			else if (change.type === 'rename' || change.type === 'delete') {
				const index = groups.findIndex((group) => group.id === change.id);
				if (index < 0) throw new Error('未找到分组');
				if (change.type === 'rename') groups[index]!.name = change.name;
				else groups.splice(index, 1);
		} else if (change.type === 'reorder-groups') {
			const byId = new Map(groups.map((group) => [group.id, group]));
			const reordered = change.ids.map((id) => byId.get(id)).filter((group) => group !== undefined);
			// A stale renderer may omit a group created after it loaded the list.
			// Reordering must be a complete permutation, never an implicit deletion.
			if (reordered.length !== groups.length || reordered.length !== change.ids.length
				|| reordered.length !== new Set(change.ids).size) throw new Error('分组顺序无效');
			groups.splice(0, groups.length, ...change.ids.map((id) => byId.get(id)!));
		} else {
			const target = change.groupId === null ? undefined : groups.find((group) => group.id === change.groupId);
			if (change.groupId !== null && !target) throw new Error('未找到分组');
			await this.validateSessionPath(change.sessionPath);
			for (const group of groups) group.sessionPaths = group.sessionPaths.filter((path) => path !== change.sessionPath);
			if (target) {
				const insertAt = change.index === undefined ? target.sessionPaths.length : Math.min(change.index, target.sessionPaths.length);
				target.sessionPaths.splice(insertAt, 0, change.sessionPath);
			}
		}
			await writeStateFileAsync(this.path, groups);
			return groups;
		});
	}

	flush(): Promise<void> { return this.queue; }
}
