import type { UiSubagentFleetNode, UiSubagentFleetSnapshot, UiToolActivity } from '@pidesktop/shared';
import { CodexSubagents, type CodexSubagentHistory, type CodexSubagentRecord } from './acp/codexSubagents.ts';

export const CODEX_SUBAGENT_ENTRY = 'desktop.codex-subagent';

/** Latest bounded record per child, scoped to the selected conversation branch. */
export function readCodexSubagentHistory(entries: readonly { type: string; customType?: string; data?: unknown }[]): CodexSubagentHistory {
	const records = new Map<string, unknown>();
	for (const entry of entries) {
		if (entry.type !== 'custom' || entry.customType !== CODEX_SUBAGENT_ENTRY || !entry.data || typeof entry.data !== 'object') continue;
		const id = (entry.data as { id?: unknown }).id;
		if (typeof id === 'string' && id.length <= 512) records.set(id, entry.data);
	}
	const history = new CodexSubagents();
	history.restore({ version: 1, records: [...records.values()].slice(-64), omittedRecords: Math.max(0, records.size - 64) });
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
