import type { UiInterruptedRun } from '@pidesktop/shared';

export type RecordTab = 'outputs' | 'deliveries' | 'recovery';
export interface RecordView { tab: RecordTab; query?: string; toolCallId?: string; trigger: HTMLElement | null }
let view: RecordView | null = null;
const listeners = new Set<() => void>();
export const recordsSnapshot = () => view;
export function subscribeRecords(fn: () => void) {
	listeners.add(fn);
	return () => { listeners.delete(fn); };
}
export function showRecords(value: Omit<RecordView, 'trigger'>, trigger = document.activeElement) {
	view = { ...value, trigger: trigger instanceof HTMLElement ? trigger : null };
	listeners.forEach(fn => fn());
}
export function closeRecords() {
	view = null;
	listeners.forEach(fn => fn());
}

// A renderer restart may lose the one-shot startup handoff. Retain unresolved
// paths for explicit review only. Never auto-send from this list.
const PENDING = 'pi.desktop.pendingInterrupted.v1';
const DISMISSED = 'pi.desktop.dismissedInterrupted.v1';
const AUTO = 'pi.desktop.resumeInterrupted';
const changes = new Set<() => void>();
let fallback: UiInterruptedRun[] | undefined;
export function pendingInterrupted(): UiInterruptedRun[] {
	if (fallback) return fallback;
	try {
		const saved = JSON.parse(localStorage.getItem(PENDING) ?? '[]');
		if (Array.isArray(saved)) return saved.filter(x => typeof x?.cwd === 'string' && typeof x.path === 'string');
	} catch { /* Private browsing can prohibit storage. */ }
	return [];
}
export function rememberInterrupted(add: UiInterruptedRun[], remove: UiInterruptedRun[] = []) {
	const items = new Map([...pendingInterrupted(), ...add].map(run => [run.path, run]));
	for (const run of remove) items.delete(run.path);
	fallback = [...items.values()];
	try { localStorage.setItem(PENDING, JSON.stringify(fallback)); fallback = undefined; } catch { /* in memory */ }
	changes.forEach(fn => fn());
}

// A startup reminder and the last persisted run can describe the same
// interruption. Dismissing it must not hide a future run in this session.
let dismissedFallback: string[] | undefined;
function dismissedIds(): string[] {
	if (dismissedFallback) return dismissedFallback;
	try {
		const saved = JSON.parse(localStorage.getItem(DISMISSED) ?? '[]');
		if (Array.isArray(saved)) return saved.filter(id => typeof id === 'string');
	} catch { /* Storage is optional. */ }
	return [];
}
export function interruptionDismissed(id: string, path: string) {
	const saved = dismissedIds();
	// Recovery copies retain the original run IDs. Older installations
	// recorded just the ID, so continue respecting those dismissals.
	return saved.includes(JSON.stringify([path, id])) || saved.includes(id);
}
export function dismissInterruption(run: UiInterruptedRun, id?: string) {
	if (id) {
		const key = JSON.stringify([run.path, id]);
		dismissedFallback = [...dismissedIds().filter(value => value !== key), key].slice(-100);
		try { localStorage.setItem(DISMISSED, JSON.stringify(dismissedFallback)); dismissedFallback = undefined; } catch { /* in memory */ }
	}
	rememberInterrupted([], [run]);
}
export function watchInterrupted(fn: () => void) {
	changes.add(fn);
	return () => { changes.delete(fn); };
}
export function autoResumeEnabled() {
	try { return localStorage.getItem(AUTO) !== 'off'; } catch { return true; }
}
export function storeAutoResume(enabled: boolean) {
	localStorage.setItem(AUTO, enabled ? 'on' : 'off');
}
