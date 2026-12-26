import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { UiConversationRun, UiSessionStats, UiStatsStep } from '@pidesktop/shared';
import { readConversationRuns } from './conversationRuns.ts';

const measured = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const fields = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
// Only assistant and standalone usage records require measurements. A tool
// without billed usage is normal and must not taint the enclosing total.
function usageOf(entry: SessionEntry) {
	if (entry.type === 'usage') return entry.usage ?? null;
	if (entry.type === 'compaction' || entry.type === 'branch_summary') return entry.usage ?? undefined;
	if (entry.type === 'message') {
		if (entry.message.role === 'assistant') {
			const { api, usage } = entry.message;
			// AcpTurnAssembler supplies EMPTY_USAGE to satisfy Pi's message shape.
			// The provider's actual counts and charges remain unknown.
			if (api === 'acp' && usage?.cost?.total === 0 && fields.every(key => usage[key] === 0)) return null;
			return usage ?? null;
		}
		if (entry.message.role === 'toolResult') return entry.message.usage ?? undefined;
	}
}

export function incompleteUsage(entry: SessionEntry): boolean {
	const usage = usageOf(entry);
	return usage !== undefined && (!usage || !measured(usage.cost?.total) || fields.some(key => !measured(usage[key])));
}

/** Preserve each measured field independently for session, turn and step totals. */
export function addMeasuredUsage(target: Pick<UiStatsStep, 'tokens' | 'cost' | 'partialTokens' | 'partialCost'>, entry: SessionEntry): void {
	const usage = usageOf(entry);
	if (usage === undefined) return;
	for (const key of fields) {
		const value = usage?.[key];
		if (!measured(value)) { target.partialTokens = true; continue; }
		const totals = target.tokens ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		totals[key] += value;
		totals.total += value;
	}
	const cost = usage?.cost?.total;
	if (measured(cost)) target.cost = (target.cost ?? 0) + cost;
	else target.partialCost = true;
}

/** Shared by replay and live polling. Missing timings must stay unknown even
 * if another tool later in the turn reports a duration. */
export class TurnUsage {
	private outputTokens = 0;
	private partialOutput = false;
	private usageComplete = true;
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
		const measuredUsage = usageOf(entry);
		const output = measuredUsage?.output;
		if (measured(output)) this.outputTokens += output;
		else this.partialOutput = true;
		if (incompleteUsage(entry)) this.usageComplete = false;
		if (measuredUsage && measured(measuredUsage.input)) {
			const usage = this.usage ??= { input: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
			usage.input += measuredUsage.input;
			if (measured(measuredUsage.cacheRead)) usage.cacheRead += measuredUsage.cacheRead;
			if (measured(measuredUsage.cacheWrite)) usage.cacheWrite += measuredUsage.cacheWrite;
			if (measured(measuredUsage.cost?.total)) usage.cost += measuredUsage.cost.total;
		}
	}

	describe(run: UiConversationRun, durationMs: number | null) {
		return {
			id: run.id, durationMs, outputTokens: this.outputTokens, running: run.status === 'running',
			...(run.generation && { generation: run.generation }),
			...(!this.missingToolTime && this.toolMs !== undefined && { toolMs: this.toolMs }),
			...(this.partialOutput && { partialOutput: true }),
			...(this.usage && { usage: this.usage, usageComplete: this.usageComplete }),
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
