import { getCurrentSystemMessage, toToolDeclaration } from '@earendil-works/pi-ai';
import { estimateTokens, type AgentSession, type SessionEntry } from '@earendil-works/pi-coding-agent';
import type { UiAttachment, UiContextEstimate, UiContextPart, UiContextUsage, UiConversationRun, UiStatsDetails, UiStatsRequest, UiStatsStep, UiStatsTurn } from '@pidesktop/shared';
import { readConversationRuns, storedRun } from './conversationRuns.ts';
import { addMeasuredUsage } from './sessionMetrics.ts';

const PAGE_SIZE = 16;
const STEP_PAGE = 60;
const label = (value: unknown) => typeof value === 'string' ? value.slice(0, 120) : undefined;

function measured(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function charge(turn: UiStatsTurn, step: UiStatsStep, entry: SessionEntry) {
	addMeasuredUsage(turn, entry);
	addMeasuredUsage(step, entry);
}

type ReadAttachments = (message: { role: string; content: unknown }) => UiAttachment[] | undefined;
type Context = NonNullable<UiStatsDetails['context']>;
const toolName = (value: unknown) => typeof value === 'string' && /^[\w.-]{1,120}$/.test(value) ? value : undefined;

/** Keep each drill-down bounded even when the active tool catalog is very large. */
function rankedParts(group: Map<string, UiContextPart>): UiContextPart[] {
	const ranked = [...group.values()].sort((a, b) => b.tokens - a.tokens);
	if (ranked.length <= 8) return ranked;
	const rest = ranked.splice(8);
	ranked.push({ kind: 'otherTools', tokens: rest.reduce((n, part) => n + part.tokens, 0), count: rest.reduce((n, part) => n + part.count, 0) });
	return ranked;
}

/** Only return aggregate counts. Never send prompts, file bytes, tool arguments, or logs. */
function contextBreakdown(session: AgentSession, entries: SessionEntry[], usage: UiContextUsage | null, marker: string, readAttachments?: ReadAttachments): Context {
	const messages = session.messages;
	const system = getCurrentSystemMessage(messages);
	const estimate: UiContextEstimate = { system: 0, messages: 0, tools: 0, attachments: 0 };
	const groups = new Map<keyof UiContextEstimate, Map<string, UiContextPart>>();
	function add(group: keyof UiContextEstimate, kind: UiContextPart['kind'], tokens: number, name?: string) {
		if (!measured(tokens) || !tokens) return;
		estimate[group] = (estimate[group] ?? 0) + tokens;
		let parts = groups.get(group);
		if (!parts) groups.set(group, parts = new Map());
		const key = name ? 'tool:' + name : kind;
		const part = parts.get(key) ?? { kind, name, tokens: 0, count: 0 };
		part.count++;
		part.tokens += tokens;
		parts.set(key, part);
	}
	// Pi's system estimate already includes toolsAdded. Account for declarations only once.
	if (system) {
		const base = estimateTokens({ ...system, sections: undefined, toolsAdded: undefined });
		add('system', 'base', base);
		add('system', 'sections', estimateTokens({ ...system, toolsAdded: undefined }) - base);
	} else add('system', 'base', Math.ceil(session.systemPrompt.length / 4));
	// Active tools include a pending loadout change. The folded transcript is the fallback.
	const declarations = session.agent?.state?.tools ?? system?.toolsAdded;
	let partialDefinitions = false;
	if (declarations) {
		estimate.definitions = 0;
		let chars = 0;
		for (const tool of declarations) {
			let size: number;
			try { size = JSON.stringify(toToolDeclaration(tool)).length; }
			catch { partialDefinitions = true; continue; }
			const before = Math.ceil(chars / 4);
			chars += size + (chars ? 1 : 2); // Serialized array brackets and separators.
			add('definitions', 'tool', Math.ceil(chars / 4) - before, toolName(tool.name));
		}
	}
	for (const message of messages) {
		if (message.role === 'system' || (message.role === 'bashExecution' && message.excludeFromContext)) continue;
		const tokens = estimateTokens(message);
		if (!measured(tokens)) continue;
		if (message.role === 'toolResult') add('tools', 'tool', tokens, toolName(message.toolName));
		else if (message.role === 'bashExecution') add('tools', 'commands', tokens);
		else if (message.role === 'user') {
			const content = typeof message.content === 'string' ? message.content :
				message.content.filter(b => b.type === 'text').map(b => b.text).join('');
			const plain = Math.min(tokens, Math.ceil((content.split(marker, 1)[0] ?? '').length / 4));
			add('messages', 'desktopBackgroundNotificationId' in message ? 'background' : 'user', plain);
			let remaining = tokens - plain;
			if (!remaining) continue;
			for (const item of readAttachments?.(message) ?? []) {
				const size = item.kind === 'image'
					? estimateTokens({ role: 'user', content: [{ type: 'image', data: item.data, mimeType: item.mimeType }], timestamp: 0 })
					: Math.ceil(item.text.length / 4);
				const attributed = Math.min(remaining, size);
				add('attachments', item.kind === 'image' ? 'image' : item.source?.kind ?? 'text', attributed);
				remaining -= attributed;
			}
			add('attachments', 'metadata', remaining);
		} else add('messages', message.role === 'assistant' ? 'assistant'
			: message.role === 'compactionSummary' || message.role === 'branchSummary' ? 'summary' : 'other', tokens);
	}
	const parts: Context['parts'] = {};
	for (const [group, data] of groups) parts[group] = rankedParts(data);
	let compaction: Context['compaction'], reportedInput: number | undefined;
	for (const entry of entries) {
		if (entry.type === 'compaction' || entry.type === 'context_edit') reportedInput = undefined;
		if (entry.type === 'compaction') compaction = measured(entry.tokensBefore) ? { before: entry.tokensBefore } : undefined;
		if (entry.type === 'message' && entry.message.role === 'assistant'
			&& entry.message.api !== 'acp' && entry.message.stopReason !== 'error' && entry.message.stopReason !== 'aborted') {
			const counts = entry.message.usage;
			if (counts && [counts.input, counts.cacheWrite, counts.cacheRead].every(measured)) {
				const input = counts.input + counts.cacheWrite + counts.cacheRead;
				if (measured(input) && input > 0) {
					reportedInput = input;
					if (compaction) compaction.nextInput ??= input;
				}
			}
		}
	}
	return { usage, estimate, parts, compaction, reportedInput, ...(partialDefinitions && { partialDefinitions }) };
}

function spillSavings(details: unknown): number | undefined {
	if (!details || typeof details !== 'object' || !('desktopSpill' in details)) return;
	const spill = details.desktopSpill;
	if (!spill || typeof spill !== 'object' || !('savedTokens' in spill)) return;
	const saved = spill.savedTokens;
	return typeof saved === 'number' && Number.isSafeInteger(saved) && saved > 0 ? saved : undefined;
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
	if (request.trace !== undefined && !byId.has(request.trace)) throw new Error('会话分支或统计页已变化，请重新打开统计。');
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
			charge(turn, step, entry);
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
				if (message.api !== 'acp') charge(turn, step, entry);
				append(turn, step);
			} else if (message.role === 'toolResult') {
				const step: UiStatsStep = { kind: 'tool', label: toolName(message.toolName), error: message.isError };
				const saved = spillSavings(message.details);
				if (saved && Number.isSafeInteger((turn.savedTokens ?? 0) + saved)) {
					step.savedTokens = saved;
					turn.savedTokens = (turn.savedTokens ?? 0) + saved;
				}
				if (measured(message.durationMs)) {
					step.durationMs = message.durationMs;
					turn.toolMs = (turn.toolMs ?? 0) + message.durationMs;
				} else missingToolTime.add(turn.run.id);
				charge(turn, step, entry);
				append(turn, step);
			}
		}
	}
	for (const id of missingToolTime) delete byId.get(id)!.toolMs;
	return { total: runs.length, before: start > 0 ? turns[0]?.run.id : undefined, turns: turns.reverse() };
}

export function statsDetails(session: AgentSession, live: UiConversationRun | null, request: UiStatsRequest, usage: UiContextUsage | null | undefined, marker: string, readAttachments?: ReadAttachments) {
	if (session.sessionId !== request.sessionId || (session.sessionFile ?? null) !== request.sessionPath
		|| [request.before, request.trace].some(id => id !== undefined && (typeof id !== 'string' || id.length > 100))
		|| (request.stepOffset !== undefined && (!Number.isSafeInteger(request.stepOffset) || request.stepOffset < 0))) {
		throw new Error('会话或统计范围已变化，请重新打开统计。');
	}
	const entries = session.sessionManager.getBranch();
	const details = statsPage(entries, live, request);
	if (usage !== undefined) details.context = contextBreakdown(session, entries, usage, marker, readAttachments);
	return details;
}
