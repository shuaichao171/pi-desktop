import type { UiSubagentFleetNode, UiSubagentFleetSnapshot, UiToolActivity } from '@pidesktop/shared';
import { CodexSubagents, type CodexSubagentHistory, type CodexSubagentRecord } from './acp/codexSubagents.ts';

export const CODEX_SUBAGENT_ENTRY = 'desktop.codex-subagent';

type Message = CodexSubagentRecord['messages'][number];
type TextEdit = string | { start: number; length: number; prefix: string; suffix: string };
type MessageEdit = Message | number | { index: number; text: TextEdit };
interface RecordDelta {
	id: string;
	delta: 1;
	set: Partial<Omit<CodexSubagentRecord, 'id' | 'messages'>>;
	unset: string[];
	messages?: MessageEdit[];
}
const RECORD_FIELDS = ['parentId', 'title', 'task', 'model', 'effort', 'state', 'startedAt', 'updatedAt', 'endedAt', 'activity', 'finalOutput', 'truncated', 'canCancel', 'hasLiveWork'] as const;

function sameMessageMetadata(left: Message, right: Message): boolean {
	const { text: _leftText, ...leftFields } = left, { text: _rightText, ...rightFields } = right;
	return JSON.stringify(leftFields) === JSON.stringify(rightFields);
}

/** Longest suffix of before matching a prefix of after, in linear time. */
function overlap(before: string, after: string): number {
	if (!after.length) return 0;
	const fallback = new Uint32Array(after.length);
	for (let i = 1, matched = 0; i < after.length; i++) {
		while (matched && after[i] !== after[matched]) matched = fallback[matched - 1]!;
		if (after[i] === after[matched]) matched++;
		fallback[i] = matched;
	}
	let matched = 0;
	for (let i = 0; i < before.length; i++) {
		while (matched && (matched === after.length || before[i] !== after[matched])) matched = fallback[matched - 1]!;
		if (before[i] === after[matched]) matched++;
	}
	return matched;
}

/** Retain a shared span instead of copying a growing (or tail-trimmed) stream. */
function editText(before: string, after: string): TextEdit {
	let length = 0;
	while (length < before.length && before[length] === after[length]) length++;
	let edit = { start: 0, length, prefix: '', suffix: after.slice(length) };
	// trim() keeps an ellipsis followed by the newest transcript suffix. Match
	// that retained window as well, so hitting 48K does not resume full copies.
	const offset = after.startsWith('…') ? 1 : 0;
	const retained = overlap(before, after.slice(offset));
	if (retained > length) {
		edit = { start: before.length - retained, length: retained, prefix: after.slice(0, offset), suffix: after.slice(offset + retained) };
	}
	return JSON.stringify(edit).length < JSON.stringify(after).length ? edit : after;
}

/** First observation is a snapshot; subsequent entries contain only changes. */
export function codexSubagentEntry(record: CodexSubagentRecord, previous?: CodexSubagentRecord): CodexSubagentRecord | RecordDelta {
	if (!previous) return record;
	const set: RecordDelta['set'] = {}, unset: string[] = [];
	for (const key of RECORD_FIELDS) {
		if (JSON.stringify(record[key]) === JSON.stringify(previous[key])) continue;
		if (record[key] === undefined) unset.push(key);
		else Object.assign(set, { [key]: record[key] });
	}
	const delta: RecordDelta = { id: record.id, delta: 1, set, unset };
	if (JSON.stringify(record.messages) !== JSON.stringify(previous.messages)) {
		delta.messages = record.messages.map(message => {
			const same = previous.messages.findIndex(old => old.text === message.text && sameMessageMetadata(old, message));
			if (same >= 0) return same;
			// ACP may reuse the default stream id across turns. Choose the smallest
			// edit, rather than diffing every later turn against the first message.
			let best: MessageEdit = message, size = JSON.stringify(message).length;
			if (message.id !== undefined) previous.messages.forEach((old, index) => {
				if (!sameMessageMetadata(old, message)) return;
				const edit = { index, text: editText(old.text, message.text) }, length = JSON.stringify(edit).length;
				if (length < size) { best = edit; size = length; }
			});
			return best;
		});
	}
	return delta;
}

