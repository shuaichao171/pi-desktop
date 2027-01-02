import { useEffect, useMemo, useRef, useState } from 'react';
import type { UiAgentQuota, UiSessionStats, UiUsageQueryResult } from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { useFocusAwarePoll } from '../focusStore';
import { useConversationMetricsPreferences } from '../conversationMetricsPreferences';
import { conversationMetricsAt, formatMetricDuration, formatMetricTokens, generationRate } from '../conversationMetrics';
import { SidebarPopover } from './SidebarPopover';
import { formatUsageBalance, usageBalanceTooltip } from '../usageDisplay';
import { agentQuotaTooltip, mainAgentQuotaWindows } from '../agentQuotaDisplay';
import { AgentQuotaBars } from './AgentQuotaBars';
import { Icon } from './Icons';
import './conversationMetrics.css';

export function ConversationMetrics({ onExplore }: { onExplore(): void }) {
	const { t, locale } = useT();
	const [preferences] = useConversationMetricsPreferences();
	const bridge = useChatStore(s => s.bridge);
	const sessionId = useChatStore(s => s.sessionId);
	const sessionPath = useChatStore(s => s.sessionPath);
	const cwd = useChatStore(s => s.cwd);
	const generation = useChatStore(s => s.historyGeneration);
	const status = useChatStore(s => s.status);
	const navigating = useChatStore(s => s.navigationPending || s.sessionLoading);
	const runs = useChatStore(s => s.runs);
	const messageCount = useChatStore(s => s.messages.length);
	const providerId = useChatStore(s => s.modelProvider);
	const providers = useChatStore(s => s.modelProviders);
	const balanceEnabled = preferences.balance && providers.some((entry) => entry.provider === providerId && entry.usageQuery?.enabled);
	const balancePending = preferences.balance && navigating;
	const agent = useChatStore(s => s.agent);
	const quotaAgentId = preferences.balance && !navigating && agent?.kind === 'acp' && agent.quota && typeof bridge?.readAgentQuota === 'function' ? agent.id : null;
	const balanceVisible = balanceEnabled || balancePending || quotaAgentId !== null;
	const enabled = Object.values(preferences).some(Boolean);
	const scope = JSON.stringify([cwd, sessionPath, sessionId, generation]);
	const [sample, setSample] = useState<{ bridge: typeof bridge; scope: string; stats: UiSessionStats } | null>(null);
	const [now, setNow] = useState(Date.now);
	const trigger = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState(false);
	useEffect(() => { setOpen(false); }, [bridge, scope, navigating, enabled]);
	// Hooks 规则：轮询 hook 必须在组件顶层（effect 内调用会在 React 19.3 抛 Invalid hook call）。
	// 经 ref 间接调用当前 effect 的 refresh，每次 effect 运行刷新闭包。
	const refreshRef = useRef(() => {});
	// 会话统计轮询（非关键）：未聚焦降频 3 倍、持续未聚焦 10 分钟暂停，重新聚焦立即刷新一次。
	useFocusAwarePoll(() => { setNow(Date.now()); void refreshRef.current(); }, enabled && status === 'busy' ? 1_000 : 0);
	useEffect(() => {
		if (!enabled || !sessionId || !bridge?.getSessionStats || navigating || status === 'uninitialized' || status === 'starting') return;
		let active = true, pending = false;
		async function refresh() {
			if (pending) return;
			pending = true;
			try {
				const stats = await bridge!.getSessionStats();
				if (active) {
					setSample(stats.sessionId === sessionId ? { bridge, scope, stats } : null);
					setNow(Date.now());
				}
			} catch { if (active) setSample(null); }
			finally { pending = false; }
		}
		refreshRef.current = refresh;
		void refresh();
		return () => { active = false; refreshRef.current = () => {}; };
	}, [enabled, bridge, scope, sessionId, navigating, status, runs, messageCount]);
	// Nothing has run yet: an all-zero stats line is just noise under a fresh composer.
	// A pending switch transiently clears runs/messages — keep the row mounted
	// (showing em-dashes) so the composer dock never jumps while loading.
	if (!enabled || (!navigating && runs.length === 0 && messageCount === 0 && status !== 'busy' && !balanceVisible)) return null;
	const stats = !navigating && sample?.scope === scope && sample.bridge === bridge ? sample.stats : null;
	const metrics = conversationMetricsAt(stats, now, status === 'busy');
	const latestRun = runs.at(-1);
	const current = latestRun && stats?.timing?.latestRun?.id !== latestRun.id ? null : stats;
	const decoded = generationRate(current);
	const speed = current && (decoded ?? metrics.tokensPerSecond);
	const speedLabel = t(decoded === null ? 'metrics.wholeRate' : 'metrics.decodeRate');
	const exact = (value: number | undefined) => value === undefined || (!value && stats?.partialTokens) ? '—' :
		(stats?.partialTokens ? '≥' : '') + value.toLocaleString(locale);
	const tokens = (value: number | undefined) => stats?.partialTokens ? exact(value) : formatMetricTokens(value, locale);
	// Only measured values earn a slot: placeholder dashes and zero counts read as noise.
	const showSpeed = preferences.speed && speed !== null;
	const showTokens = preferences.tokens && (stats?.tokens.total ?? 0) > 0;
	const showDuration = preferences.duration && (metrics.durationMs ?? 0) > 0;
	const providerBalance = balanceEnabled || balancePending;
	// The agent's plan limits get their own rows of bars under the stats line.
	const quota = quotaAgentId ? <AgentQuotaMetric key={quotaAgentId} agentId={quotaAgentId} /> : null;
	// With nothing measured yet the row stays mounted but blank, so the composer dock never jumps.
	if (!showSpeed && !showTokens && !showDuration && !providerBalance) return quota ?? <div className="pd-conversation-metrics is-empty" aria-hidden="true" />;
	return <>
		<div className="pd-conversation-metrics" role="group" aria-label={t('settings.conversationMetrics')}>
			{(showSpeed || showTokens || showDuration) && <button type="button" className="pd-metrics-trigger" ref={trigger}
				aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(value => !value)}>
			{showSpeed && <span className="pd-metric-group pd-metric-speed" aria-label={`${speedLabel}: ${speed?.toFixed(1)} t/s`}>{decoded === null && t('metrics.wholeShort')}{speed?.toLocaleString(locale, { maximumFractionDigits: 1 })} t/s</span>}
			{showTokens && <span className="pd-metric-group" aria-label={t('metrics.tokensDescription', { input: exact(stats?.tokens.input), output: exact(stats?.tokens.output), total: exact(stats?.tokens.total) })}><span className="pd-metric-input">↑{tokens(stats?.tokens.input)}</span><span className="pd-metric-output">↓{tokens(stats?.tokens.output)}</span><span>Σ {tokens(stats?.tokens.total)}</span></span>}
			{showDuration && <span className="pd-metric-group pd-metric-duration" aria-label={`${t('settings.metrics.duration')}: ${formatMetricDuration(metrics.durationMs)}`}><Icon name="clock" width="12" height="12" />{formatMetricDuration(metrics.durationMs)}</span>}
			<Icon name="chevronUp" className="pd-metrics-chevron" width="12" height="12" />
			</button>}
			{open && trigger.current && stats && <SidebarPopover anchor={trigger.current} dialog placement="top" align="start" className="pd-metrics-panel"
				label={t('metrics.details')} onClose={() => setOpen(false)}>
				<div className="pd-metrics-header">
					<span className="pd-metrics-title">{t('metrics.details')}</span>
					<button type="button" className="pd-metrics-close" aria-label={t('settings.close')} onClick={() => setOpen(false)}><Icon name="close" width="14" height="14" /></button>
				</div>
				<MetricsDetails stats={stats} now={now} running={status === 'busy'} showLatest={!!current} />
				<button className="pd-metrics-explore" type="button" onClick={() => { setOpen(false); onExplore(); }}>
					<span>{t('metrics.explore')}</span><Icon name="chevronRight" width="14" height="14" />
				</button>
			</SidebarPopover>}
			{providerBalance && <ProviderBalance key={providerId} pending={balancePending} />}
		</div>
		{quota}
	</>;
}

