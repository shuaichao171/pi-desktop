import { restoreSessionTree, type AgentBridge, type UiSessionTreeNode } from '@pidesktop/shared';

export async function readSessionTree(bridge: AgentBridge, { cwd, sessionId, sessionPath }: {
	cwd: string; sessionId: string | null; sessionPath: string | null;
}): Promise<UiSessionTreeNode[]> {
	const scope = sessionId ? { cwd, sessionId, sessionPath } : undefined;
	return bridge.getSessionTreeRows ? restoreSessionTree(await bridge.getSessionTreeRows(scope)) : bridge.getSessionTree();
}

export interface TreeEntry { node: UiSessionTreeNode; depth: number; parentId: string | null; position: number; siblings: number }
export function flattenTree(nodes: UiSessionTreeNode[], expanded?: ReadonlySet<string>, depth = 0, parentId: string | null = null): TreeEntry[] {
	const result: TreeEntry[] = [];
	const pending = [{ nodes, depth, parentId, index: 0 }];
	while (pending.length) {
		const frame = pending[pending.length - 1]!;
		const node = frame.nodes[frame.index++];
		if (!node) { pending.pop(); continue; }
		result.push({ node, depth: frame.depth, parentId: frame.parentId, position: frame.index, siblings: frame.nodes.length });
		if (node.children.length && (!expanded || expanded.has(node.id))) {
			pending.push({ nodes: node.children, depth: frame.depth + 1, parentId: node.id, index: 0 });
		}
	}
	return result;
}
export function currentTreeLeaf(nodes: UiSessionTreeNode[]): UiSessionTreeNode | undefined { return flattenTree(nodes).find(({ node }) => node.active && !node.children.some((child) => child.active))?.node; }
