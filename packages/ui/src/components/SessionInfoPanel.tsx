import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UiSessionStats } from '@pidesktop/shared';
import { useT } from '../i18n';
import { useChatStore } from '../store';
import { Icon } from './Icons';
import { SessionMetricsDialog } from './SessionMetricsDialog';

function formatTokens(value: number, locale: string): string {
	if (value >= 1_000_000) return `${(value / 1_000_000).toLocaleString(locale, { maximumFractionDigits: 2 })}M`;
	if (value >= 1_000) return `${(value / 1_000).toLocaleString(locale, { maximumFractionDigits: 1 })}K`;
	return value.toLocaleString(locale);
}

/** Aggregate session usage (Pi /session parity) behind the chat title menu. */
export function SessionInfoPanel({ returnFocus, onClose }: { returnFocus: HTMLElement | null; onClose(): void }) {
	const { t, locale } = useT();
	const bridge = useChatStore((s) => s.bridge);
	const sessionId = useChatStore((s) => s.sessionId);
	const navigating = useChatStore((s) => s.navigationPending || s.sessionLoading);
	const failedToStart = useChatStore((s) => !s.sessionId && s.status === 'error');
	// A project move can preserve the ID, and a branch switch preserves
	// the path too. Drop the nested trace before it can reuse the old cursor.
	const scope = useChatStore((s) => JSON.stringify([s.cwd, s.sessionPath, s.sessionId, s.historyGeneration]));
	const [sample, setSample] = useState<{ scope: string; value: UiSessionStats } | { scope: string; error: string } | null>(null);
	const current = !navigating && sample?.scope === scope ? sample : null;
	const stats = current && 'value' in current ? current.value : null;
	const error = !navigating && (!bridge?.getSessionStats || failedToStart) ? t('store.agentNotReady')
		: current && 'error' in current ? current.error || t('metrics.loadFailed') : null;
	const [explore, setExplore] = useState(false);
	const ref = useRef<HTMLDialogElement>(null);
	const titleId = useId();
	useEffect(() => {
		const dialog = ref.current;
		dialog?.showModal();
		return () => {
			dialog?.close();
			const anotherDialog = Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).some((element) => element !== dialog);
			if (!anotherDialog && returnFocus?.isConnected && returnFocus.getClientRects().length > 0 && !returnFocus.closest('[inert]')) returnFocus.focus({ preventScroll: true });
		};
	}, [returnFocus]);
	useEffect(() => {
		setExplore(false);
		setSample(null);
		if (!bridge?.getSessionStats || navigating || !sessionId) return;
		let active = true;
		void bridge.getSessionStats()
			.then((value) => {
				if (!active) return;
				setSample(value.sessionId === sessionId ? { scope, value } : { scope, error: '' });
			})
			.catch((cause: unknown) => { if (active) setSample({ scope, error: cause instanceof Error ? cause.message : String(cause) }); });
		return () => { active = false; };
	}, [bridge, sessionId, scope, navigating]);
	const row = (label: string, value: string) => <div className="pd-session-info-row"><span>{label}</span><strong>{value}</strong></div>;
	const tokens = (n: number) => stats?.partialTokens ? (n ? '≥' + n.toLocaleString(locale) : '—') : formatTokens(n, locale);
	return createPortal(<dialog ref={ref} className="pd-session-info" role="dialog" aria-modal="true" aria-labelledby={titleId} onCancel={(event) => { event.preventDefault(); onClose(); }} onKeyDown={(event) => event.stopPropagation()}>
		<header className="pd-session-info-header">
			<h2 id={titleId}>{t('chat.stats.title')}</h2>
			<button type="button" className="pd-icon-button" aria-label={t('settings.close')} onClick={onClose} autoFocus><Icon name="close" width="18" height="18" /></button>
		</header>
		{error && <p className="pd-session-info-error" role="alert">{t('chat.stats.failed', { message: error })}</p>}
		{stats ? <div className="pd-session-info-body">
			<section aria-label={t('chat.stats.messages')}>
				<h3>{t('chat.stats.messages')}</h3>
				{row(t('chat.stats.userMessages'), stats.userMessages.toLocaleString(locale))}
				{row(t('chat.stats.assistantMessages'), stats.assistantMessages.toLocaleString(locale))}
				{row(t('chat.stats.toolCalls'), stats.toolCalls.toLocaleString(locale))}
				{row(t('chat.stats.toolResults'), stats.toolResults.toLocaleString(locale))}
				{row(t('chat.stats.totalMessages'), stats.totalMessages.toLocaleString(locale))}
			</section>
			<section aria-label={t('chat.stats.tokens')}>
				<h3>{t('chat.stats.tokens')}</h3>
				{row(t('chat.stats.tokensInput'), tokens(stats.tokens.input))}
				{row(t('chat.stats.tokensOutput'), tokens(stats.tokens.output))}
				{row(t('chat.stats.tokensCacheRead'), tokens(stats.tokens.cacheRead))}
				{row(t('chat.stats.tokensCacheWrite'), tokens(stats.tokens.cacheWrite))}
				{row(t('chat.stats.tokensTotal'), tokens(stats.tokens.total))}
			</section>
			<section aria-label={t('chat.stats.cost')}>
				<h3>{t('chat.stats.cost')}</h3>
				{row(t('chat.stats.cost'), stats.partialCost && !stats.cost ? '—' : (stats.partialCost ? '≥' : '') + stats.cost.toLocaleString(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 }))}
			</section>
			{(stats.partialTokens || stats.partialCost) && <p className="pd-session-info-note">{t('metrics.partialUsage')}</p>}
			<button type="button" className="pd-metrics-explore" onClick={() => setExplore(true)}><span>{t('metrics.explore')}</span><Icon name="chevronRight" width="14" height="14" /></button>
			{explore && <SessionMetricsDialog onClose={() => setExplore(false)} />}
		</div> : !error && <p className="pd-session-info-error" role="status">{t('chat.stats.loading')}</p>}
	</dialog>, document.body);
}