function MetricsDetails({ stats, now, running, showLatest }: { stats: UiSessionStats; now: number; running: boolean; showLatest: boolean }) {
	const { t, locale } = useT();
	const timing = stats.timing;
	const run = showLatest && timing ? timing.latestRun : null;
	const generation = run?.generation;
	const extra = timing && running && run?.running ? Math.max(0, now - timing.sampledAt) : 0;
	const ms = (n: number | null | undefined) => n == null ? '—' : n < 1_000 ? `${Math.round(n)} ms` : `${(n / 1_000).toLocaleString(locale, { maximumFractionDigits: 2 })} s`;
	const speed = (n: number | null) => n === null ? '—' : `${n.toLocaleString(locale, { maximumFractionDigits: 1 })} t/s`;
	const complete = run?.usageComplete ?? !(stats.partialTokens || stats.partialCost);
	const runUsage = complete ? run?.usage : undefined;
	const partialTokens = !runUsage && stats.partialTokens;
	const partialCost = !runUsage && stats.partialCost;
	const tokens = (n: number) => partialTokens && !n ? '—' : (partialTokens ? '≥' : '') + n.toLocaleString(locale);
	const row = (label: string, text: string, tone?: string) => (
		<div><dt>{t(label)}</dt><dd className={tone && text !== '—' ? tone : undefined} data-empty={text === '—' ? 'true' : undefined}>{text}</dd></div>
	);
	const usage = runUsage ?? stats.tokens;
	const cost = runUsage?.cost ?? stats.cost;
	return <>
		{run && <section className="pd-metrics-section">
			<h3>{t('metrics.latest')}</h3>
			<dl>
				{row('metrics.decodeRate', speed(generationRate(stats)), 'is-speed')}
				{row('metrics.firstToken', ms(generation && generation.firstTokenTotalMs / generation.samples))}
				{row('metrics.decodeTime', ms(generation?.decodeMs))}
				{row('metrics.tools', ms(run.toolMs))}
				{row('metrics.wholeRate', speed(conversationMetricsAt(stats, now, running).tokensPerSecond))}
				{row('metrics.wallTime', ms(run.durationMs === null ? null : run.durationMs + extra), 'is-duration')}
			</dl>
			{generation && <p className="pd-metrics-note">{t('metrics.samples', { count: generation.samples })}</p>}
		</section>}
		<section className="pd-metrics-section">
			<h3>{t(runUsage ? 'metrics.runTokens' : 'metrics.sessionTokens')}</h3>
			<dl>
				{row('chat.stats.tokensInput', tokens(usage.input), 'is-input')}
				{row('chat.stats.tokensOutput', tokens(runUsage && run ? run.outputTokens : stats.tokens.output), 'is-output')}
				{row('chat.stats.tokensCacheRead', tokens(usage.cacheRead))}
				{row('chat.stats.tokensCacheWrite', tokens(usage.cacheWrite))}
				{cost > 0 && row('metrics.estimatedCost', (partialCost ? '≥' : '') + cost.toLocaleString(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 }), 'is-cost')}
			</dl>
			{(partialTokens || partialCost) && <p className="pd-metrics-note">{t('metrics.partialUsage')}</p>}
		</section>
	</>;
}

