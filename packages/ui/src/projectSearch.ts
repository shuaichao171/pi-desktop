import type { WorkspaceProjectNickname } from '@pidesktop/shared';
import { sidebarWorkspaceKey } from './sidebarOrganization.ts';
import type { RecentProject } from './recentProjects.ts';

export interface ProjectMatch {
	workspace: string;
	name: string;
}

const normalize = (text: string) => text.toLocaleLowerCase().replace(/\\/g, '/');

/** Search registered roots in memory, retaining the original path for navigation. */
export function searchProjects(
	projects: readonly string[],
	names: Readonly<Record<string, WorkspaceProjectNickname>>,
	recent: readonly RecentProject[],
	query: string,
): ProjectMatch[] {
	const needle = normalize(query.trim());
	const terms = needle.split(/\s+/).filter(Boolean);
	const order = new Map(recent.map(({ workspace }, index) => [sidebarWorkspaceKey(workspace), index]));
	const matches = [];
	for (const workspace of projects) {
		const leaf = workspace.split(/[\\/]/).filter(Boolean).at(-1) || workspace;
		const name = names[workspace]?.nickname || leaf;
		const label = normalize(name), folder = normalize(leaf), path = normalize(workspace);
		if (!terms.every(term => label.includes(term) || path.includes(term))) continue;
		const rank = !needle || [label, folder, path].includes(needle) ? 0
			: label.startsWith(needle) || folder.startsWith(needle) ? 1
			: terms.every(term => label.includes(term) || folder.includes(term)) ? 2 : 3;
		matches.push({ workspace, name, rank, recent: order.get(sidebarWorkspaceKey(workspace)) ?? recent.length });
	}
	return matches.sort((a, b) => a.rank - b.rank || a.recent - b.recent || a.name.localeCompare(b.name));
}
