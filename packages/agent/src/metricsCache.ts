import type { AgentSession, SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent';
import type { UiConversationRun, UiSessionStats } from '@pidesktop/shared';
import { storedRun } from './conversationRuns.ts';
import { addMeasuredUsage, incompleteUsage, sessionTiming, TurnUsage } from './sessionMetrics.ts';

type Timing = NonNullable<UiSessionStats['timing']>;
type Sample = { count: number; leaf: string | null; existingChildren?: Set<string>; stats: UiSessionStats; timing: Timing; liveId?: string };
type Session = Pick<AgentSession, 'getSessionStats' | 'sessionManager' | 'sessionId'>;
const measured = (value: number) => Number.isFinite(value) && value >= 0;

/** Count all branches like Pi, including separate usage entries and summary costs. */
function addEntry(stats: UiSessionStats, entry: SessionEntry): void {
	const message = entry.type === 'message' ? entry.message : undefined;
	if (message) {
		stats.totalMessages++;
		if (message.role === 'user') stats.userMessages++;
		if (message.role === 'assistant') {
			stats.assistantMessages++;
			if (Array.isArray(message.content)) for (const block of message.content) if (block.type === 'toolCall') stats.toolCalls++;
		}
		if (message.role === 'toolResult') stats.toolResults++;
	}
	addMeasuredUsage(stats, entry);
}

/** Some older transcripts predate usage or price fields required by Pi. Only
 * fall back for incomplete measurements, never for unrelated SDK failures. */
function totals(session: Session, entries: SessionEntry[]): UiSessionStats {
	let failure: TypeError | undefined;
	try {
		const { sessionId, userMessages, assistantMessages, toolCalls, toolResults, totalMessages, tokens, cost } = session.getSessionStats();
		// A finite SDK sum may still include null (coerced to zero) or a
		// negative count hidden by the other samples.
		if (measured(cost) && Object.values(tokens).every(measured) && !entries.some(incompleteUsage)) {
			return { sessionId, userMessages, assistantMessages, toolCalls, toolResults, totalMessages, tokens: { ...tokens }, cost };
		}
	} catch (error) {
		if (!(error instanceof TypeError)) throw error;
		failure = error;
	}
	const stats: UiSessionStats = { sessionId: session.sessionId, userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0,
		totalMessages: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 };
	for (const entry of entries) addEntry(stats, entry);
	if (failure && !stats.partialCost && !stats.partialTokens) throw failure;
	return stats;
}

/** A descendant is append-only only if its exact parent chain accounts for every new entry. */
function additions(manager: SessionManager, old: Sample, count: number, leaf: string | null): SessionEntry[] | null {
	if (count < old.count) return null;
	// A branch can end between a run's start and finish. Its next messages or
	// closing marker belong to that same run, whose start is no longer pending.
	if (count > old.count && !old.liveId && old.timing.latestRun?.durationMs === null) return null;
	const entries: SessionEntry[] = [];
	for (let i = old.count; i < count; ++i) {
		const entry = leaf && manager.getEntry(leaf);
		if (!entry) return null;
		entries.push(entry);
		leaf = entry.parentId;
	}
	// A sibling may have been appended before navigating back to an old
	// descendant at exactly the same depth. Its usage is already in the total.
	if (leaf !== old.leaf || (entries.length && old.existingChildren?.has(entries.at(-1)!.id))) return null;
	return entries.reverse();
}

/**
 * The hot poll reads two scalar SDK fields. Accumulate only appended entries,
 * then finalize the just-closed run using the canonical receipt filtering.
 * Branch navigation and non-linear changes always go back to the canonical SDK.
 */
export class SessionMetricsCache {
	private sample?: Sample;
	private pending: SessionEntry[] = [];
	private preceding?: SessionEntry;
	private last?: SessionEntry;
	private manager?: SessionManager;
	private current?: TurnUsage;

	read(session: Session, live: UiConversationRun | null, now = Date.now()): UiSessionStats {
		const manager = session.sessionManager;
		const count = manager.getEntryCount(), leaf = manager.getLeafId();
		let sample = this.sample;
		const delta = sample && this.manager === manager && sample.stats.sessionId === session.sessionId
			? additions(manager, sample, count, leaf) : null;
		if (!sample || !delta) {
			const branch = manager.getBranch();
			const entries = branch.length < count ? manager.getEntries() : branch;
			const stats = totals(session, entries);
			const existingChildren = branch.length < count
				? new Set(entries.filter(entry => entry.parentId === leaf).map(entry => entry.id)) : undefined;
			const start = live ? branch.findLastIndex(entry => storedRun(entry)?.id === live.id) : -1;
			this.pending = start < 0 ? [] : branch.splice(start);
			this.preceding = branch.at(-1);
			this.last = this.pending.at(-1) ?? this.preceding;
			this.manager = manager;
			this.current = undefined;
			sample = this.sample = { count, leaf, existingChildren, stats, timing: sessionTiming(branch, null, now) };
		} else {
			for (const entry of delta) {
				addEntry(sample.stats, entry);
				if (!this.pending.length) this.preceding = this.last;
				this.pending.push(entry);
				this.last = entry;
			}
			sample.count = count;
			sample.leaf = leaf;
			if (delta.length) sample.existingChildren = undefined;
		}
		const timing = sample.timing;
		// A follow-up can already be active when we next sample. Keep only
		// its own entries in the live suffix, folding any earlier runs once.
		const changed = sample.liveId !== live?.id || !delta;
		const end = !live ? this.pending.length : changed
			? this.pending.findLastIndex(entry => storedRun(entry)?.id === live.id) : 0;
		if (end < 0) {
			// The tracker can publish a start even if its marker failed to
			// persist. Without a boundary the pending entries may span runs.
			this.sample = undefined;
			return { ...sample.stats, timing: sessionTiming(manager.getBranch(), live, now) };
		}
		if (end > 0) {
			const closed = this.pending.splice(0, end);
			const suffix = sessionTiming(closed, null, now, this.preceding);
			timing.durationMs = timing.durationMs === null || suffix.durationMs === null ? null : timing.durationMs + suffix.durationMs;
			timing.latestRun = suffix.latestRun ?? timing.latestRun;
			this.preceding = closed.at(-1);
			this.current = undefined;
		}
		let result = { ...timing, sampledAt: now };
		if (live) {
			if (changed || !this.current) {
				this.current = new TurnUsage();
				for (const entry of this.pending) this.current.add(entry);
			} else if (delta) for (const entry of delta) this.current.add(entry);
			const duration = Math.max(0, now - live.startedAt);
			result = { sampledAt: now, running: true, durationMs: timing.durationMs === null ? null : timing.durationMs + duration,
				latestRun: this.current.describe(live, duration) };
		}
		sample.liveId = live?.id;
		return { ...sample.stats, tokens: { ...sample.stats.tokens }, timing: structuredClone(result) };
	}

}
