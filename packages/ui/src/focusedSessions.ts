import type { UiSessionRuntimeState } from '@pidesktop/shared';
import { sessionRuntimeKey } from './managementState.ts';
import type { SidebarSession } from './sidebarOrganization';

export type FocusedSessionReason = 'waiting-approval' | 'waiting-input' | 'failed' | 'unread' | 'subagents' | 'running' | 'pinned' | 'current' | 'recent';
export type FocusedSessionFilter = 'all' | 'attention' | 'running' | 'pinned';
export interface FocusedSession {
	session: SidebarSession;
	reason: FocusedSessionReason;
}

const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const RECENT_LIMIT = 5;
const reasonOrder: Record<FocusedSessionReason, number> = {
	'waiting-approval': 0, 'waiting-input': 1, failed: 2, unread: 3,
	subagents: 4, running: 4, pinned: 5, current: 6, recent: 7,
};

function running(session: SidebarSession): boolean {
	return session.runtime?.phase === 'running' || session.runtime?.subagentRunning === true;
}

function needsAttention(session: SidebarSession): boolean {
	const phase = session.runtime?.phase;
	return phase === 'waiting-approval' || phase === 'waiting-input' || phase === 'failed' || session.unread === true;
}

function focusReason(session: SidebarSession, currentPath: string | null | undefined, now: number): FocusedSessionReason | null {
	const phase = session.runtime?.phase;
	if (phase === 'waiting-approval' || phase === 'waiting-input' || phase === 'failed') return phase;
	if (session.runtime?.subagentRunning) return 'subagents';
	if (session.unread) return 'unread';
	if (phase === 'running') return 'running';
	if (session.pinned) return 'pinned';
	if (session.path === currentPath) return 'current';
	const modified = Date.parse(session.modified);
	return session.messageCount > 0 && Number.isFinite(modified) && modified >= now - RECENT_WINDOW_MS && modified <= now ? 'recent' : null;
}

/** Build priorities from actual conversation state; recent history only fills five quiet slots. */
export function selectFocusedSessions(
	sessions: readonly SidebarSession[],
	options: {
		runtimes?: Record<string, UiSessionRuntimeState>;
		currentPath?: string | null;
		filter?: FocusedSessionFilter;
		now?: number;
	} = {},
): FocusedSession[] {
	const now = options.now ?? Date.now();
	const seen = new Set<string>();
	const selected: (FocusedSession & { index: number })[] = [];
	for (const [index, original] of sessions.entries()) {
		if (original.archived || seen.has(original.path)) continue;
		seen.add(original.path);
		const runtime = options.runtimes?.[sessionRuntimeKey(original.workspace, original.path)];
		// Explicit idle is authoritative too: a stale summary must not keep a run alive.
		const session = runtime ? { ...original, runtime } : original;
		if (options.filter === 'attention' && !needsAttention(session)) continue;
		if (options.filter === 'running' && !running(session)) continue;
		if (options.filter === 'pinned' && !session.pinned) continue;
		const reason = focusReason(session, options.currentPath, now);
		if (reason) selected.push({ session, reason, index });
	}
	selected.sort((left, right) => {
		const rank = reasonOrder[left.reason] - reasonOrder[right.reason];
		if (rank) return rank;
		// A streaming modified stamp must not keep shuffling concurrently running work.
		const timestamp = ({ session, reason }: FocusedSession) => (reason === 'running' || reason === 'subagents')
			? Date.parse(session.created ?? '')
			: reason === 'unread' && Number.isFinite(session.unreadAt) ? session.unreadAt! : Date.parse(session.modified);
		const leftTime = timestamp(left), rightTime = timestamp(right);
		const leftValid = Number.isFinite(leftTime), rightValid = Number.isFinite(rightTime);
		if (leftValid !== rightValid) return leftValid ? -1 : 1;
		return leftValid && leftTime !== rightTime ? rightTime - leftTime : left.index - right.index;
	});
	let recentCount = 0;
	return selected.filter(({ reason }) => reason !== 'recent' || recentCount++ < RECENT_LIMIT)
		.map(({ session, reason }) => ({ session, reason }));
}
