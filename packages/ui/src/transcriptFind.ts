import type { UiMessage, UiToolActivity } from '@pidesktop/shared';
import type { ConversationTimelineEntry } from './conversationTimeline';
import { findOccurrences, type FindOccurrence } from './conversationState.ts';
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
export function transcriptFindMatches(timeline: readonly ConversationTimelineEntry[], messages: readonly UiMessage[], activities: readonly UiToolActivity[], query: string): TranscriptFindMatch[] {
	if (!query.trim()) return [];
	const matches: TranscriptFindMatch[] = [];
	const visitMessage = (index: number) => {
		const message = messages[index];
		if (!message || message.systemKind === 'extension-notice') return;
		// A single pasted log can contain more hits than a JS call can take as arguments.
		for (const hit of findOccurrences([message], query)) matches.push(hit);
	};
	for (const entry of timeline) {
		if (entry.kind === 'message') { visitMessage(entry.index); continue; }
		for (const item of entry.entries) {
			if (item.kind === 'message') visitMessage(item.index);
			else for (const index of item.indices) {
				const activity = activities[index];
				if (activity) for (const hit of toolFindOccurrences(activity, query, entry.id)) matches.push(hit);
			}
		}
	}
	return matches;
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