function applyDelta(previous: CodexSubagentRecord | undefined, value: Record<string, unknown>): CodexSubagentRecord | undefined {
	if (!previous || !Array.isArray(previous.messages) || !value.set || typeof value.set !== 'object' || !Array.isArray(value.unset)) return;
	const record = { ...previous };
	for (const key of RECORD_FIELDS) {
		if (value.unset.includes(key)) delete record[key];
		if (Object.hasOwn(value.set, key)) Object.assign(record, { [key]: (value.set as Record<string, unknown>)[key] });
	}
	if (value.messages !== undefined) {
		if (!Array.isArray(value.messages) || value.messages.length > 80) return;
		const messages: Message[] = [];
		for (const raw of value.messages) {
			const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
			const index = typeof raw === 'number' ? raw : item?.index;
			if (index !== undefined) {
				if (!Number.isInteger(index) || Number(index) < 0) return;
				const old = previous.messages[Number(index)];
				if (!old || typeof old.text !== 'string') return;
				let text = old.text;
				if (item) {
					const edit = item.text;
					if (typeof edit === 'string') text = edit;
					else {
						if (!edit || typeof edit !== 'object') return;
						const { start, length, prefix, suffix } = edit as Record<string, unknown>;
						if (!Number.isInteger(start) || !Number.isInteger(length) || Number(start) < 0 || Number(length) < 0
							|| Number(start) + Number(length) > old.text.length || typeof prefix !== 'string' || typeof suffix !== 'string') return;
						text = prefix + old.text.slice(Number(start), Number(start) + Number(length)) + suffix;
					}
				}
				if (text.length > 48_000) return;
				messages.push({ ...old, text });
			} else {
				if (!item || typeof item.text !== 'string' || item.text.length > 48_000) return;
				messages.push(item as unknown as Message);
			}
		}
		record.messages = messages;
	}
	return record;
}

/** Latest bounded record per child, scoped to the selected conversation branch. */
export function readCodexSubagentHistory(entries: readonly { type: string; customType?: string; data?: unknown }[]): CodexSubagentHistory {
	// Keep delta bases even after a record leaves the visible budget: a reused
	// child ID can later be checkpointed relative to its last persisted record.
	const records = new Map<string, CodexSubagentRecord>();
	const retained = new Map<string, CodexSubagentRecord>();
	let omittedRecords = 0;
	for (const entry of entries) {
		if (entry.type !== 'custom' || entry.customType !== CODEX_SUBAGENT_ENTRY || !entry.data || typeof entry.data !== 'object') continue;
		const data = entry.data as Record<string, unknown>, id = data.id;
		if (typeof id !== 'string' || !id.trim() || id.length > 512) continue;
		if (data.delta !== undefined && data.delta !== 1) continue;
		const record = data.delta === 1 ? applyDelta(records.get(id), data) : data as unknown as CodexSubagentRecord;
		if (!record) continue;
		// Match restore's identity checks before spending the visible budget; a
		// corrupt snapshot or delta must not evict an otherwise valid transcript.
		const parentId = typeof record.parentId === 'string' && record.parentId.trim() ? record.parentId.slice(0, 512) : undefined;
		if (!parentId) continue;
		const visited = new Set([id]);
		let ancestor: string | undefined = parentId;
		while (ancestor && !visited.has(ancestor)) {
			visited.add(ancestor);
			ancestor = retained.get(ancestor)?.parentId;
		}
		if (ancestor) continue;
		records.set(id, record);
		if (!retained.has(id) && retained.size >= 64) {
			// Apply the live history budget when a child first appears, rather than
			// slicing by first appearance after all its state changes were replayed.
			const removable = [...retained.values()].find(old => !(typeof old.hasLiveWork === 'boolean' ? old.hasLiveWork : old.state === 'running' || old.state === 'queued' || old.canCancel === true)
				&& ![...retained.values()].some(child => child.parentId === old.id));
			omittedRecords += 1;
			if (!removable) continue;
			retained.delete(removable.id);
		}
		retained.set(id, { ...record, parentId });
	}
	const history = new CodexSubagents();
	history.restore({ version: 1, records: [...retained.values()], omittedRecords });
	return history.history;
}

