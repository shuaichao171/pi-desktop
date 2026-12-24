import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UiSessionStats, UiStatsDetails, UiStatsStep, UiStatsTurn } from '@pidesktop/shared';
import { useT } from '../i18n';
import { useChatStore } from '../store';
import { Icon } from './Icons';
import './sessionMetricsDialog.css';

const stepPage = 60;

function useFormats() {
	const { t, locale } = useT();
	const number = (n?: number) => n === undefined ? '—' : n.toLocaleString(locale, { maximumFractionDigits: 1 });
	const time = (n?: number) => n === undefined ? '—' : n < 1000 ? number(Math.round(n)) + ' ms' : number(n / 1000) + ' s';
	const subtotal = (value?: number, partial?: boolean) => partial ? (value ? '≥' + number(value) : '—') : number(value);
	const currency = (cost?: number, partial?: boolean) => !cost ? '—' : (partial ? '≥' : '') + cost.toLocaleString(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
	const tokens = (counts?: UiSessionStats['tokens'], partial?: boolean) => counts ? '↑ ' + subtotal(counts.input + counts.cacheWrite + counts.cacheRead, partial) + '   ↓ ' + subtotal(counts.output, partial) : '—';
	return { t, locale, number, time, currency, tokens, subtotal };
}

function ContextBreakdown({ data }: { data: NonNullable<UiStatsDetails['context']> }) {
	const { t, number } = useFormats();
	const { estimate, usage, compaction } = data;
	const items = [ ['system', estimate.system], ['messages', estimate.messages], ['toolOutput', estimate.tools], ['attachments', estimate.attachments] ] as const;
	const sum = Math.max(1, items.reduce((n, pair) => n + pair[1], 0));
	return <section className="pd-stat-context">
		<h3>{t('metrics.context')}
			{usage && <span>{number(usage.tokens ?? undefined)} / {number(usage.contextWindow)} Token</span>}
		</h3>
		<div className="pd-stat-bar" aria-hidden="true">
			{items.map(([label, count]) => <i key={label} data-group={label} style={{ width: count * 100 / sum + '%' }} />)}
		</div>
		<div className="pd-stat-legend">{items.map(([label, count]) => <span key={label}>
			<i data-group={label} />{t('metrics.' + label)} ≈ {number(count)}
		</span>)}</div>
		<p>{t('metrics.contextNote')}</p>
		{compaction && <p>{t('metrics.compacted', { before: number(compaction.before), after: number(compaction.nextInput) })}</p>}
	</section>;
}

function TraceStep({ step, index }: { step: UiStatsStep; index: number }) {
	const { t, tokens, time, currency } = useFormats();
	return <li className={step.error ? 'is-error' : ''}>
		<span>{index}</span>
		<div>
			<strong>{t('metrics.' + step.kind)}</strong> {step.label} {step.error && t('metrics.failed')}
			{(step.tokens || step.firstTokenMs !== undefined || !!step.cost) && <small>
				{tokens(step.tokens, step.partialTokens)} {step.firstTokenMs !== undefined && ' · ' + t('metrics.ttft') + ' ' + time(step.firstTokenMs)}
				{!!step.cost && ' · ' + currency(step.cost)}
			</small>}
		</div>
		<span>{step.durationMs !== undefined && time(step.durationMs)}</span>
	</li>;
}

function Turn({ turn, expanded, toggle, offset, page }: {
	turn: UiStatsTurn; expanded: boolean; toggle(): void; offset: number; page(value: number): void;
}) {
	const { t, locale, time, currency, tokens, number, subtotal } = useFormats();
	const { run, tokens: counts } = turn;
	const generation = run.generation;
	const input = counts && counts.input + counts.cacheRead + counts.cacheWrite;
	const id = useId();
	const row = (name: string, value: string) => <div><dt>{t(name)}</dt><dd>{value}</dd></div>;
	return <article>
		<button type="button" className="pd-stat-summary" aria-expanded={expanded} aria-controls={expanded ? id : undefined} onClick={toggle}>
			<span>#{turn.ordinal}　{turn.trigger && t('metrics.' + turn.trigger)} <small>{t('metrics.' + run.status)}</small>
				<small>{new Date(run.startedAt).toLocaleString(locale)}</small>
			</span>
			<span>{tokens(counts, turn.partialTokens)}<small>{t('metrics.cache')} {!turn.partialTokens && input && counts ? number(counts.cacheRead / input * 100) + '%' : '—'}</small></span>
			<span>{time(run.finishedAt === null ? undefined : run.finishedAt - run.startedAt)}<small>{currency(turn.cost, turn.partialCost)}</small></span>
			<Icon name={expanded ? 'chevronDown' : 'chevronRight'} width="14" height="14" />
		</button>
		{expanded && <section id={id} className="pd-stat-trace">
			<dl>
				{row('metrics.firstToken', time(generation && generation.firstTokenTotalMs / generation.samples))}
				{row('metrics.decodeTime', time(generation?.decodeMs))}
				{row('metrics.decodeRate', generation ? number(generation.decodedTokens * 1000 / generation.decodeMs) + ' t/s' : '—')}
				{row('metrics.tools', time(turn.toolMs))}
				{row('chat.stats.tokensCacheRead', subtotal(counts?.cacheRead, turn.partialTokens))}
				{row('chat.stats.tokensCacheWrite', subtotal(counts?.cacheWrite, turn.partialTokens))}
			</dl>
			<h3>{t('metrics.trace', { count: turn.stepCount })}</h3>
			<ol>{turn.steps?.map((step, index) => <TraceStep key={index} index={offset + index + 1} step={step} />)}</ol>
			{turn.stepCount > stepPage && <nav>
				<button type="button" disabled={!offset} onClick={() => page(offset - stepPage)}>{t('metrics.prevSteps')}</button>
				<button type="button" disabled={offset + stepPage >= turn.stepCount} onClick={() => page(offset + stepPage)}>{t('metrics.moreSteps')}</button>
			</nav>}
		</section>}
	</article>;
}

type StatsQuery = { history: string[]; trace?: string; stepOffset?: number };

/** A bounded page is fetched on demand. Keep diagnostic data out of background polling. */
export function SessionMetricsDialog({ onClose }: { onClose(): void }) {
	const { t } = useT();
	const bridge = useChatStore(s => s.bridge);
	const sessionId = useChatStore(s => s.sessionId);
	const sessionPath = useChatStore(s => s.sessionPath);
	const [request, setRequest] = useState<StatsQuery>({ history: [] });
	const [page, setPage] = useState<{ details: UiStatsDetails; query: StatsQuery }>();
	// Keep the visible steps and their numbering together while the next
	// page is pending or has failed. Retries start at the last successful page.
	const details = page?.details;
	const selection = page?.query ?? request;
	const history = selection.history;
	const [error, setError] = useState(false);
	const [pending, setPending] = useState(false);
	const dialog = useRef<HTMLDialogElement>(null);
	const viewport = useRef<HTMLDivElement>(null);
	const heading = useId();
	const before = history.at(-1);
	useEffect(() => {
		const node = dialog.current!;
		node.showModal();
		return () => node.close();
	}, []);
	useEffect(() => {
		let active = true;
		if (!bridge || !sessionId) return;
		setPending(true);
		setError(false);
		const { history: requestedHistory, ...trace } = request;
		void bridge.getSessionStats({ sessionId, sessionPath, before: requestedHistory.at(-1), ...trace }).then(stats => {
			if (!active) return;
			const next = stats.details;
			if (!next || stats.sessionId !== sessionId) { setError(true); return; }
			setPage(old => ({ query: request, details: { ...next, context: next.context ?? old?.details.context } }));
		}, () => { if (active) setError(true); }).finally(() => { if (active) setPending(false); });
		return () => { active = false; };
	}, [bridge, sessionId, sessionPath, request]);
	function navigate(next: string[]) {
		setRequest({ history: next });
		viewport.current?.scrollTo(0, 0);
	}
	return createPortal(<dialog className="pd-stats-page" ref={dialog} aria-labelledby={heading}
		onCancel={e => { e.preventDefault(); onClose(); }} onKeyDown={e => e.stopPropagation()}>
		<header>
			<h2 id={heading}>{t('metrics.explore')}</h2>
			<button type="button" autoFocus className="pd-icon-button" aria-label={t('settings.close')} onClick={onClose}><Icon name="close" width="17" height="17" /></button>
		</header>
		<div className="pd-stat-scroll" ref={viewport} aria-busy={pending}>
			{error && <p role="alert">{t('metrics.loadFailed')}</p>}
			{!details && pending && <p role="status">{t('chat.stats.loading')}</p>}
			{details?.context && <ContextBreakdown data={details.context} />}
			{details && <>
				<h3>{t('metrics.scope', { count: details.total })}</h3>
				{details.turns.some(turn => turn.partialTokens || turn.partialCost) && <p>{t('metrics.partialUsage')}</p>}
				{!details.total && <p>{t('metrics.empty')}</p>}
				{details.turns.map(turn => <Turn key={turn.run.id} turn={turn}
					expanded={selection.trace === turn.run.id} offset={selection.stepOffset ?? 0}
					toggle={() => setRequest({ history, trace: selection.trace === turn.run.id ? undefined : turn.run.id })}
					page={stepOffset => setRequest({ history, trace: turn.run.id, stepOffset })} />)}
			</>}
		</div>
		{(before || details?.before) && <nav>
			<button type="button" disabled={!before || pending} onClick={() => navigate(history.slice(0, -1))}>{t('metrics.newer')}</button>
			<button type="button" disabled={!details?.before || pending} onClick={() => navigate([...history, details!.before!])}>{t('metrics.older')}</button>
		</nav>}
	</dialog>, document.body);
}
