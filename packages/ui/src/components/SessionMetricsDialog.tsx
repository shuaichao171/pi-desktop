import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { UiAttachment, UiContextEstimate, UiSessionStats, UiStatsDetails, UiStatsStep, UiStatsTurn } from '@pidesktop/shared';
import { useT } from '../i18n';
import { useChatStore, useChatStoreInstance } from '../store';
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

/** Use the owning pane's bridge even when the dialog is rendered into document.body. */
export function CompactContextButton({ onDone }: { onDone(): void }) {
	const { t } = useT();
	const store = useChatStoreInstance();
	const { cwd, sessionId, sessionPath, historyGeneration, bridge } = store.getState();
	const available = useChatStore(s => s.status === 'idle' && !s.navigationPending && !s.sessionLoading
		&& !s.sessionPreparation && s.agent?.kind !== 'acp' && !!s.sessionId && !!s.cwd && !!s.bridge?.executeSlashCommand);
	const [pending, setPending] = useState(false);
	const [failure, setFailure] = useState<string>();
	async function compact() {
		const current = store.getState();
		if (!available || !bridge || !sessionId || pending || current.status !== 'idle' || current.navigationPending
			|| current.bridge !== bridge || current.cwd !== cwd || current.sessionPath !== sessionPath
			|| current.sessionId !== sessionId || current.historyGeneration !== historyGeneration) return;
		setPending(true);
		setFailure(undefined);
		try {
			await bridge.executeSlashCommand({ cwd, sessionId, name: 'compact' });
			onDone();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			setFailure(/compaction cancelled/i.test(message) ? t('composer.compactionTakenOver') : message);
		} finally { setPending(false); }
	}
	return <>
		<button data-picker-option type="button" className="pd-context-compact" disabled={!available || pending} onClick={() => void compact()}>
			{t(pending ? 'composer.contextCompacting' : 'composer.contextCompact')}
		</button>
		{failure && <span className="pd-composer-picker-error" role="alert">{failure}</span>}
	</>;
}

const categories: Record<keyof UiContextEstimate, string> = {
	system: 'metrics.system', definitions: 'metrics.definitions', messages: 'metrics.messages',
	tools: 'metrics.toolOutput', attachments: 'metrics.attachments',
};

export function ContextBreakdown({ data, action }: { data: NonNullable<UiStatsDetails['context']>; action?: ReactNode }) {
	const { t, number } = useFormats();
	const { estimate, usage, compaction, parts, reportedInput } = data;
	const items = (Object.keys(categories) as (keyof UiContextEstimate)[])
		.filter(key => estimate[key] !== undefined)
		.map(key => ({ key, tokens: estimate[key] ?? 0, sources: parts?.[key] }))
		.sort((a, b) => b.tokens - a.tokens);
	const sum = items.reduce((n, item) => n + item.tokens, 0);
	const percentWarning = usage?.percent !== null && usage?.percent !== undefined && usage.percent >= 90;
	return <section className="pd-stat-context">
		<h3>{t('metrics.context')}{action}</h3>
		<div className="pd-stat-window">
			<div className="pd-stat-window-card">
				<span className="pd-stat-window-label">{t('metrics.window')}</span>
				<strong>{usage ? <>{number(usage.tokens ?? undefined)}<span className="pd-stat-window-sep"> / {number(usage.contextWindow)}</span>
					{usage.percent !== null && <span className={`pd-stat-window-pct${percentWarning ? ' is-warning' : ''}`}> · {number(usage.percent)}%</span>}</> : '—'}</strong>
				{usage && usage.percent !== null && <span className={`pd-stat-window-meter${percentWarning ? ' is-warning' : ''}`} aria-hidden="true"><span style={{ width: `${Math.max(0, Math.min(100, usage.percent))}%` }} /></span>}
			</div>
			<div className="pd-stat-window-card">
				<span className="pd-stat-window-label">{t('metrics.reported')}</span>
				<strong data-empty={reportedInput === undefined ? 'true' : undefined}>{number(reportedInput)}</strong>
			</div>
		</div>
		{usage?.tokens === null && <p>{t('composer.contextPending')}</p>}
		<div className="pd-stat-composition"><strong>{t('metrics.composition')}</strong><span>{data.partialDefinitions ? '≥' : '≈'} {number(sum)} Token</span></div>
		<div className="pd-stat-bar" aria-hidden="true">
			{items.filter(item => item.tokens > 0).map(({ key, tokens }) => <i key={key} data-group={key} style={{ flex: tokens }} />)}
		</div>
		<div className="pd-stat-legend">{items.map(({ key, tokens, sources }) => {
			const row = <>
				<i data-group={key} /><span>{t(categories[key])}</span>
				<span>{sum ? number(tokens * 100 / sum) + '%' : '—'}</span>
				<strong>{key === 'definitions' && data.partialDefinitions && '≥'}{number(tokens)}</strong>
			</>;
			return sources?.length ? <details key={key} data-category={key}>
				<summary>{row}<Icon name="chevronRight" width="12" height="12" /></summary>
				<dl>{sources.map(part => <div key={part.kind + ':' + part.name}>
					<dt>{part.name ?? t('metrics.source.' + part.kind)}{part.count > 1 && <span> × {number(part.count)}</span>}</dt>
					<dd>{number(part.tokens)}</dd>
				</div>)}</dl>
			</details> : <div key={key}>{row}</div>;
		})}</div>
		<p>{t('metrics.contextNote')}</p>
		{data.partialDefinitions && <p>{t('metrics.partialDefinitions')}</p>}
		{compaction && <p className="pd-stat-compaction"><Icon name="archive" width="13" height="13" /><span>{t('metrics.compacted', { before: number(compaction.before), after: number(compaction.nextInput) })}</span></p>}
	</section>;
}

