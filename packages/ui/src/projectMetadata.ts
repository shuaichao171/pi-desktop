import type { AgentBridge, WorkspaceProjectAppearance, WorkspaceProjectNickname } from '@pidesktop/shared';

type ProjectBridge = Pick<AgentBridge, 'getProjectNickname' | 'getProjectAppearance' | 'setProjectNickname' | 'setProjectAppearance'>;
type Entry = {
	name?: WorkspaceProjectNickname;
	bar?: string | null;
	anim?: string | null;
	barVersion: number;
	animVersion: number;
	loadedAt?: number;
	reading?: boolean;
	writing?: Promise<void>;
};

// Revisit an external .code-workspace edit when its project becomes active.
// Switching projects must not re-scan every other directory.
const REVALIDATE_MS = 60_000;

function snapshot(entries: Map<string, Entry>) {
	const names: Record<string, WorkspaceProjectNickname> = {};
	const bars: Record<string, string | null> = {};
	const anims: Record<string, string | null> = {};
	for (const [path, entry] of entries) {
		if (entry.name) names[path] = entry.name;
		if (entry.bar !== undefined) bars[path] = entry.bar;
		if (entry.anim !== undefined) anims[path] = entry.anim;
	}
	return { names, bars, anims };
}

/** One cache per renderer bridge. The sidebar owns membership, search only subscribes. */
export function createProjectMetadata(bridge: ProjectBridge | null) {
	const entries = new Map<string, Entry>();
	const listeners = new Set<() => void>();
	let value = snapshot(entries);
	let scheduled = false;
	function publish() {
		scheduled = false;
		value = snapshot(entries);
		for (const listener of listeners) listener();
	}
	// IPC responses arrive in separate tasks. Publish the available results together
	// without holding up the rest of the list for one slow directory.
	function schedule() {
		if (scheduled) return;
		scheduled = true;
		if (typeof requestAnimationFrame === 'undefined') queueMicrotask(publish);
		else requestAnimationFrame(publish);
	}
	async function read(path: string, entry: Entry) {
		if (!bridge) return;
		entry.reading = true;
		const { name, barVersion, animVersion } = entry;
		const [nickname, style] = await Promise.allSettled([
			Promise.resolve().then(() => bridge.getProjectNickname(path)),
			Promise.resolve().then(() => bridge.getProjectAppearance(path)),
		]);
		if (entries.get(path) !== entry) return;
		entry.reading = false;
		// Local edits made while reading always take priority.
		if (nickname.status === 'fulfilled') {
			entry.name = entry.name && entry.name !== name
				? { ...nickname.value, nickname: entry.name.nickname }
				: nickname.value;
		}
		if (style.status === 'fulfilled') {
			if (barVersion === entry.barVersion) entry.bar = style.value.bar;
			if (animVersion === entry.animVersion) entry.anim = style.value.anim;
		}
		if (nickname.status === 'fulfilled' && style.status === 'fulfilled') entry.loadedAt = Date.now();
		schedule();
	}
	return {
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		getSnapshot: () => value,
		sync(projects: readonly string[], active: string) {
			if (!bridge) return;
			const paths = new Set(projects);
			for (const path of entries.keys()) if (!paths.has(path)) { entries.delete(path); schedule(); }
			for (const path of paths) {
				let entry = entries.get(path);
				if (!entry) { entry = { barVersion: 0, animVersion: 0 }; entries.set(path, entry); }
				if (entry.reading || entry.writing) continue;
				if (entry.loadedAt !== undefined && (path !== active || Date.now() - entry.loadedAt < REVALIDATE_MS)) continue;
				void read(path, entry);
			}
		},
		async rename(path: string, nickname: string) {
			const entry = entries.get(path);
			if (!entry || !bridge) return;
			await bridge.setProjectNickname(path, nickname);
			if (entries.get(path) !== entry) return;
			entry.name = { nickname: nickname || null, hasWorkspaceFile: entry.name?.hasWorkspaceFile ?? false };
			publish();
		},
		applyAppearance(path: string, patch: Partial<WorkspaceProjectAppearance>) {
			const entry = entries.get(path);
			if (!entry || !bridge) return;
			// The two fields are written independently (reset writes both in succession).
			// A failed bar write must roll back even if a later animation edit succeeds.
			if (patch.bar !== undefined) { entry.barVersion++; entry.bar = patch.bar; }
			if (patch.anim !== undefined) { entry.animVersion++; entry.anim = patch.anim; }
			const { barVersion, animVersion } = entry;
			publish();
			const write: Promise<void> = (entry.writing ?? Promise.resolve()).then(() => bridge.setProjectAppearance(path, patch)).catch(async () => {
				const stored = await bridge.getProjectAppearance(path).catch(() => null);
				if (entries.get(path) !== entry) return;
				if (patch.bar !== undefined && entry.barVersion === barVersion) entry.bar = stored?.bar ?? null;
				if (patch.anim !== undefined && entry.animVersion === animVersion) entry.anim = stored?.anim ?? null;
				if (!stored) entry.loadedAt = undefined;
				publish();
			}).finally(() => {
				if (entry.writing === write) entry.writing = undefined;
			});
			entry.writing = write;
			return write;
		},
	};
}

const caches = new WeakMap<ProjectBridge, ReturnType<typeof createProjectMetadata>>();
const empty = createProjectMetadata(null);
export function projectMetadataFor(bridge: ProjectBridge | null) {
	if (!bridge) return empty;
	let cache = caches.get(bridge);
	if (!cache) { cache = createProjectMetadata(bridge); caches.set(bridge, cache); }
	return cache;
}