/** Balance segment for the current model's provider; auto refreshes only while that provider is in use. */
function ProviderBalance({ pending: switching = false }: { pending?: boolean }) {
	const { t } = useT();
	const bridge = useChatStore(s => s.bridge);
	const providerId = useChatStore(s => s.modelProvider);
	const providers = useChatStore(s => s.modelProviders);
	const status = useChatStore(s => s.status);
	const provider = providers.find((entry) => entry.provider === providerId);
	const usageQuery = provider?.usageQuery;
	const intervalMinutes = usageQuery?.enabled ? usageQuery.intervalMinutes ?? 10 : 0;
	// A provider ID can survive a change of endpoint, account or query template.
	// Identical catalog refreshes must not issue another request.
	const source = useMemo(() => JSON.stringify([providerId, provider?.baseUrl, usageQuery]), [providerId, provider?.baseUrl, usageQuery]);
	const [reading, setReading] = useState<{ bridge: typeof bridge; source: string; value: UiUsageQueryResult } | null>(null);
	const result = reading?.source === source && reading.bridge === bridge ? reading.value : null;
	const [busy, setBusy] = useState(false);
	const [tick, setTick] = useState(0);
	const wasBusy = useRef(false);
	// Hooks 规则：轮询 hook 在组件顶层，经 ref 间接调用当前 effect 的 query（同上）。
	const queryRef = useRef(() => {});
	// 用量查询轮询（非关键）：未聚焦降频 3 倍、持续未聚焦 10 分钟暂停，重新聚焦立即刷新一次。
	useFocusAwarePoll(() => { void queryRef.current(); }, intervalMinutes > 0 ? intervalMinutes * 60_000 : 0);
	// A finished generation is when the balance actually moved; refresh then.
	useEffect(() => {
		if (wasBusy.current && status !== 'busy') setTick((current) => current + 1);
		wasBusy.current = status === 'busy';
	}, [status]);
	useEffect(() => {
		if (switching || !usageQuery?.enabled || !bridge?.queryProviderUsage) return;
		let active = true, pending = false;
		const query = async () => {
			if (pending) return;
			pending = true; setBusy(true);
			try {
				const next = await bridge!.queryProviderUsage(providerId);
				if (active) setReading({ bridge, source, value: next });
			} catch { if (active) setReading(null); }
			finally { pending = false; if (active) setBusy(false); }
		};
		queryRef.current = query;
		void query();
		return () => { active = false; queryRef.current = () => {}; };
	}, [bridge, providerId, usageQuery?.enabled, source, tick, switching]);
	if (switching) return <button type="button" className="pd-metric-group pd-metric-balance" data-action="refresh-balance" title={t('usage.refreshing')} aria-label={t('usage.refreshing')} disabled>—</button>;
	if (!usageQuery?.enabled) return null;
	const refresh = () => setTick((current) => current + 1);
	const first = result?.data?.find((entry) => entry.remaining !== undefined) ?? result?.data?.[0];
	const tooltip = usageBalanceTooltip(result, t);
	const className = `pd-metric-group pd-metric-balance${result && !result.ok ? ' is-error' : ''}${first?.isValid === false ? ' is-invalid' : ''}`;
	if (!result) return <button type="button" className={className} data-action="refresh-balance" title={tooltip} aria-label={tooltip} onClick={refresh}>{busy ? t('usage.refreshing') : '—'}</button>;
	if (!result.ok && !result.data?.length) return <button type="button" className={className} data-action="refresh-balance" title={tooltip} aria-label={tooltip} onClick={refresh}>{busy ? t('usage.refreshing') : t('usage.queryFailedShort')}</button>;
	if (!first) return <button type="button" className={className} data-action="refresh-balance" title={tooltip} aria-label={tooltip} onClick={refresh}>{t('usage.queryFailedShort')}</button>;
	return <button type="button" className={className} data-action="refresh-balance" title={tooltip} aria-label={tooltip} onClick={refresh}>{formatUsageBalance(first)}</button>;
}

