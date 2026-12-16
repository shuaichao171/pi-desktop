import { sidebarWorkspaceKey, type SidebarSession } from './sidebarOrganization.ts';

const STORAGE_KEY = 'pi-desktop.recent-projects.v2';
const LEGACY_STORAGE_KEY = 'pi-desktop.recent-projects.v1';
const LIMIT = 5;

export interface RecentProject {
	workspace: string;
	openedAt: string;
}

export interface RecentProjectState {
	visits: RecentProject[];
	seeded: boolean;
}

/** Keep visit order, but always use the registered spelling for workspace IPC. */
export function recentProjectList(
	projects: readonly string[],
	visits: readonly RecentProject[],
	seedSessions: readonly SidebarSession[] = [],
): RecentProject[] {
	const available = new Map(projects.map(path => [sidebarWorkspaceKey(path), path]));
	const result: RecentProject[] = [];
	for (const visit of visits) {
		const key = sidebarWorkspaceKey(visit.workspace);
		const workspace = available.get(key);
		if (!workspace) continue;
		available.delete(key);
		result.push({ workspace, openedAt: visit.openedAt });
		if (result.length === LIMIT) return result;
	}

	// Before this feature existed there were no visits. Use the last conversation
	// activity once, so later background updates never move these shortcuts.
	const latest = new Map<string, number>();
	for (const session of seedSessions) {
		if (session.archived) continue;
		const workspace = available.get(sidebarWorkspaceKey(session.workspace));
		if (!workspace) continue;
		const time = Date.parse(session.modified);
		if (time > (latest.get(workspace) ?? -Infinity)) latest.set(workspace, time);
	}
	for (const [workspace, time] of [...latest].sort((a, b) => b[1] - a[1])) {
		result.push({ workspace, openedAt: new Date(time).toISOString() });
		if (result.length === LIMIT) break;
	}
	return result;
}

export function readRecentProjects(storage?: Pick<Storage, 'getItem'>): RecentProjectState {
	try {
		const source = storage ?? globalThis.localStorage;
		// v1 mixed visits with history and could stop early. Keep its order and
		// let a successful load fill any remaining slots once.
		const value = JSON.parse(source?.getItem(STORAGE_KEY) ?? source?.getItem(LEGACY_STORAGE_KEY) ?? '[]');
		const visits = Array.isArray(value) ? value : value?.visits;
		if (Array.isArray(visits)) return {
			visits: visits.filter(entry => typeof entry?.workspace === 'string' && entry.workspace
				&& typeof entry.openedAt === 'string' && Number.isFinite(Date.parse(entry.openedAt))).slice(0, LIMIT),
			seeded: value.seeded === true,
		};
	} catch { /* Start with an empty history when storage is unavailable or invalid. */ }
	return { visits: [], seeded: false };
}

export function saveRecentProjects({ visits, seeded }: RecentProjectState, storage?: Pick<Storage, 'setItem'>): void {
	try { (storage ?? globalThis.localStorage)?.setItem(STORAGE_KEY, JSON.stringify({ visits: visits.slice(0, LIMIT), seeded })); }
	catch { /* Keep navigation and the in-memory list working without storage. */ }
}
