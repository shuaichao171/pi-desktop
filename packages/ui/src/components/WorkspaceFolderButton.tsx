import { useLayoutEffect, useRef, useState } from 'react';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { isConversationWorkspace } from '../sidebarOrganization';
import { HoverTooltip } from './HoverTooltip';
import { Icon } from './Icons';

export function WorkspaceFolderButton({ cwd }: { cwd: string }) {
	const { t } = useT();
	const bridge = useChatStore((state) => state.bridge);
	const navigationPending = useChatStore((state) => state.navigationPending);
	const workspaces = useChatStore((state) => state.workspaces);
	const conversationWorkspaces = useChatStore((state) => state.conversationWorkspaces);
	const effectiveCwd = useChatStore((state) => {
		if (cwd !== state.cwd) return cwd;
		return state.pendingSessionMoves?.find((move) => (state.sessionPath ? move.sourcePath === state.sessionPath : Boolean(state.sessionId) && move.sessionId === state.sessionId))?.targetCwd ?? cwd;
	});
	const [opening, setOpening] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const request = useRef(0);
	const openingRef = useRef(false);
	useLayoutEffect(() => {
		request.current += 1;
		openingRef.current = false;
		setOpening(false);
		setError(null);
		return () => { request.current += 1; };
	}, [bridge, effectiveCwd]);

	async function openFolder() {
		if (!bridge || !effectiveCwd || navigationPending || openingRef.current) return;
		const id = ++request.current;
		openingRef.current = true;
		setOpening(true);
		setError(null);
		try {
			await bridge.openWorkspaceFolder(effectiveCwd);
		} catch (reason) {
			if (request.current === id) setError(reason instanceof Error ? reason.message : String(reason));
		} finally {
			if (request.current === id) { openingRef.current = false; setOpening(false); }
		}
	}

	const isProject = workspaces.includes(effectiveCwd) && !isConversationWorkspace(effectiveCwd, conversationWorkspaces);
	const projectName = isProject ? effectiveCwd.split(/[\\/]/).filter(Boolean).pop() || effectiveCwd : '';
	const label = t(opening ? 'chat.openingWorkspaceFolder' : isProject ? 'chat.openWorkspaceFolder' : 'chat.openConversationFolder');
	return <div className="pd-chat-workspace" onKeyDown={(event) => { if (event.key === 'Escape' && error) { event.stopPropagation(); setError(null); } }}>
		<HoverTooltip title={projectName || label} align="start" disabled={Boolean(error)}>
			<button type="button" className="pd-icon-button pd-chat-workspace-button" aria-label={projectName ? `${label}: ${projectName}` : label} aria-busy={opening} disabled={!bridge || !effectiveCwd || navigationPending || opening} onClick={() => void openFolder()}><Icon name="folder" width="16" height="16" /></button>
		</HoverTooltip>
		{error && <div className="pd-chat-title-error pd-chat-workspace-error" role="alert">{t('chat.openWorkspaceFolderError', { message: error })}</div>}
	</div>;
}
