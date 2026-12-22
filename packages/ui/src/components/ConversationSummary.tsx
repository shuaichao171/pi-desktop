import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSummaryLayout } from './ConversationSummaryLayout';
import { SubagentAvatar } from './SubagentAvatar';
import {
	isSubagentFleetNodeActive,
	type McpFeaturesBridge,
	type UiMcpSnapshot,
	type UiSideChat,
	type UiSubagentFleetNode,
	type WorkspaceGitStatus,
} from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { ExitPresence } from './ExitPresence';
import { HoverTooltip } from './HoverTooltip';
import { Icon, type IconName } from './Icons';
import { SidebarPopover } from './SidebarPopover';
import { SummaryBackgroundTasks } from './SummaryBackgroundTasks';
import { SummaryRepositoryMenu, type SummaryRepositoryAction } from './SummaryRepositoryMenu';
import { BranchChip, type BranchOpenRequest } from './ComposerContextBar';
import { WorkbenchGitFeatures, type WorkbenchGitFeatureOpenRequest } from './WorkbenchGitFeatures';
import { requestOpenSubagentPanel } from './FleetCard';
import './conversationSummary.css';

interface SummarySubagentRow {
	key: string;
	/** Stable seed for the agent's avatar. */
	avatarId: string;
	status: 'running' | 'done' | 'error' | 'warning';
}

interface SummarySourceRow {
	key: string;
	name: string;
	icon: IconName;
	status: 'connected' | 'connecting' | 'error' | 'disconnected' | 'cli';
	badge: string;
}

const MAX_VISIBLE_SOURCES = 5;
/** Connections have no change event, so a pending one is read again until it settles. */
const CONNECTING_REFRESH_MS = 2000;