type DraftProps = { attachments?: UiAttachment[]; onRemove?(attachment: UiAttachment): void };

/** Estimate only when requested. Pi counts an image as 4,800 characters and estimates four characters per token. */
export function DraftAttachments({ attachments, onRemove }: DraftProps) {
	const { t, number } = useFormats();
	if (!attachments?.length) return null;
	const rows = attachments.map((item, index) => ({
		item, index, tokens: item.kind === 'image' ? 1200 : Math.ceil(item.text.length / 4),
		name: item.name.split(/[\\/]/).at(-1)?.replace(/^[A-Za-z]:/, '') || '#' + (index + 1),
		label: t('metrics.source.' + (item.kind === 'text' ? item.source?.kind ?? 'text' : 'image')),
	}));
	return <section className="pd-stat-draft">
		<h3>{t('metrics.draft')}<span>≈ {number(rows.reduce((n, row) => n + row.tokens, 0))} Token</span></h3>
		{rows.map(({ item, index, tokens, label, name }) => <div key={index}>
			<span className="pd-stat-draft-entry"><span>#{index + 1}　{label}</span><bdi title={name}>{name}</bdi></span>
			<strong>{number(tokens)}</strong>
			<button type="button" disabled={!onRemove} onClick={() => onRemove?.(item)}
				aria-label={t('composer.removeAttachment', { name: '#' + (index + 1) + ' ' + name })}>{t('metrics.remove')}</button>
		</div>)}
		<p>{t('metrics.draftNote')}</p>
	</section>;
}

function TraceStep({ step, index }: { step: UiStatsStep; index: number }) {
	const { t, tokens, time, currency, number } = useFormats();
	return <li className={step.error ? 'is-error' : ''}>
		<span>{index}</span>
		<div>
			<strong>{t('metrics.' + step.kind)}</strong> {step.label} {step.error && t('metrics.failed')}
			{step.savedTokens !== undefined && <small className="pd-stat-saved">{t('metrics.saved', { count: number(step.savedTokens) })}</small>}
			{(step.tokens || step.firstTokenMs !== undefined || !!step.cost) && <small>
				{tokens(step.tokens, step.partialTokens)} {step.firstTokenMs !== undefined && ' · ' + t('metrics.ttft') + ' ' + time(step.firstTokenMs)}
				{!!step.cost && ' · ' + currency(step.cost)}
			</small>}
		</div>
		<span>{step.durationMs !== undefined && time(step.durationMs)}</span>
	</li>;
}

export function Turn({ turn, expanded, toggle, offset, page }: {
	turn: UiStatsTurn; expanded: boolean; toggle(): void; offset: number; page(value: number): void;
}) {
	const { t, locale, time, currency, tokens, number, subtotal } = useFormats();
	const { run, tokens: counts } = turn;
	const generation = run.generation;
	const input = counts && counts.input + counts.cacheRead + counts.cacheWrite;
	const id = useId();
	const row = (name: string, value: string) => <div><dt>{t(name)}</dt><dd data-empty={value === '—' ? 'true' : undefined}>{value}</dd></div>;
	return <article data-expanded={expanded ? 'true' : undefined}>
		<button type="button" className="pd-stat-summary" aria-expanded={expanded} aria-controls={expanded ? id : undefined} onClick={toggle}>
			<span className="pd-stat-turn-main">
				<span className="pd-stat-turn-title"><em className="pd-stat-ordinal">#{turn.ordinal}</em><span>{turn.trigger && t('metrics.' + turn.trigger)}</span><small className="pd-stat-status" data-status={run.status}>{t('metrics.' + run.status)}</small></span>
				<small className="pd-stat-turn-time">{new Date(run.startedAt).toLocaleString(locale)}</small>
			</span>
			<span>{tokens(counts, turn.partialTokens)}<small>{t('metrics.cache')} {!turn.partialTokens && input && counts ? number(counts.cacheRead / input * 100) + '%' : '—'}</small>
				{turn.savedTokens !== undefined && <small className="pd-stat-saved">{t('metrics.saved', { count: number(turn.savedTokens) })}</small>}
			</span>
			<span>{time(run.finishedAt === null ? undefined : run.finishedAt - run.startedAt)}<small>{currency(turn.cost, turn.partialCost)}</small></span>
			<Icon name="chevronRight" className={`pd-stat-chevron${expanded ? ' is-open' : ''}`} width="14" height="14" />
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
export function SessionMetricsDialog({ onClose, attachments, onRemove }: DraftProps & { onClose(): void }) {
	const { t } = useT();
	const bridge = useChatStore(s => s.bridge);
	const sessionId = useChatStore(s => s.sessionId);
	const sessionPath = useChatStore(s => s.sessionPath);
	const external = useChatStore(s => s.agent?.kind === 'acp');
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
			<button type="button" className="pd-icon-button" disabled={pending} aria-label={t('metrics.refresh')} title={t('metrics.refresh')} onClick={() => navigate([])}><Icon name="refresh" width="15" height="15" /></button>
			<button type="button" autoFocus className="pd-icon-button" aria-label={t('metrics.close')} onClick={onClose}><Icon name="close" width="17" height="17" /></button>
		</header>
		<div className="pd-stat-scroll" ref={viewport} aria-busy={pending}>
			{error && <p role="alert">{t('metrics.loadFailed')}</p>}
			{!details && pending && <p role="status">{t('chat.stats.loading')}</p>}
			{details?.context && !external && <ContextBreakdown data={details.context} action={<CompactContextButton onDone={onClose} />} />}
			{!external && <DraftAttachments attachments={attachments} onRemove={onRemove} />}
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
