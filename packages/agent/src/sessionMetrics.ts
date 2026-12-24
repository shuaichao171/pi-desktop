import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { UiConversationRun, UiSessionStats } from '@pidesktop/shared';
import { readConversationRuns } from './conversationRuns.ts';

/** Shared by replay and live polling. Missing timings must stay unknown even
 * if another tool later in the turn reports a duration. */
export class TurnUsage {
	private outputTokens = 0;
	private toolMs?: number;
	private missingToolTime = false;
	private usage?: { input: number; cacheRead: number; cacheWrite: number; cost: number };

	add(entry: SessionEntry): void {
		if (entry.type !== 'message') return;
		const message = entry.message;
		if (message.role === 'toolResult') {
			if (message.durationMs !== undefined && Number.isFinite(message.durationMs) && message.durationMs >= 0) {
				this.toolMs = (this.toolMs ?? 0) + message.durationMs;
			} else this.missingToolTime = true;
		}
		if (message.role !== 'assistant') return;
		const output = message.usage?.output;
		if (Number.isFinite(output) && output > 0) this.outputTokens += output;
		if (message.usage && message.api !== 'acp' && Number.isFinite(message.usage.input)) {
			const usage = this.usage ??= { input: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
			usage.input += message.usage.input;
			usage.cacheRead += message.usage.cacheRead || 0;
			usage.cacheWrite += message.usage.cacheWrite || 0;
			usage.cost += message.usage.cost?.total || 0;
		}
	}

	describe(run: UiConversationRun, durationMs: number | null) {
		return {
			id: run.id, durationMs, outputTokens: this.outputTokens, running: run.status === 'running',
			...(run.generation && { generation: run.generation }),
			...(!this.missingToolTime && this.toolMs !== undefined && { toolMs: this.toolMs }),
			...(this.usage && { usage: this.usage }),
		};
	}
}

/** Use the full selected branch, rather than the paginated renderer timeline. */
export function sessionTiming(entries: SessionEntry[], live: UiConversationRun | null, now = Date.now(), preceding?: SessionEntry): NonNullable<UiSessionStats['timing']> {
	const { runs, entryRuns } = readConversationRuns(entries, live, preceding);
	const elapsed = (run: UiConversationRun): number | null => run.finishedAt !== null
		? Math.max(0, run.finishedAt - run.startedAt)
		: run.status === 'running' ? Math.max(0, now - run.startedAt) : null;
	const hasUntrackedMessages = entries.some(entry => entry.type === 'message'
		&& (entry.message.role === 'user' || entry.message.role === 'assistant') && !entryRuns.has(entry.id));
	const durations = runs.map(elapsed);
	const latest = runs.at(-1);
	const usage = new TurnUsage();
	if (latest) for (const entry of entries) if (entryRuns.get(entry.id) === latest.id) usage.add(entry);
	return {
		sampledAt: now,
		durationMs: hasUntrackedMessages || durations.some(value => value === null) ? null : durations.reduce<number>((sum, value) => sum + (value ?? 0), 0),
		running: runs.some(run => run.status === 'running'),
		latestRun: latest ? usage.describe(latest, elapsed(latest)) : null,
	};
}
