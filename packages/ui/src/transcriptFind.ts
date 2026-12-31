import type { UiMessage, UiToolActivity } from '@pidesktop/shared';
import type { ConversationTimelineEntry } from './conversationTimeline';
import { findOccurrences, searchableMessageText, type FindOccurrence } from './conversationState.ts';
import { activityTitleSummary } from './activityCopy.ts';

/** A hit inside a tool activity title; the row it reveals is the owning turn. */
export interface ToolFindOccurrence { kind: 'tool'; key: string; turnId: string; activityId: string; ordinal: number }
export type TranscriptFindMatch = FindOccurrence | ToolFindOccurrence;
export type TranscriptFindScope = 'conversation' | 'output' | 'changes';
export interface ToolOutputHit extends ToolFindOccurrence { start: number; end: number }

/** Searchable text of one tool activity head: tool kind plus title line, newline-separated so phrases never bridge the two. */
export function toolFindText(activity: UiToolActivity): string {
	const lines = [activity.tool, activityTitleSummary(activity)];
	if (activity.subagent) lines.push(activity.subagent.agent, activity.subagent.task ?? '');
	return lines.filter(Boolean).join('\n');
}

/** Case-insensitive pure substring (escaped) — same matcher family as message find. */
export function findRegExp(query: string): RegExp | null {
	const needle = query.trim();
	if (!needle) return null;
	return new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
}

export function toolFindOccurrences(activity: UiToolActivity, query: string, turnId: string): ToolFindOccurrence[] {
	const expression = findRegExp(query);
	if (!expression) return [];
	return Array.from(toolFindText(activity).matchAll(expression), (hit, ordinal) =>
		({ kind: 'tool' as const, key: `tool:${activity.id}:${hit.index}`, turnId, activityId: activity.id, ordinal }));
}

/**
 * Ordered find domain of the loaded transcript window: user/assistant/system
 * message text plus tool activity titles, in timeline (chronological) order.
 * Extension notices are transient popups, never transcript rows. Tool hits carry
 * the owning turn id — their content only renders inside the turn's fold.
 */
function visitTranscript(timeline: readonly ConversationTimelineEntry[], messages: readonly UiMessage[], activities: readonly UiToolActivity[],
	onMessage: (message: UiMessage) => void, onTool: (activity: UiToolActivity, turnId: string) => void) {
	const visitMessage = (index: number) => {
		const message = messages[index];
		if (message && message.systemKind !== 'extension-notice') onMessage(message);
	};
	for (const entry of timeline) {
		if (entry.kind === 'message') { visitMessage(entry.index); continue; }
		for (const item of entry.entries) {
			if (item.kind === 'message') visitMessage(item.index);
			else for (const index of item.indices) {
				const activity = activities[index];
				if (activity) onTool(activity, entry.id);
			}
		}
	}
}

export function transcriptFindMatches(timeline: readonly ConversationTimelineEntry[], messages: readonly UiMessage[], activities: readonly UiToolActivity[], query: string): TranscriptFindMatch[] {
	if (!query.trim()) return [];
	const matches: TranscriptFindMatch[] = [];
	visitTranscript(timeline, messages, activities, message => {
		for (const hit of findOccurrences([message], query)) matches.push(hit);
	}, (activity, turnId) => {
		for (const hit of toolFindOccurrences(activity, query, turnId)) matches.push(hit);
	});
	return matches;
}

// Keep the position after each block instead of allocating an object and key
// for every match. Both navigation directions rescan at most one block.
const BLOCK_SIZE = 256;
function indexText(expression: RegExp, text: string) {
	const offsets = [0];
	let count = 0;
	expression.lastIndex = 0;
	while (expression.test(text)) {
		if (++count % BLOCK_SIZE === 0) offsets.push(expression.lastIndex);
	}
	return { text: count ? text : '', offsets, count };
}
type IndexedText = ReturnType<typeof indexText>;

/** Keep only rendered text across edits to the current search. Never share
 * offsets between queries or retain a message that left the transcript. */
export function createTranscriptSearchText(render: (message: UiMessage) => string = searchableMessageText) {
	const cache = new WeakMap<UiMessage, { source: string; text: string }>();
	return (message: UiMessage) => {
		if (message.role !== 'assistant') return message.text;
		const saved = cache.get(message);
		if (saved && saved.source === message.text) return saved.text;
		const text = render(message);
		cache.set(message, { source: message.text, text });
		return text;
	};
}

/** Per-query index for the live transcript. A delta should only reparse the
 * changed message. Weak keys allow discarded history pages to be collected. */
