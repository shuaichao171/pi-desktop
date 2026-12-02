import { useEffect, useMemo, useRef, useState } from 'react';
import {
	isSubagentFleetNodeActive,
	subagentFleetHasActive,
	type McpFeaturesBridge,
	type UiMcpSnapshot,
	type UiSubagentFleetNode,
	type WorkspaceGitStatus,
} from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { ExitPresence } from './ExitPresence';
import { HoverTooltip } from './HoverTooltip';
import { Icon } from './Icons';
import { SidebarPopover } from './SidebarPopover';
import { SummaryRepositoryMenu, type SummaryRepositoryAction } from './SummaryRepositoryMenu';
import { BranchChip, type BranchOpenRequest } from './ComposerContextBar';
import { WorkbenchGitFeatures, type WorkbenchGitFeatureOpenRequest } from './WorkbenchGitFeatures';
import { requestOpenSubagentPanel } from './FleetCard';
import './conversationSummary.css';

interface SummarySubagentRow {
	key: string;
	label: string;
	detail: string;
	status: 'running' | 'done' | 'error' | 'warning';
	target?: { rootId: string; nodeId: string };
}

interface SummarySourceRow {
	key: string;
	name: string;
	status: 'connected' | 'connecting' | 'error' | 'disconnected' | 'cli';
	badge: string;
}

function flattenFleetAgents(runs: UiSubagentFleetNode[]): Array<{ rootId: string; node: UiSubagentFleetNode }> {
	const result: Array<{ rootId: string; node: UiSubagentFleetNode }> = [];
	const visit = (node: UiSubagentFleetNode, rootId: string) => {
		if (node.kind === 'host-step') return;
		const isBatch = Boolean(node.children?.some((child) => child.kind === 'step'));
		if (!isBatch) result.push({ rootId, node });
		for (const child of node.children ?? []) visit(child, rootId);
	};
	for (const root of runs) visit(root, root.id);
	return result;
}

function fleetStateTone(state: UiSubagentFleetNode['state']): SummarySubagentRow['status'] {
	if (state === 'running' || state === 'queued') return 'running';
	if (state === 'complete') return 'done';
	if (state === 'failed') return 'error';
	return 'warning';
}

function projectNameFromCwd(cwd: string | null): string {
	if (!cwd) return '';
	return cwd.split(/[\\/]+/).filter(Boolean).at(-1) ?? cwd;
}

/**
 * Codex-inspired conversation summary popover anchored to the top-right of the
 * conversation header: Changes (repo · branch), Subagents drill-down, and MCP
 * Sources with direct links to MCP settings and Plugins.
 */