/** Background poll interval for external CLI plan limits (spawns a short-lived CLI process). */
const AGENT_QUOTA_POLL_MS = 30 * 60_000;

/** 5-hour and weekly plan limits of the conversation's external agent; click to re-read. */
function AgentQuotaMetric({ agentId }: { agentId: string }) {
	const { t, locale } = useT();
	const bridge = useChatStore(s => s.bridge);
	const status = useChatStore(s => s.status);
	const [reading, setReading] = useState<{ bridge: typeof bridge; agentId: string; value: UiAgentQuota } | null>(null);
	const quota = reading?.agentId === agentId && reading.bridge === bridge ? reading.value : null;
	const [busy, setBusy] = useState(false);
	// `refresh` bypasses the host cache (a click); turn ends and polls reuse a recent read.
	const [request, setRequest] = useState({ tick: 0, refresh: false });
	const wasBusy = useRef(false);
	const pollRef = useRef(() => {});
	// 额度轮询（非关键）：对话运行中暂停（回合结束会自动刷新），空闲时降频至 30 分钟并遵循未聚焦降频/暂停。
	useFocusAwarePoll(() => { pollRef.current(); }, status === 'busy' ? 0 : AGENT_QUOTA_POLL_MS);
	useEffect(() => {
		if (wasBusy.current && status !== 'busy') setRequest((current) => ({ tick: current.tick + 1, refresh: false }));
		wasBusy.current = status === 'busy';
	}, [status]);
	useEffect(() => {
		if (!bridge?.readAgentQuota) return;
		let active = true;
		pollRef.current = () => setRequest((current) => ({ tick: current.tick + 1, refresh: false }));
		setBusy(true);
		bridge.readAgentQuota(agentId, request.refresh)
			.then((next) => { if (active) setReading({ bridge, agentId, value: next }); })
			.catch(() => { /* keep the last reading */ })
			.finally(() => { if (active) setBusy(false); });
		return () => { active = false; pollRef.current = () => {}; };
	}, [bridge, agentId, request]);
	const refresh = () => setRequest((current) => ({ tick: current.tick + 1, refresh: true }));
	const windows = mainAgentQuotaWindows(quota);
	const tooltip = agentQuotaTooltip(quota, t, locale);
	const className = `pd-composer-quota${quota && !quota.ok ? ' is-error' : ''}`;
	if (!quota) return <button type="button" className={`${className} is-pending`} data-action="refresh-agent-quota" title={tooltip} aria-label={tooltip} onClick={refresh}>{busy ? t('agentQuota.loading') : '—'}</button>;
	// The account has no plan limits (an API key): nothing to show.
	if (quota.ok && !windows.length) return null;
	if (!windows.length) return <button type="button" className={`${className} is-pending`} data-action="refresh-agent-quota" title={tooltip} aria-label={tooltip} onClick={refresh}>{busy ? t('usage.refreshing') : t('agentQuota.failedShort')}</button>;
	return <button type="button" className={className} data-action="refresh-agent-quota" title={tooltip} aria-label={tooltip} onClick={refresh} aria-busy={busy || undefined}>
		<AgentQuotaBars windows={windows} />
	</button>;
}
