import { useEffect, useMemo, useRef, useState } from 'react';
import type { UiSideChat } from '@pidesktop/shared';
import { useT } from '../i18n';
import { operationFeedback, runWithFeedback } from '../operationFeedback';
import { useChatStore } from '../store';
import type { WorkbenchSideChatRequest } from './WorkbenchSidePane';

export function useSideChats(enabled: boolean, showTabs: () => void) {
	const { t } = useT();
	const title = t('workbenchTabs.sideChat');
	const bridge = useChatStore(s => s.bridge);
	const cwd = useChatStore(s => s.cwd);
	const sessionId = useChatStore(s => s.sessionId);
	// Optimistic navigation can pair the destination cwd with the previous session id.
	const loading = useChatStore(s => s.navigationPending || s.sessionLoading);
	const parent = useMemo(() => enabled && !loading && cwd && sessionId ? { cwd, sessionId } : null, [enabled, loading, cwd, sessionId]);
	const [list, setList] = useState<{ parent: typeof parent; chats: UiSideChat[] }>();
	const [request, setRequest] = useState<WorkbenchSideChatRequest | null>(null);
	const sequence = useRef(0);
	const revision = useRef(0);

	function current() {
		const state = useChatStore.getState();
		return state.cwd === cwd && state.sessionId === sessionId && !state.navigationPending && !state.sessionLoading;
	}

	useEffect(() => {
		if (!parent || !bridge?.listSideChats) return;
		const refresh = () => {
			if (!current()) return;
			const version = ++revision.current;
			void bridge.listSideChats!(parent).then(chats => {
				if (version === revision.current && current()) setList({ parent, chats });
			}).catch(error => {
				if (version === revision.current && current()) {
					operationFeedback.show({ id: 'side-chat:list', kind: 'error', title, detail: String(error) });
				}
			});
		};
		const unsubscribe = bridge.onSideChatChanged?.(owner => {
			if (owner.cwd === parent.cwd && owner.sessionId === parent.sessionId) refresh();
		});
		refresh();
		return () => { ++revision.current; unsubscribe?.(); };
	}, [parent, bridge, title]);

	function openSideChat(id?: string) {
		if (!current()) return;
		if (!parent || !bridge?.openSideChat) {
			operationFeedback.show({ id: 'side-chat:unsupported', kind: 'warning', title, detail: t('workbenchTabs.sideChatUnsupported') });
			return;
		}
		void runWithFeedback({
			id: `side-chat:open:${sessionId}`,
			title,
			canRetry: current,
			run: async () => {
				const { chat, paneId } = await bridge.openSideChat!(parent, id);
				if (!current()) {
					void bridge.releaseSideChat?.(paneId).catch(() => {});
					return;
				}
				setList(previous => {
					const chats = previous?.parent === parent ? previous.chats : [];
					return chats.some(item => item.id === chat.id) ? previous : { parent, chats: [...chats, chat] };
				});
				setRequest({ parent, chat, paneId, requestId: ++sequence.current });
				showTabs();
			},
		});
	}

	// An unconfirmed list must not be mistaken for a parent with no children.
	return { sideChats: list?.parent === parent ? list.chats : undefined, sideChatRequest: request?.parent === parent ? request : null, openSideChat };
}
