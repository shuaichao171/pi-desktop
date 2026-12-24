import { useEffect, useRef } from 'react';
import { translate } from './i18n';
import { resumeInterruptedRuns } from './interruptedRunResume';
import { autoResumeEnabled, rememberInterrupted, showRecords } from './recordPanel';
import { operationFeedback } from './operationFeedback';
import { useChatStore } from './store';

/**
 * Main window only: once the startup conversation is ready, continue every conversation
 * the previous app exit interrupted. The main process hands the list out once, so a
 * renderer reload never restarts the same turns twice.
 */
export function useInterruptedRunResume(enabled: boolean): void {
	const started = useRef(false);
	const ready = useChatStore((s) => s.status === 'idle' && Boolean(s.sessionId) && !s.navigationPending && !s.sessionLoading);
	const bridge = useChatStore((s) => s.bridge);
	useEffect(() => {
		if (!enabled || !ready || started.current || !bridge?.takeInterruptedRuns) return;
		started.current = true;
		void (async () => {
			const navigation = useChatStore.getState().navigationRequestId;
			const runs = await bridge.takeInterruptedRuns!().catch(() => []);
			if (!runs.length) return;
			rememberInterrupted(runs);
			const state = useChatStore.getState();
			if (state.bridge !== bridge || state.navigationRequestId !== navigation || state.checkingHostedSelection()) return;
			if (!autoResumeEnabled()) { showRecords({ tab: 'recovery' }); return; }
			operationFeedback.show({ id: 'interrupted-runs', kind: 'pending', title: translate('resume.pending', { count: runs.length }) });
			const result = await resumeInterruptedRuns(runs, {
				current: () => {
					const s = useChatStore.getState();
					return { cwd: s.cwd || null, path: s.sessionPath, switching: s.bridge !== bridge || s.navigationPending || s.sessionLoading || s.checkingHostedSelection() };
				},
				select: (cwd, path) => useChatStore.getState().selectSession(cwd, path),
				send: async (text) => {
					const s = useChatStore.getState();
					if (s.status !== 'idle' || !s.sessionId || s.sessionPreparation) throw new Error(translate('store.sessionBusy'));
					await s.send(text, undefined, undefined, crypto.randomUUID());
				},
			});
			rememberInterrupted([], result.resumed);
			operationFeedback.show(result.failed.length
				? { id: 'interrupted-runs', kind: 'warning', title: translate('resume.partial', { resumed: result.resumed.length, failed: result.failed.length }), detail: result.failed.map(({ error }) => error).join('\n') }
				: { id: 'interrupted-runs', kind: 'success', title: translate('resume.done', { count: result.resumed.length }) });
		})();
	}, [enabled, ready, bridge]);
}