export function createTranscriptFindIndex(query: string, textOf: (message: UiMessage) => string = searchableMessageText) {
	const expression = findRegExp(query);
	const cache = new WeakMap<UiMessage, { source: string; role: UiMessage['role']; hits: IndexedText }>();
	return (timeline: readonly ConversationTimelineEntry[], messages: readonly UiMessage[], activities: readonly UiToolActivity[]) => {
		let length = 0;
		const groups: { id: string; prefix: string; turnId?: string; first: number; hits: IndexedText }[] = [];
		const messageIds = new Set<string>(), turnIds = new Set<string>();
		if (expression) visitTranscript(timeline, messages, activities, message => {
			let record = cache.get(message);
			if (!record || record.source !== message.text || record.role !== message.role) {
				record = { source: message.text, role: message.role, hits: indexText(expression, textOf(message)) };
				cache.set(message, record);
			}
			if (!record.hits.count) return;
			groups.push({ id: message.id, prefix: message.id, first: length, hits: record.hits });
			messageIds.add(message.id);
			length += record.hits.count;
		}, (activity, turnId) => {
			const hits = indexText(expression, toolFindText(activity));
			if (!hits.count) return;
			groups.push({ id: activity.id, prefix: 'tool:' + activity.id, turnId, first: length, hits });
			turnIds.add(turnId);
			length += hits.count;
		});
		return {
			length, messageIds, turnIds,
			indexOf(key: string | null): number {
				if (!expression || !key) return -1;
				const split = key.lastIndexOf(':');
				const prefix = key.slice(0, split), start = Number(key.slice(split + 1));
				if (split < 0 || !Number.isSafeInteger(start) || start < 0 || key !== prefix + ':' + start) return -1;
				for (const group of groups) {
					if (group.prefix !== prefix) continue;
					const { offsets, text } = group.hits;
					const block = offsets.findLastIndex(offset => offset <= start);
					expression.lastIndex = offsets[block]!;
					let ordinal = block * BLOCK_SIZE;
					for (let hit = expression.exec(text); hit && hit.index <= start; hit = expression.exec(text)) {
						if (hit.index === start) return group.first + ordinal;
						ordinal++;
					}
				}
				return -1;
			},
			at(index: number): TranscriptFindMatch | undefined {
				if (!expression || !Number.isInteger(index) || index < 0 || index >= length) return;
				const group = groups.find(item => index < item.first + item.hits.count);
				if (!group) return;
				const ordinal = index - group.first;
				const { offsets, text } = group.hits;
				expression.lastIndex = offsets[Math.floor(ordinal / BLOCK_SIZE)]!;
				for (let i = ordinal % BLOCK_SIZE; i > 0; i--) expression.test(text);
				const hit = expression.exec(text);
				if (!hit) return;
				const key = group.prefix + ':' + hit.index;
				return group.turnId === undefined
					? { kind: 'message', messageId: group.id, start: hit.index, end: expression.lastIndex, ordinal, key }
					: { kind: 'tool', turnId: group.turnId, activityId: group.id, ordinal, key };
			},
		};
	};
}

/**
 * A short query can match every character of dozens of 48K outputs. Cache only
 * the count for each unchanged activity, materializing the selected hit lazily.
 * A new query gets a fresh index and removed activities can be garbage-collected.
 */
export function createToolOutputIndex(query: string) {
	const expression = findRegExp(query);
	const counts = new WeakMap<UiToolActivity, { detail: string; count: number }>();
	return (timeline: readonly ConversationTimelineEntry[], activities: readonly UiToolActivity[]) => {
		let length = 0;
		let truncated = false;
		const groups: { turnId: string; activityId: string; detail: string; first: number; count: number }[] = [];
		const turnIds = new Set<string>();
		for (const entry of timeline) {
			if (entry.kind !== 'turn') continue;
			for (const item of entry.entries) {
				if (item.kind !== 'tools') continue;
				for (const index of item.indices) {
					const activity = activities[index];
					if (activity?.detailTruncated) truncated = true;
					if (!expression || !activity?.detail) continue;
					const detail = activity.detail;
					const cached = counts.get(activity);
					let count = 0;
					if (cached?.detail === detail) count = cached.count;
					else {
						expression.lastIndex = 0;
						while (expression.test(detail)) count++;
						counts.set(activity, { detail, count });
					}
					if (!count) continue;
					groups.push({ turnId: entry.id, activityId: activity.id, detail, first: length, count });
					turnIds.add(entry.id);
					length += count;
				}
			}
		}
		return {
			length, turnIds, truncated,
			indexOf(key: string | null): number {
				if (!key) return -1;
				const split = key.lastIndexOf(':');
				const id = key.slice('output:'.length, split);
				const ordinal = Number(key.slice(split + 1));
				const group = groups.find(item => item.activityId === id);
				return group && ordinal >= 0 && ordinal < group.count ? group.first + ordinal : -1;
			},
			at(index: number): ToolOutputHit | undefined {
				if (!expression || index < 0 || index >= length) return;
				const group = groups.find(item => index < item.first + item.count);
				if (!group) return;
				const { activityId, turnId, detail } = group;
				const ordinal = index - group.first;
				expression.lastIndex = 0;
				for (let i = 0; i < ordinal; i++) expression.test(detail);
				const hit = expression.exec(detail);
				if (!hit) return;
				return { kind: 'tool', key: 'output:' + activityId + ':' + ordinal, turnId, activityId, ordinal, start: hit.index, end: expression.lastIndex };
			},
		};
	};
}

/** Wrap-around stepping over the ordered match list; empty sets and stale indexes clamp to the first match. */
export function stepFindIndex(current: number, total: number, delta: 1 | -1): number {
	if (total <= 0) return 0;
	const base = current >= 0 && current < total ? current : 0;
	return (base + delta + total) % total;
}

/** Cap for the sr-only placeholder: screen-reader brevity only — matching is data-driven, never limited by it. */
export const OMITTED_FIND_TEXT_LIMIT = 4000;

/**
 * sr-only placeholder text for a folded turn (data-find-omitted, Claude-style):
 * the searchable content the fold omits — tool title lines, then process texts.
 */
export function omittedFindText(parts: readonly string[]): string | null {
	const text = parts.map((part) => part.trim()).filter(Boolean).join('\n').replace(/\n{3,}/g, '\n\n').trim();
	if (!text) return null;
	return text.length > OMITTED_FIND_TEXT_LIMIT ? `${text.slice(0, OMITTED_FIND_TEXT_LIMIT)}…` : text;
}
