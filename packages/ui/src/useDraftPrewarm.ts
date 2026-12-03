import { useEffect, useRef } from 'react';
import { createDraftPrewarmer } from './draftPrewarm';
import { useChatStore } from './store';

/** New already prepares a runtime. Typing can bring forward its external-agent warmup. */
export function useDraftPrewarm(text: string): void {
	const bridge = useChatStore(s => s.bridge);
	const cwd = useChatStore(s => s.cwd);
	const sessionId = useChatStore(s => s.sessionId);
	const sessionPath = useChatStore(s => s.sessionPath);
	const agentId = useChatStore(s => s.agent?.id);
	const eligible = useChatStore(s => s.status === 'idle' && s.agent?.kind === 'acp'
		&& !s.navigationPending && !s.sessionLoading && !s.sessionPreparation && !s.messages.some(m => m.role === 'user'));
	const scheduler = useRef<ReturnType<typeof createDraftPrewarmer> | null>(null);
	if (!scheduler.current) scheduler.current = createDraftPrewarmer();
	useEffect(() => {
		const pending = scheduler.current!;
		return () => pending.dispose();
	}, [bridge]);
	useEffect(() => {
		const key = eligible && bridge?.prewarmSession && cwd && sessionId ? JSON.stringify([cwd, sessionId, sessionPath, agentId]) : null;
		scheduler.current!.update(key, Boolean(text.trim()), () => {
			const current = useChatStore.getState();
			if (document.visibilityState === 'hidden' || current.bridge !== bridge || current.cwd !== cwd
				|| current.sessionId !== sessionId || current.sessionPath !== sessionPath || current.agent?.id !== agentId
				|| current.navigationPending || current.sessionLoading || current.status !== 'idle') return;
			void bridge?.prewarmSession?.({ cwd, sessionId: sessionId!, sessionPath }).catch(() => {});
		});
	}, [bridge, cwd, sessionId, sessionPath, agentId, eligible, text]);
}