function sourceIcon(name: string, remote: boolean): IconName {
	if (/\bgithub\b/i.test(name)) return 'github';
	if (remote || /web[-_ ]?search|网页搜索/i.test(name)) return 'globe';
	return 'plugins';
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
 * Responsive conversation summary: an embedded rail on wide panes and an
 * anchored popover on narrow panes. Both share repository and side chat
 * actions, subagents, background tasks and MCP sources.
 */
export function ConversationSummary({
	cwd,
	sideChats = [],
	onOpenSideChat,
	onOpenChanges,
	onOpenCommit,
	onOpenTerminal,
	onOpenMcpSettings,
	onOpenPlugins,
}: {
	cwd: string | null;
	sideChats?: readonly UiSideChat[];
	onOpenSideChat?(id?: string): void;
	onOpenChanges?(): void;
	onOpenCommit?(): void;
	onOpenTerminal?(): void;
	onOpenMcpSettings?(): void;
	onOpenPlugins?(): void;
}) {
	const { t } = useT();
	const bridge = useChatStore((s) => s.bridge);
	const runtimeCwd = useChatStore((s) => s.cwd);
	const subagentFleet = useChatStore((s) => s.subagentFleet);
	const activities = useChatStore((s) => s.activities);
	const fileChanges = useChatStore((s) => s.fileChanges);
	const backgroundTasks = useChatStore((s) => s.backgroundTasks);
	const agentIdle = useChatStore((s) => s.status === 'idle');
	const [popover, setPopover] = useState<{ scope: string; automatic: boolean } | null>(null);
	const [subagentsExpanded, setSubagentsExpanded] = useState(true);
	const layout = useSummaryLayout();
	const sessionId = useChatStore((s) => s.sessionId);
	const scope = JSON.stringify([cwd, sessionId]);
	const tabsScope = JSON.stringify([scope, 'tabs']);
	const popoverScope = layout?.workbenchOpen ? tabsScope : scope;
	// A previous conversation's open popover must not acknowledge this one's work.
	const open = !layout?.wide && !layout?.workbenchOverlay && popover?.scope === popoverScope;
	const docked = Boolean(layout?.docked && layout.dock);
	const visible = docked || open;
	// Running background tasks are only listed inside the summary, so the trigger
	// keeps a dot while the summary is closed (narrow popover or dismissed rail).
	const runningBackgroundTasks = backgroundTasks.reduce((count, task) => task.status === 'running' ? count + 1 : count, 0);
	const [seenSubagents, setSeenSubagents] = useState(() => new Map<string, Set<string>>());
	const [gitStatus, setGitStatus] = useState<WorkspaceGitStatus | null>(null);
	const [mcpSnapshot, setMcpSnapshot] = useState<UiMcpSnapshot | null>(null);
	const [sourcesLoading, setSourcesLoading] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const [branchRequest, setBranchRequest] = useState<BranchOpenRequest>();
	const [featureRequest, setFeatureRequest] = useState<WorkbenchGitFeatureOpenRequest>();
	const requestId = useRef(0);
	useEffect(() => { setPopover(null); setGitStatus(null); setMcpSnapshot(null); setBranchRequest(undefined); setFeatureRequest(undefined); }, [cwd, bridge]);

	// While docked, prepare a card only for this conversation's adjacent tabs.
	// That keeps visible=true across the handoff, without resetting Git/MCP.
	// Any other disappearance (dismissal, narrowing, overlay) cancels it.
	useLayoutEffect(() => {
		if (docked && (!popover?.automatic || popover.scope !== tabsScope)) setPopover({ scope: tabsScope, automatic: true });
		else if (!visible && popover) setPopover(null);
	}, [docked, visible, popover, tabsScope]);

	// Closing tabs can require a second layout pass to measure the restored
	// chat width. Keep the current subscription until that pass settles.
	const keepSnapshot = visible || (!layout?.workbenchOpen && popover?.scope === tabsScope);
	// Re-reads keep the previous values on screen: an agent editing files reports
	// changes continuously, and clearing here would collapse the summary each time.
	useEffect(() => {
		if (!keepSnapshot) return;
		let cancelled = false;
		let gitRequest = 0;
		const refreshGit = () => {
			if (!cwd || typeof bridge?.getWorkspaceGitStatus !== 'function') return;
			const request = ++gitRequest;
			void bridge.getWorkspaceGitStatus().then(
				(status) => { if (!cancelled && request === gitRequest) setGitStatus(status); },
				() => { if (!cancelled && request === gitRequest) setGitStatus(null); },
			);
		};
		refreshGit();
		// The dock can stay open across checkouts, commits and external file edits.
		const unsubscribe = bridge?.onWorkspaceChanged?.((event) => {
			if ((event.cwd === cwd || event.cwd === runtimeCwd) && event.git) refreshGit();
		});
		return () => { cancelled = true; unsubscribe?.(); };
	}, [keepSnapshot, bridge, cwd, runtimeCwd, sessionId, fileChanges]);

	// Servers connect on demand while the agent works, so a finished turn is worth another look.
	useEffect(() => {
		const mcpBridge = bridge as (typeof bridge & Partial<McpFeaturesBridge>) | null;
		if (!keepSnapshot || typeof mcpBridge?.getMcpSnapshot !== 'function') { setSourcesLoading(false); return; }
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const refresh = () => {
			void mcpBridge.getMcpSnapshot!().then(
				(snapshot) => {
					if (cancelled) return;
					setMcpSnapshot(snapshot);
					if (snapshot.servers.some((server) => server.status === 'connecting')) timer = setTimeout(refresh, CONNECTING_REFRESH_MS);
				},
				() => { if (!cancelled) setMcpSnapshot(null); },
			).finally(() => { if (!cancelled) setSourcesLoading(false); });
		};
		setSourcesLoading(true);
		refresh();
		return () => { cancelled = true; clearTimeout(timer); };
	}, [keepSnapshot, bridge, cwd, sessionId, agentIdle]);

	const subagentRows = useMemo<SummarySubagentRow[]>(() => {
		const rows: SummarySubagentRow[] = [];
		const seenRunIds = new Set<string>();
		if (subagentFleet) {
			// Dispatch roots and host monitors are represented by the fleet too, even
			// though only their agent lanes appear in the summary.
			const rememberRun = (node: UiSubagentFleetNode) => {
				seenRunIds.add(node.id);
				for (const child of node.children ?? []) rememberRun(child);
			};
			for (const root of subagentFleet.runs) rememberRun(root);
			for (const { rootId, node } of flattenFleetAgents(subagentFleet.runs)) {
				rows.push({
					key: `fleet:${rootId}:${node.id}`,
					avatarId: node.id,
					status: fleetStateTone(node.state),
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
				avatarId: `activity:${item.id}`,
				status: item.status === 'running' ? 'running' : item.status === 'error' ? 'error' : item.status === 'interrupted' ? 'warning' : 'done',
			});
		}
		return rows;
	}, [activities, subagentFleet]);

	const activeSubagentKeys = useMemo(() => {
		if (subagentFleet) {
			return flattenFleetAgents(subagentFleet.runs)
				.filter(({ node }) => isSubagentFleetNodeActive(node))
				.map(({ rootId, node }) => `fleet:${rootId}:${node.id}`);
		}
		return subagentRows.filter((row) => row.status === 'running').map((row) => row.key);
	}, [subagentFleet, subagentRows]);
	const activeSubagents = activeSubagentKeys.length;
	const hasUnseenSubagents = activeSubagentKeys.some(key => !seenSubagents.get(scope)?.has(key));
	useEffect(() => {
		if (!visible || !hasUnseenSubagents) return;
		// Reading the summary acknowledges task identities, not their streaming updates.
		setSeenSubagents(previous => new Map(previous).set(scope, new Set([
			...(previous.get(scope) ?? []), ...activeSubagentKeys,
		])));
	}, [visible, hasUnseenSubagents, scope, activeSubagentKeys]);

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
						: t('mcp.statusDisconnected');
			rows.push({ key: `mcp:${server.scope}:${server.id}`, name, icon: sourceIcon(name, server.transport === 'http'), status: server.status, badge });
		}
		for (const cli of mcpSnapshot.cliServers) {
			const name = cli.name.trim();
			if (!name || seen.has(name.toLowerCase())) continue;
			seen.add(name.toLowerCase());
			rows.push({ key: `cli:${cli.scope}:${name}`, name, icon: 'terminal', status: 'cli', badge: t('chat.summary.mcpCli') });
		}
		return rows;
	}, [mcpSnapshot, t]);

	const projectName = projectNameFromCwd(cwd);
	const gitBranch = gitStatus?.isRepository ? (gitStatus.branch || 'HEAD') : null;
	const repositoryLabel = !cwd ? t('chat.summary.noWorkspace')
		: gitBranch ? `${projectName} · ${gitBranch}` : projectName;
	const changeCount = gitStatus?.isRepository ? gitStatus.entries.length : fileChanges.length;
	const changeCountText = t('chat.summary.changeCount', { count: `${changeCount}${gitStatus?.truncated ? '+' : ''}` });
	// A failing source must not disappear behind the limit.
	const visibleSources = sourceRows.length > MAX_VISIBLE_SOURCES
		? [...sourceRows.filter(row => row.status === 'error'), ...sourceRows.filter(row => row.status !== 'error')].slice(0, MAX_VISIBLE_SOURCES)
		: sourceRows;
	const hiddenSources = sourceRows.length - visibleSources.length;

	function close() {
		// A destination chosen inside the summary should open on its own.
		setPopover(null);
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

	const completedSubagents = subagentRows.filter(row => row.status === 'done').length;
	const failedSubagents = subagentRows.filter(row => row.status === 'error').length;
	const inactiveSubagents = subagentRows.length - activeSubagents - completedSubagents - failedSubagents;
	const avatarRows = layout?.workbenchOpen && activeSubagents > 0
		? subagentRows.filter(row => row.status === 'running') : subagentRows;
	const content = (
		<div className="pd-summary-sections">
			<section className="pd-summary-section" aria-label={t('chat.summary.changes')}>
				<div className="pd-summary-heading">
					<span>{t('chat.summary.changes')}</span>
					{changeCount > 0 && (onOpenChanges ? <HoverTooltip title={t('chat.summary.viewChanges')}>
						<button type="button" className="pd-summary-badge" aria-label={`${t('chat.summary.viewChanges')} · ${changeCountText}`}
							onClick={() => repositoryAction('changes')}>{changeCountText}</button>
					</HoverTooltip> : <span className="pd-summary-badge">{changeCountText}</span>)}
				</div>
				<SummaryRepositoryMenu cwd={cwd} gitStatus={gitStatus} label={repositoryLabel}
					canCommit={Boolean(onOpenCommit)} canOpenChanges={Boolean(onOpenChanges)} canOpenTerminal={Boolean(onOpenTerminal)} onAction={repositoryAction} />
			</section>

			{cwd && onOpenSideChat && (
				<section className="pd-summary-section" aria-label={t('workbenchTabs.sideChat')}>
					<div className="pd-summary-heading">
						<span>{t('workbenchTabs.sideChat')}</span>
						{sideChats.length > 0 && <HoverTooltip title={t('chat.summary.newSideChat')}>
							<button type="button" className="pd-summary-icon-btn pd-summary-new-side-chat" aria-label={t('chat.summary.newSideChat')}
								onClick={() => { close(); onOpenSideChat(); }}>
								<Icon name="plus" width="17" height="17" />
							</button>
						</HoverTooltip>}
					</div>
					{sideChats.length === 0 && <button type="button" className="pd-summary-row pd-summary-new-side-chat"
						onClick={() => { close(); onOpenSideChat(); }}>
						<Icon name="messagePlus" width="17" height="17" />
						<span className="pd-summary-row-label">{t('chat.summary.newSideChat')}</span>
					</button>}
					{sideChats.map(chat => (
						<button key={chat.id} type="button" className="pd-summary-row pd-summary-side-chat" data-side-chat-id={chat.id}
							title={chat.title} onClick={() => { close(); onOpenSideChat(chat.id); }}>
							<Icon name="message" width="17" height="17" />
							<span className="pd-summary-row-label">{chat.title}</span>
							{chat.busy && <span className="pd-session-spinner" aria-label={t('sessions.running')}><Icon name="loader" width="14" height="14" /></span>}
						</button>
					))}
				</section>
			)}

			{subagentRows.length > 0 && (
				<section className="pd-summary-section" aria-label={t('chat.summary.subagents')}>
					<button type="button" className="pd-summary-heading pd-summary-disclosure" aria-expanded={subagentsExpanded} onClick={() => setSubagentsExpanded(value => !value)}>
						<span>{t('chat.summary.subagents')}</span>
						<Icon name="chevronRight" className={subagentsExpanded ? 'is-expanded' : undefined} width="14" height="14" />
					</button>
					{subagentsExpanded && (
						<button type="button" className="pd-summary-row pd-summary-subagents-trigger" disabled={!subagentFleet?.runs.length} onClick={() => { close(); requestOpenSubagentPanel(); }}>
							<span className="pd-summary-agent-avatars" aria-hidden="true">
								{avatarRows.slice(0, 4).map(row => <SubagentAvatar key={row.key} id={row.avatarId} size={18} />)}
							</span>
							<span className="pd-summary-agent-counts">
								{activeSubagents > 0 && <span>{t('chat.summary.subagentsRunning', { count: String(activeSubagents) })}</span>}
								{completedSubagents > 0 && <span>{t('chat.summary.subagentsComplete', { count: String(completedSubagents) })}</span>}
								{failedSubagents > 0 && <span className="is-error">{t('chat.summary.subagentsFailed', { count: String(failedSubagents) })}</span>}
								{inactiveSubagents > 0 && <span>{t('chat.summary.subagentsInactive', { count: String(inactiveSubagents) })}</span>}
							</span>
						</button>
					)}
				</section>
			)}

			<SummaryBackgroundTasks />

			{visibleSources.length > 0 || sourcesLoading ? (
				<section className="pd-summary-section" aria-label={t('chat.summary.sources')}>
					<div className="pd-summary-heading">
						<span>{t('chat.summary.sources')}</span>
						{onOpenMcpSettings && (
							<HoverTooltip title={t('chat.summary.addSource')}>
								<button type="button" className="pd-summary-icon-btn" aria-label={t('chat.summary.addSource')}
									onClick={() => { close(); onOpenMcpSettings(); }}>
									<Icon name="plus" width="17" height="17" />
								</button>
							</HoverTooltip>
						)}
					</div>
					{sourcesLoading && visibleSources.length === 0 && (
						<div className="pd-summary-empty">{t('chat.summary.sourcesLoading')}</div>
					)}
					{visibleSources.map((source) => (
						<button key={source.key} type="button" className="pd-summary-row pd-summary-source"
							title={`${source.name} · ${source.badge}`}
							onClick={() => { close(); onOpenMcpSettings?.(); }}>
							<Icon name={source.icon} width="17" height="17" />
							<span className="pd-summary-row-label">{source.name}</span>
							{source.status !== 'connected' && <small className={`pd-summary-row-meta is-${source.status}`}>{source.badge}</small>}
						</button>
					))}
					{(onOpenPlugins || onOpenMcpSettings) && (
						<button type="button" className="pd-summary-row is-subtle"
							onClick={() => { close(); (onOpenPlugins ?? onOpenMcpSettings)?.(); }}>
							<Icon name="sources" width="17" height="17" />
							<span className="pd-summary-row-label">{t('chat.summary.viewAll')}</span>
							{hiddenSources > 0 && <small className="pd-summary-row-meta">{t('chat.summary.moreSources', { count: String(hiddenSources) })}</small>}
						</button>
					)}
				</section>
			) : onOpenMcpSettings ? (
				<button type="button" className="pd-summary-row is-subtle" onClick={() => { close(); onOpenMcpSettings(); }}>
					<Icon name="plus" width="17" height="17" />
					<span className="pd-summary-row-label">{t('chat.summary.addSource')}</span>
				</button>
			) : null}
		</div>
	);
	return <>
		<HoverTooltip title={t('chat.summary.label')}>
			<button ref={triggerRef} type="button" className={`pd-conversation-action-btn pd-conversation-summary-btn${visible ? ' is-active' : ''}${!visible && hasUnseenSubagents ? ' has-unseen-subagents' : ''}${!visible && runningBackgroundTasks > 0 ? ' has-running-tasks' : ''}`}
				aria-label={t('chat.summary.label')} aria-haspopup={layout?.wide ? undefined : 'dialog'} aria-expanded={visible}
				onClick={() => { if (layout?.wide) layout.toggleDock(); else setPopover(open ? null : { scope: popoverScope, automatic: false }); }}>
				<Icon name="summary" width="16" height="16" />
			</button>
		</HoverTooltip>
		{docked && layout?.dock && createPortal(<div className="pd-summary-card">{content}</div>, layout.dock)}
		{!layout?.wide && !layout?.workbenchOverlay && <ExitPresence key={popoverScope} show={Boolean(open && triggerRef.current)} surface="pd-summary-popover">
			{open && triggerRef.current && (
				<SidebarPopover anchor={triggerRef.current} align="end" dialog className="pd-summary-popover pd-summary-card"
					container={layout?.workbenchOpen ? layout.dock?.parentElement : undefined}
					autoFocus={!popover.automatic} label={t('chat.summary.label')} onClose={close}>
					{content}
				</SidebarPopover>
			)}
		</ExitPresence>}
		{branchRequest && <BranchChip openRequest={branchRequest} hideTrigger onRequestClose={() => setBranchRequest(undefined)} />}
		{featureRequest && <WorkbenchGitFeatures openRequest={featureRequest} hideToolbar onRequestClose={() => setFeatureRequest(undefined)} />}
	</>;
}
