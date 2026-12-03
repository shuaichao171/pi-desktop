import { useEffect, useState } from 'react';
import type { UiFileDiff, UiFileDiffScope } from '@pidesktop/shared';
import { useChatStore } from './store';

export type FileDiffMap = Map<string, UiFileDiff>;

/**
 * Lazily loads one scope's diffs from the agent (turn or whole conversation).
 * Diffs are computed on demand and never travel with change events; the
 * fileChanges array identity changes on every update, which invalidates the
 * cache and refetches while the scope stays open (live edits stay fresh).
 */
export function useFileChangeDiffs(scope: UiFileDiffScope | null): FileDiffMap | null {
	const bridge = useChatStore((s) => s.bridge);
	const changes = useChatStore((s) => s.fileChanges);
	const cwd = useChatStore((s) => s.cwd);
	const sessionPath = useChatStore((s) => s.sessionPath);
	const sessionId = useChatStore((s) => s.sessionId);
	const kind = scope?.kind;
	const runId = scope?.kind === 'turn' ? scope.runId : undefined;
	const key = JSON.stringify([cwd, sessionPath, sessionId, kind, runId]);
	const [result, setResult] = useState<{ key: string; bridge: typeof bridge; changes: typeof changes; diffs: FileDiffMap } | null>(null);
	useEffect(() => {
		if (!scope || !bridge) return;
		let cancelled = false;
		const complete = (diffs: FileDiffMap) => { if (!cancelled) setResult({ key, bridge, changes, diffs }); };
		bridge.getFileChangeDiffs(scope)
			.then((list) => complete(new Map(list.map((item) => [item.path, item]))))
			.catch(() => complete(new Map()));
		return () => { cancelled = true; };
		// Identity fields avoid refetching for rebuilt scope objects. Reject old
		// scopes synchronously so a same-path selection never flashes another turn.
	}, [key, bridge, changes]);
	return scope && result?.key === key && result.bridge === bridge && result.changes === changes ? result.diffs : null;
}