/** Native child records have their own timeline row; their tool traffic stays in the child. */
export function codexSubagentActivity(record: CodexSubagentRecord, order: number, runId?: string): UiToolActivity {
	return {
		id: `codex-subagent:${record.id}`, order, runId, tool: 'subagent', title: record.title,
		status: record.state === 'running' || record.state === 'queued' ? 'running' : record.state === 'failed' || record.state === 'rejected' ? 'error' : record.state === 'stopped' || record.state === 'paused' ? 'interrupted' : 'done',
		startedAt: record.startedAt, endedAt: record.endedAt,
		detail: record.finalOutput, detailTruncated: record.truncated,
		subagent: { agent: record.title, runId: record.id, task: record.task, model: record.model, async: true,
			turnCount: record.activity?.turnCount, toolCount: record.activity?.toolCount, currentTool: record.activity?.currentTool },
	};
}

/** Losing a plugin widget is not proof of successful completion. Retain its history without claiming it is live. */
export function retainSubagentFleet(next: UiSubagentFleetSnapshot | null, previous: UiSubagentFleetSnapshot | null): UiSubagentFleetSnapshot | null {
	if (!next && !previous) return null;
	const inactive = (node: UiSubagentFleetNode): UiSubagentFleetNode => ({ ...node,
		state: node.state === 'running' || node.state === 'queued' ? 'paused' : node.state,
		canCancel: false, children: node.children?.map(inactive) });
	const merge = (fresh: UiSubagentFleetNode[], old: UiSubagentFleetNode[]): UiSubagentFleetNode[] => {
		const current = new Map(fresh.map(node => [`${node.kind}:${node.id}`, node]));
		const merged = old.map(node => {
			const key = `${node.kind}:${node.id}`;
			const update = current.get(key);
			if (!update) return inactive(node);
			current.delete(key);
			return { ...update, children: merge(update.children ?? [], node.children ?? []) };
		});
		return [...merged, ...current.values()];
	};
	const merged = merge(next?.runs ?? [], previous?.runs ?? []);
	// Prefer retaining live work when the history budget is reached; keep first-seen order.
	const active = (node: UiSubagentFleetNode): boolean => node.state === 'running' || node.state === 'queued' || Boolean(node.children?.some(active));
	const keep = new Set([...merged.filter(active), ...merged.filter(node => !active(node)).reverse()].slice(0, 64));
	const retained = merged.filter(node => keep.has(node));
	let budget = 512;
	const count = (nodes: UiSubagentFleetNode[]): number => nodes.reduce((sum, node) => sum + 1 + count(node.children ?? []), 0);
	const selected = new Set<UiSubagentFleetNode>();
	// Reserve live nodes and their ancestry across every root before spending space on history.
	const select = (nodes: UiSubagentFleetNode[], depth: number, liveOnly: boolean): void => {
		if (depth > 5) return;
		for (const node of liveOnly ? nodes.filter(active) : [...nodes].reverse()) {
			if (!selected.has(node)) {
				if (budget <= 0) continue;
				selected.add(node);
				budget -= 1;
			}
			select(node.children ?? [], depth + 1, liveOnly);
		}
	};
	select(retained, 0, true);
	select(retained, 0, false);
	const project = (nodes: UiSubagentFleetNode[]): UiSubagentFleetNode[] => nodes.flatMap(node => selected.has(node)
		? [{ ...node, children: node.children ? project(node.children) : undefined }] : []);
	const runs = project(retained);
	const omittedChildren = count(retained) - selected.size;
	return { generatedAt: next?.generatedAt ?? Date.now(), omittedRuns: (next?.omittedRuns ?? previous?.omittedRuns ?? 0) + merged.length - retained.length,
		omittedChildren: (next?.omittedChildren ?? previous?.omittedChildren ?? 0) + omittedChildren, runs };
}