export function ConversationSummary({
	cwd,
	onOpenChanges,
	onOpenCommit,
	onOpenTerminal,
	onOpenMcpSettings,
	onOpenPlugins,
}: {
	cwd: string | null;
	onOpenChanges?(): void;
	onOpenCommit?(): void;
	onOpenTerminal?(): void;
	onOpenMcpSettings?(): void;
	onOpenPlugins?(): void;
}) {
	const { t } = useT();
	const bridge = useChatStore((s) => s.bridge);
	const subagentFleet = useChatStore((s) => s.subagentFleet);
	const activities = useChatStore((s) => s.activities);
	const fileChanges = useChatStore((s) => s.fileChanges);
	const [open, setOpen] = useState(false);
	const [view, setView] = useState<'root' | 'subagents'>('root');
	const [gitStatus, setGitStatus] = useState<WorkspaceGitStatus | null>(null);
	const [mcpSnapshot, setMcpSnapshot] = useState<UiMcpSnapshot | null>(null);
	const [sourcesLoading, setSourcesLoading] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const [branchRequest, setBranchRequest] = useState<BranchOpenRequest>();
	const [featureRequest, setFeatureRequest] = useState<WorkbenchGitFeatureOpenRequest>();
	const requestId = useRef(0);
	useEffect(() => { setOpen(false); setGitStatus(null); setBranchRequest(undefined); setFeatureRequest(undefined); }, [cwd, bridge]);

	useEffect(() => {
		if (!open) return;
		setView('root');
		let cancelled = false;
		if (cwd && typeof bridge?.getWorkspaceGitStatus === 'function') {
			void bridge.getWorkspaceGitStatus().then(
				(status) => { if (!cancelled) setGitStatus(status); },
				() => { if (!cancelled) setGitStatus(null); },
			);
		} else {
			setGitStatus(null);
		}
		const mcpBridge = bridge as (typeof bridge & Partial<McpFeaturesBridge>) | null;
		if (typeof mcpBridge?.getMcpSnapshot === 'function') {
			setSourcesLoading(true);
			void mcpBridge.getMcpSnapshot().then(
				(snapshot) => { if (!cancelled) setMcpSnapshot(snapshot); },
				() => { if (!cancelled) setMcpSnapshot(null); },
			).finally(() => { if (!cancelled) setSourcesLoading(false); });
		} else {
			setMcpSnapshot(null);
			setSourcesLoading(false);
		}
		return () => { cancelled = true; };
	}, [open, bridge, cwd]);

	const hasLiveFleet = subagentFleetHasActive(subagentFleet);
	const subagentRows = useMemo<SummarySubagentRow[]>(() => {
		const rows: SummarySubagentRow[] = [];
		const seenRunIds = new Set<string>();
		const activityTaskByRun = new Map(
			activities.flatMap((item) => item.subagent?.runId ? [[item.subagent.runId, item.subagent.task] as const] : []),
		);
		if (hasLiveFleet && subagentFleet) {
			for (const { rootId, node } of flattenFleetAgents(subagentFleet.runs)) {
				seenRunIds.add(node.id);
				rows.push({
					key: `fleet:${rootId}:${node.id}`,
					label: node.label,
					detail: activityTaskByRun.get(node.id) ?? node.activity?.currentTool ?? t(`fleet.state.${node.state}`),
					status: fleetStateTone(node.state),
					target: { rootId, nodeId: node.id },
				});
			}
		}
		for (let i = activities.length - 1; i >= 0; i -= 1) {
			const item = activities[i]!;
			if (!item.subagent) continue;
			if (item.subagent.runId && seenRunIds.has(item.subagent.runId)) continue;
			if (item.subagent.runId) seenRunIds.add(item.subagent.runId);
			rows.push({
				key: `activity:${item.id}`,
				label: item.subagent.agent || t('chat.subagent.label'),
				detail: item.subagent.task || item.title,
				status: item.status === 'running' ? 'running' : item.status === 'error' ? 'error' : item.status === 'interrupted' ? 'warning' : 'done',
			});
		}
		return rows;
	}, [activities, hasLiveFleet, subagentFleet, t]);

	const activeSubagents = useMemo(() => {
		if (hasLiveFleet && subagentFleet) {
			return flattenFleetAgents(subagentFleet.runs).filter(({ node }) => isSubagentFleetNodeActive(node)).length;
		}
		return subagentRows.filter((row) => row.status === 'running').length;
	}, [hasLiveFleet, subagentFleet, subagentRows]);

	const sourceRows = useMemo<SummarySourceRow[]>(() => {
		if (!mcpSnapshot) return [];
		const seen = new Set<string>();
		const rows: SummarySourceRow[] = [];
		for (const server of mcpSnapshot.servers) {
			const name = server.name.trim() || server.id;
			seen.add(name.toLowerCase());
			const badge = server.status === 'connected'
				? t('chat.summary.mcpConnected')
				: server.status === 'connecting'
					? t('chat.summary.mcpConnecting')
					: server.status === 'error'
						? t('chat.summary.mcpError')
						: '';
			rows.push({ key: `mcp:${server.scope}:${server.id}`, name, status: server.status, badge });
		}
		for (const cli of mcpSnapshot.cliServers) {
			const name = cli.name.trim();
			if (!name || seen.has(name.toLowerCase())) continue;
			seen.add(name.toLowerCase());
			rows.push({ key: `cli:${cli.scope}:${name}`, name, status: 'cli', badge: t('chat.summary.mcpCli') });
		}
		return rows;
	}, [mcpSnapshot, t]);

	const projectName = projectNameFromCwd(cwd);
	const gitBranch = gitStatus?.isRepository ? (gitStatus.branch || 'HEAD') : null;
	const changeCount = gitStatus?.isRepository ? gitStatus.entries.length : fileChanges.length;
	const visibleSources = sourceRows.slice(0, 5);

	function close() {
		setOpen(false);
	}
	function repositoryAction(action: SummaryRepositoryAction) {
		const anchor = triggerRef.current;
		close();
		if (action === 'commit') onOpenCommit?.();
		if (action === 'changes') onOpenChanges?.();
		if (action === 'terminal') onOpenTerminal?.();
		if (action === 'branch' && anchor) setBranchRequest({ requestId: ++requestId.current, anchor });
		if ((action === 'push' || action === 'worktree') && anchor) setFeatureRequest({ requestId: ++requestId.current, view: action === 'push' ? 'delivery' : 'worktree', anchor });
	}

	return <>
		<HoverTooltip title={t('chat.summary.label')}>
			<button
				ref={triggerRef}
				type="button"
				className={`pd-conversation-action-btn pd-conversation-summary-btn${open ? ' is-active' : ''}${activeSubagents > 0 ? ' has-live-subagents' : ''}`}
				aria-label={t('chat.summary.label')}
				aria-haspopup="dialog"
				aria-expanded={open}
				onClick={() => setOpen((value) => !value)}
			>
				<Icon name="summary" width="16" height="16" />
			</button>
		</HoverTooltip>
		<ExitPresence show={Boolean(open && triggerRef.current)} surface="pd-summary-popover">
			{open && triggerRef.current && (
				<SidebarPopover
					anchor={triggerRef.current}
					align="end"
					dialog
					className="pd-summary-popover"
					label={t('chat.summary.label')}
					onClose={close}
				>
					{view === 'root' ? (
						<div className="pd-summary-sections">
							<section className="pd-summary-section" aria-label={t('chat.summary.changes')}>
								<div className="pd-summary-heading">
									<span>{t('chat.summary.changes')}</span>
									{changeCount > 0 && <span className="pd-summary-badge">{t('chat.summary.changeCount', { count: String(changeCount) })}</span>}
								</div>
								<SummaryRepositoryMenu cwd={cwd} gitStatus={gitStatus}
									label={cwd ? (gitBranch ? `${projectName} · ${gitBranch}` : projectName) : t('chat.summary.noWorkspace')}
									canCommit={Boolean(onOpenCommit)} canOpenChanges={Boolean(onOpenChanges)} canOpenTerminal={Boolean(onOpenTerminal)} onAction={repositoryAction} />
							</section>

							<hr className="pd-summary-divider" />

							<section className="pd-summary-section" aria-label={t('chat.summary.subagents')}>
								<button
									type="button"
									className="pd-summary-row pd-summary-subagents-trigger"
									onClick={() => setView('subagents')}
								>
									<span className="pd-summary-row-label">{t('chat.summary.subagents')}</span>
									{activeSubagents > 0 ? (
										<span className="pd-summary-subagent-pill is-running">
											<i aria-hidden="true" />
											{t('chat.summary.subagentsRunning', { count: String(activeSubagents) })}
										</span>
									) : subagentRows.length > 0 ? (
										<span className="pd-summary-badge">{subagentRows.length}</span>
									) : null}
									<Icon name="chevronRight" className="pd-summary-chevron" width="14" height="14" />
								</button>
							</section>

							<hr className="pd-summary-divider" />

							<section className="pd-summary-section" aria-label={t('chat.summary.sources')}>
								<div className="pd-summary-heading">
									<span>{t('chat.summary.sources')}</span>
									{onOpenMcpSettings && (
										<HoverTooltip title={t('chat.summary.addSource')}>
											<button
												type="button"
												className="pd-summary-icon-btn"
												aria-label={t('chat.summary.addSource')}
												onClick={() => { close(); onOpenMcpSettings(); }}
											>
												<Icon name="plus" width="14" height="14" />
											</button>
										</HoverTooltip>
									)}
								</div>
								{sourcesLoading && visibleSources.length === 0 && (
									<div className="pd-summary-empty">{t('chat.summary.sourcesLoading')}</div>
								)}
								{!sourcesLoading && visibleSources.length === 0 && (
									<div className="pd-summary-empty">{t('chat.summary.sourcesEmpty')}</div>
								)}
								{visibleSources.map((source) => (
									<button
										key={source.key}
										type="button"
										className="pd-summary-row"
										onClick={() => { close(); onOpenMcpSettings?.(); }}
									>
										<span className={`pd-summary-source-dot is-${source.status}`} aria-hidden="true" />
										<span className="pd-summary-row-label">{source.name}</span>
										{source.badge && <small className="pd-summary-row-meta">{source.badge}</small>}
									</button>
								))}
								{(onOpenPlugins || onOpenMcpSettings) && (
									<button
										type="button"
										className="pd-summary-row is-subtle"
										onClick={() => { close(); (onOpenPlugins ?? onOpenMcpSettings)?.(); }}
									>
										<Icon name="plugins" width="15" height="15" />
										<span className="pd-summary-row-label">{t('chat.summary.viewAll')}</span>
									</button>
								)}
							</section>
						</div>
					) : (
						<div className="pd-summary-subview">
							<div className="pd-summary-subhead">
								<button type="button" className="pd-summary-back" onClick={() => setView('root')}>
									<Icon name="chevronLeft" width="14" height="14" />
									<span>{t('chat.summary.subagents')}</span>
								</button>
								{hasLiveFleet && (
									<button
										type="button"
										className="pd-summary-open-panel"
										onClick={() => { close(); requestOpenSubagentPanel(); }}
									>
										{t('chat.summary.openFleetPanel')}
									</button>
								)}
							</div>
							{subagentRows.length === 0 ? (
								<div className="pd-summary-empty">{t('chat.summary.subagentsEmpty')}</div>
							) : (
								<div className="pd-summary-sublist">
									{subagentRows.map((row) => (
										<button
											key={row.key}
											type="button"
											className="pd-summary-subrow"
											disabled={!row.target}
											onClick={() => {
												if (!row.target) return;
												close();
												requestOpenSubagentPanel(row.target);
											}}
										>
											{row.status === 'running'
												? <Icon name="subagents" className="pd-session-spinner is-subagents" width="13" height="13" />
												: <span className={`pd-summary-subdot is-${row.status}`} aria-hidden="true" />}
											<span className="pd-summary-subcopy">
												<strong>{row.label}</strong>
												<small>{row.detail}</small>
											</span>
											{row.target && <Icon name="chevronRight" className="pd-summary-chevron" width="13" height="13" />}
										</button>
									))}
								</div>
							)}
						</div>
					)}
				</SidebarPopover>
			)}
		</ExitPresence>
		{branchRequest && <BranchChip openRequest={branchRequest} hideTrigger onRequestClose={() => setBranchRequest(undefined)} />}
		{featureRequest && <WorkbenchGitFeatures openRequest={featureRequest} hideToolbar onRequestClose={() => setFeatureRequest(undefined)} />}
	</>;
}
