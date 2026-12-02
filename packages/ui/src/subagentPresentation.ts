import { isSubagentFleetNodeActive, type UiSubagentFleetNode } from '@pidesktop/shared';

export const SUBAGENT_HISTORY_PAGE_SIZE = 10;

export const isSubagentBatch = (node: UiSubagentFleetNode): boolean => node.kind !== 'host-step' && Boolean(node.children?.some(child => child.kind === 'step'));

/** Count real agents, not workflow dispatch headers or host monitors. */
export function fleetAgents(node: UiSubagentFleetNode): UiSubagentFleetNode[] {
	if (node.kind === 'host-step') return [];
	const children = (node.children ?? []).flatMap(fleetAgents);
	return isSubagentBatch(node) ? children : [node, ...children];
}

/** Keep active work visible; paginate only history without changing tree order. */
export function subagentHistoryPage(runs: UiSubagentFleetNode[], limit: number) {
	const agents = runs.flatMap(fleetAgents);
	const active = agents.filter(isSubagentFleetNodeActive);
	const finished = agents.filter(node => !isSubagentFleetNodeActive(node));
	const shown = finished.slice(0, Math.max(0, limit));
	return { agents, active, finished, visible: new Set([...active, ...shown]), remaining: finished.length - shown.length };
}

export function relativeSubagentTime(timestamp: number | undefined, now: number, locale: string): string {
	if (timestamp === undefined || !Number.isFinite(timestamp) || timestamp < 0 || !Number.isFinite(now)) return '';
	const elapsed = Math.max(0, now - timestamp) / 1000;
	const [amount, unit] = elapsed < 60 ? [0, 'second'] as const
		: elapsed < 3600 ? [Math.floor(elapsed / 60), 'minute'] as const
		: elapsed < 86400 ? [Math.floor(elapsed / 3600), 'hour'] as const
		: elapsed < 30 * 86400 ? [Math.floor(elapsed / 86400), 'day'] as const
		: elapsed < 365 * 86400 ? [Math.floor(elapsed / (30 * 86400)), 'month'] as const
		: [Math.floor(elapsed / (365 * 86400)), 'year'] as const;
	return new Intl.RelativeTimeFormat(locale, { numeric: 'always', style: 'short' }).format(-amount, unit);
}
