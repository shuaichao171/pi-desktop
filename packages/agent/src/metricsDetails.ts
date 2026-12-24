import { getCurrentSystemMessage } from '@earendil-works/pi-ai';
import { estimateTokens, type AgentSession, type SessionEntry } from '@earendil-works/pi-coding-agent';
import type { UiContextUsage, UiConversationRun, UiSessionStats, UiStatsDetails, UiStatsRequest, UiStatsStep, UiStatsTurn } from '@pidesktop/shared';
import { readConversationRuns, storedRun } from './conversationRuns.ts';

const PAGE_SIZE = 16;
const STEP_PAGE = 60;
const label = (value: unknown) => typeof value === 'string' ? value.slice(0, 120) : undefined;
const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
type Tokens = UiSessionStats['tokens'];
type Usage = Omit<Tokens, 'total'> & { cost?: { total?: number } };

function measured(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function charge(turn: UiStatsTurn, step: UiStatsStep, usage?: Usage) {
	if (!usage) return;
	const { input, output, cacheRead, cacheWrite } = usage;
	if (![input, output, cacheRead, cacheWrite].every(measured)) return;
	step.tokens = { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
	const totals = turn.tokens ??= zero();
	for (const key of Object.keys(totals) as Array<keyof Tokens>) totals[key] += step.tokens[key];
	const cost = usage.cost?.total;
	if (measured(cost)) {
		step.cost = cost;
		turn.cost = (turn.cost ?? 0) + cost;
	}
}

/** Only return aggregate counts. Never send prompts, file bytes, tool arguments, or logs. */
function contextBreakdown(session: AgentSession, entries: SessionEntry[], usage: UiContextUsage | null, marker: string): UiStatsDetails['context'] {
	const messages = session.messages;
	const system = getCurrentSystemMessage(messages);
	const estimate = { system: system ? estimateTokens(system) : Math.ceil(session.systemPrompt.length / 4), messages: 0, tools: 0, attachments: 0 };
	for (const message of messages) {
		if (message.role === 'system' || (message.role === 'bashExecution' && message.excludeFromContext)) continue;
		const tokens = estimateTokens(message);
		if (!measured(tokens)) continue;
		if (message.role === 'toolResult' || message.role === 'bashExecution') estimate.tools += tokens;
		else if (message.role === 'user') {
			const content = typeof message.content === 'string' ? message.content :
				message.content.filter(b => b.type === 'text').map(b => b.text).join('');
			const plain = Math.min(tokens, Math.ceil((content.split(marker, 1)[0] ?? '').length / 4));
			estimate.messages += plain;
			estimate.attachments += tokens - plain;
		} else estimate.messages += tokens;
	}
	let compaction: NonNullable<UiStatsDetails['context']>['compaction'];
	for (const entry of entries) {
		if (entry.type === 'compaction') compaction = measured(entry.tokensBefore) ? { before: entry.tokensBefore } : undefined;
		if (compaction && compaction.nextInput === undefined && entry.type === 'message' && entry.message.role === 'assistant'
			&& entry.message.api !== 'acp' && entry.message.stopReason !== 'error' && entry.message.stopReason !== 'aborted') {
			const counts = entry.message.usage;
			const input = counts && counts.input + counts.cacheWrite + counts.cacheRead;
			if (measured(input) && input > 0) compaction.nextInput = input;
		}
	}
	return { usage, estimate, compaction };
}

type StepClock = { timestamp?: number; durationMs?: number; firstTokenMs?: number; retries?: number };

/** Derive only the requested turn summaries, with an optional bounded trace for one turn. */
export function statsPage(entries: SessionEntry[], live: UiConversationRun | null, request: UiStatsRequest): UiStatsDetails {
	const { runs, entryRuns } = readConversationRuns(entries, live);
	const end = request.before ? runs.findIndex(r => r.id === request.before) : runs.length;
	if (end < 0) throw new Error('会话分支已切换，请重新打开统计。');
	const start = Math.max(0, end - PAGE_SIZE);
	const turns: UiStatsTurn[] = runs.slice(start, end).map((run, index) => ({ run, ordinal: start + index + 1, stepCount: 0 }));
	const byId = new Map(turns.map(t => [t.run.id, t]));
	const clocks = new Map<string, StepClock[]>();
	for (const entry of entries) {
		const run = storedRun(entry);
		if (!run || !byId.has(run.id) || entry.type !== 'custom') continue;
		const steps = (entry.data as { steps?: StepClock[] }).steps;
		if (Array.isArray(steps)) clocks.set(run.id, steps);
	}
	const stepOffset = request.stepOffset ?? 0;
	function append(turn: UiStatsTurn, step: UiStatsStep) {
		const position = turn.stepCount++;
		if (turn.run.id === request.trace && position >= stepOffset && position < stepOffset + STEP_PAGE) (turn.steps ??= []).push(step);
	}
	const stepIndex = new Map<string, number>();
	const missingToolTime = new Set<string>();
	for (const entry of entries) {
		const id = entryRuns.get(entry.id), turn = id && byId.get(id);
		if (!turn) continue;
		if (entry.type === 'compaction' || entry.type === 'usage' || entry.type === 'branch_summary') {
			const step: UiStatsStep = entry.type === 'compaction' ? { kind: 'compaction' } :
				{ kind: 'assistant', label: entry.type === 'usage' ? label(entry.model) : undefined };
			charge(turn, step, entry.usage);
			append(turn, step);
		} else if (entry.type === 'message') {
			const message = entry.message;
			if (message.role === 'user') {
				const kind = 'desktopBackgroundNotificationId' in message ? 'background' : 'user';
				turn.trigger ??= kind;
				append(turn, { kind });
			} else if (message.role === 'assistant') {
				const index = stepIndex.get(turn.run.id) ?? 0;
				stepIndex.set(turn.run.id, index + 1);
				const clock = clocks.get(turn.run.id)?.[index];
				const step: UiStatsStep = { kind: 'assistant', label: label(message.model), error: message.stopReason === 'error' };
				if (clock && clock.timestamp === message.timestamp) {
					if (measured(clock.retries) && clock.retries) append(turn, { kind: 'retry', label: String(clock.retries) });
					if (measured(clock.durationMs)) step.durationMs = clock.durationMs;
					if (measured(clock.firstTokenMs)) step.firstTokenMs = clock.firstTokenMs;
				}
				if (message.api !== 'acp') charge(turn, step, message.usage);
				append(turn, step);
			} else if (message.role === 'toolResult') {
				const step: UiStatsStep = { kind: 'tool', label: label(message.toolName), error: message.isError };
				if (measured(message.durationMs)) {
					step.durationMs = message.durationMs;
					turn.toolMs = (turn.toolMs ?? 0) + message.durationMs;
				} else missingToolTime.add(turn.run.id);
				charge(turn, step, message.usage);
				append(turn, step);
			}
		}
	}
	for (const id of missingToolTime) delete byId.get(id)!.toolMs;
	return { total: runs.length, before: start > 0 ? turns[0]?.run.id : undefined, turns: turns.reverse() };
}

export function statsDetails(session: AgentSession, live: UiConversationRun | null, request: UiStatsRequest, usage: UiContextUsage | null | undefined, marker: string) {
	if (session.sessionId !== request.sessionId || (session.sessionFile ?? null) !== request.sessionPath
		|| [request.before, request.trace].some(id => id !== undefined && (typeof id !== 'string' || id.length > 100))
		|| (request.stepOffset !== undefined && (!Number.isSafeInteger(request.stepOffset) || request.stepOffset < 0))) {
		throw new Error('会话或统计范围已变化，请重新打开统计。');
	}
	const entries = session.sessionManager.getBranch();
	const details = statsPage(entries, live, request);
	if (usage !== undefined) details.context = contextBreakdown(session, entries, usage, marker);
	return details;
}
