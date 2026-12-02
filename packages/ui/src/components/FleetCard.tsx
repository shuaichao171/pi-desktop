import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { isSubagentFleetNodeActive, subagentFleetNodeHasActive, type UiSubagentFleetNode, type UiSubagentInspectReply } from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { operationFeedback } from '../operationFeedback';
import { ConversationMarkdown } from './ConversationMarkdown';
import { Icon, type IconName } from './Icons';
import { SubagentAvatar } from './SubagentAvatar';
import { useWorkbenchSubagents } from './WorkbenchSubagentsContext';
import { fleetAgents as agentsOf, isSubagentBatch as isBatch, relativeSubagentTime, subagentHistoryPage, SUBAGENT_HISTORY_PAGE_SIZE } from '../subagentPresentation';
import './fleetCard.css';

type Command = 'subagents-stop' | 'subagents-steer';
type Selection = { rootId: string; nodeId: string };
export const SUBAGENT_PANEL_OPEN_EVENT = 'pi-subagent-panel-open';
export function requestOpenSubagentPanel(target?: Selection): void {
	window.dispatchEvent(new CustomEvent(SUBAGENT_PANEL_OPEN_EVENT, { detail: target ?? null }));
}
const FleetContext = createContext<{ panelId: string; canInspect: boolean; targets: Map<string, Selection & { node: UiSubagentFleetNode }>; openRun(target: Selection): void } | null>(null);
const isLive = isSubagentFleetNodeActive;
const glyphs: Record<UiSubagentFleetNode['state'], IconName> = {
	queued: 'clock', running: 'loader', complete: 'check', failed: 'close', partial: 'alert', paused: 'square', stopped: 'square', rejected: 'minusCircle',
};

function StateGlyph({ state }: { state: UiSubagentFleetNode['state'] }) {
	const { t } = useT();
	return <span className="pd-fleet-glyph" data-fleet-state={state} role="img" aria-label={t(`fleet.state.${state}`)}><Icon name={glyphs[state]} width="12" height="12" /></span>;
}

function elapsed(node: UiSubagentFleetNode, now: number): string {
	if (node.startedAt == null) return '';
	const seconds = Math.max(0, Math.floor(((isLive(node) ? now : node.endedAt ?? node.updatedAt ?? node.startedAt) - node.startedAt) / 1000));
	return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
}

function findNode(nodes: UiSubagentFleetNode[], id: string): UiSubagentFleetNode | undefined {
	for (const node of nodes) {
		if (node.id === id) return node;
		const child = node.children && findNode(node.children, id);
		if (child) return child;
	}
}

/** A batch with a single lane is just that agent; its row shows the lane's own name. */
function soleLane(node: UiSubagentFleetNode): UiSubagentFleetNode | undefined {
	return isBatch(node) && node.children?.length === 1 ? node.children[0] : undefined;
}

/**
 * "analyst, analyst, reviewer" → "analyst ×2, reviewer"; keeps the plugin's "+N more" tail.
 * One repeated name stays bare ("analyst"): the agent count shown beside it already says how many.
 */
function batchTitle(label: string): string {
	const parts = label.split(', ');
	const tail = parts.length > 1 && /^\+\d+ more$/.test(parts.at(-1) ?? '') ? parts.pop() : undefined;
	const counts = new Map<string, number>();
	for (const part of parts) counts.set(part, (counts.get(part) ?? 0) + 1);
	if (counts.size === 1 && !tail) return parts[0] ?? label;
	return [...[...counts].map(([name, count]) => count > 1 ? `${name} ×${count}` : name), ...(tail ? [tail] : [])].join(', ');
}

function displayLabel(node: UiSubagentFleetNode): string {
	return soleLane(node)?.label ?? (isBatch(node) ? batchTitle(node.label) : node.label);
}

/** Link a transcript record only when its exact run ID is in this session's fleet. */
export function useSubagentLink(runId: string | null | undefined) {
	const context = useContext(FleetContext);
	const target = runId ? context?.targets.get(runId) : undefined;
	return context && target ? { panelId: context.panelId, canInspect: context.canInspect, node: target.node, open: () => context.openRun(target) } : null;
}

/** Small-window headers have no workbench or summary menu. */
export function SubagentPanelButton() {
	const { t } = useT();
	const fleet = useChatStore((s) => s.subagentFleet);
	if (!fleet?.runs.length) return null;
	return <button type="button" className="pd-icon-button pd-subagent-panel-trigger" aria-label={t('fleet.expand')} title={t('fleet.expand')} onClick={() => requestOpenSubagentPanel()}><Icon name="subagents" width="17" height="17" /></button>;
}

function InspectContent({ reply }: { reply: UiSubagentInspectReply }) {
	const { t } = useT();
	const messages = reply.messages ?? [];
	const roleLabel = (role?: string) => t(role === 'assistant' ? 'fleet.role.assistant' : role === 'user' ? 'fleet.role.user' : role === 'thinking' || role === 'reasoning' ? 'fleet.role.thinking' : role === 'system' ? 'fleet.role.system' : 'fleet.role.tool');
	return <>
		{reply.error && <p className="pd-fleet-inspect-error" role="alert">{t('fleet.inspectFailed')}: {reply.error.message} <code>({reply.error.code})</code></p>}
		{reply.task && <section className="pd-fleet-inspect-task"><h4>{t('fleet.inspectTask')}</h4><p>{reply.task}</p></section>}
		{messages.length > 0 && <section className="pd-fleet-inspect-block"><h4>{t('fleet.inspectTranscript')}</h4><ol>{messages.map((message, index) => <li key={index} data-message-role={message.role}>
			<span>{roleLabel(message.role)}</span>
			<div className="pd-markdown"><ConversationMarkdown>{message.text}</ConversationMarkdown></div>
		</li>)}</ol></section>}
		{reply.finalOutput && <section className="pd-fleet-inspect-block"><h4>{t('fleet.inspectOutput')}</h4><div className="pd-markdown pd-fleet-final-output"><ConversationMarkdown>{reply.finalOutput}</ConversationMarkdown></div></section>}
		{!reply.error && !reply.task && !messages.length && !reply.finalOutput && <p className="pd-fleet-empty">{t('fleet.noTranscript')}</p>}
		{reply.truncated && <p className="pd-fleet-empty">{t('fleet.truncated')}</p>}
	</>;
}

/** Owns presentation and on-demand commands; the current session's snapshots stay authoritative. */
export function SubagentWorkspace({ children }: { children: ReactNode }) {
	const { t, locale } = useT();
	const workbench = useWorkbenchSubagents();
	const bridge = useChatStore((s) => s.bridge);
	const sessionId = useChatStore((s) => s.sessionId);
	const cwd = useChatStore((s) => s.cwd);
	const fleet = useChatStore((s) => s.subagentFleet);
	const inspectReply = useChatStore((s) => s.subagentInspect);
	const activities = useChatStore((s) => s.activities);
	const agentId = useChatStore((s) => s.agent?.id);
	const scope = useMemo(() => ({ bridge, cwd, sessionId }), [bridge, cwd, sessionId]);
	const scopeRef = useRef(scope);
	scopeRef.current = scope;
	const panelId = useId();
	const panelRef = useRef<HTMLElement>(null);
	const triggerRef = useRef<HTMLElement | null>(null);
	const actionRef = useRef<symbol | null>(null);
	const viewRevision = useRef(0);
	const inspectId = useRef<string | null>(null);
	const [standaloneOpen, setStandaloneOpen] = useState(false);
	const open = workbench ? workbench.visible : standaloneOpen;
	const openWorkbench = workbench?.open;
	const closeWorkbench = workbench?.close;
	const setOpen = useCallback((value: boolean) => {
		if (openWorkbench && closeWorkbench) {
			if (value) openWorkbench();
			else closeWorkbench();
		} else setStandaloneOpen(value);
	}, [openWorkbench, closeWorkbench]);
	const [selection, setSelection] = useState<Selection | null>(null);
	const [commands, setCommands] = useState<Set<string>>(new Set());
	const [pending, setPending] = useState(false);
	const [request, setRequest] = useState<{ id: string; error?: string } | null>(null);
	const [acceptedReply, setAcceptedReply] = useState<UiSubagentInspectReply | null>(null);
	const [steering, setSteering] = useState(false);
	const [message, setMessage] = useState('');
	const [now, setNow] = useState(Date.now);
	const [historyLimit, setHistoryLimit] = useState(SUBAGENT_HISTORY_PAGE_SIZE);
	useLayoutEffect(() => {
		viewRevision.current += 1;
		inspectId.current = null;
		setStandaloneOpen(false); setSelection(null); setRequest(null); setAcceptedReply(null); setSteering(false); setMessage(''); setPending(false); setCommands(new Set());
		setHistoryLimit(SUBAGENT_HISTORY_PAGE_SIZE);
		actionRef.current = null;
		return () => { inspectId.current = null; actionRef.current = null; };
	}, [scope]);
	useEffect(() => {
		let active = true;
		if (typeof bridge?.listSlashCommands === 'function') void bridge.listSlashCommands().then((items) => { if (active) setCommands(new Set(items.map((item) => item.name))); }).catch(() => {});
		return () => { active = false; };
	}, [scope, agentId, fleet?.source]);
	const runs = useMemo(() => fleet?.runs ?? [], [fleet]);
	const page = useMemo(() => subagentHistoryPage(runs, historyLimit), [runs, historyLimit]);
	const hasRuns = runs.length > 0;
	useEffect(() => {
		if (!hasRuns) { viewRevision.current += 1; inspectId.current = null; setStandaloneOpen(false); setSelection(null); setRequest(null); setAcceptedReply(null); setSteering(false); setMessage(''); }
	}, [hasRuns]);
	const targets = useMemo(() => {
		const result = new Map<string, Selection & { node: UiSubagentFleetNode }>();
		const visit = (nodes: UiSubagentFleetNode[], rootId: string) => { for (const node of nodes) { if (node.kind !== 'host-step') result.set(node.id, { rootId, nodeId: node.id, node }); if (node.children) visit(node.children, rootId); } };
		for (const root of runs) visit([root], root.id);
		return result;
	}, [runs]);
	const activityByRun = useMemo(() => new Map(activities.flatMap((item) => item.subagent?.runId ? [[item.subagent.runId, item.subagent] as const] : [])), [activities]);
	const ticking = open && runs.some(subagentFleetNodeHasActive);
	useEffect(() => {
		if (!open) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), ticking ? 1000 : 60_000);
		return () => window.clearInterval(timer);
	}, [open, ticking]);
	const back = useCallback(() => {
		viewRevision.current += 1;
		inspectId.current = null;
		setSelection(null); setRequest(null); setAcceptedReply(null); setSteering(false); setMessage('');
	}, []);
	const close = useCallback(() => {
		back(); setOpen(false);
		const trigger = triggerRef.current;
		// Wait for the workbench's modal focus trap and its default restoration to settle.
		window.requestAnimationFrame(() => {
			if (trigger?.isConnected && trigger.getClientRects().length) trigger.focus();
			else document.querySelector<HTMLElement>('.pd-conversation-summary-btn, .pd-subagent-panel-trigger')?.focus();
		});
	}, [back, setOpen]);
	const focusedSelectionRef = useRef(selection);
	useLayoutEffect(() => {
		const selectionChanged = focusedSelectionRef.current !== selection;
		focusedSelectionRef.current = selection;
		const navigatingTabs = document.activeElement instanceof HTMLElement && document.activeElement.closest('.pd-workbench-tabstrip');
		if (open && (selectionChanged || !navigatingTabs)) (selection ? panelRef.current?.querySelector<HTMLButtonElement>('[data-fleet-back]') : panelRef.current)?.focus();
	}, [open, selection, workbench?.host]);
	function panelKeyDown(event: KeyboardEvent<HTMLElement>) {
		// Portal events follow the conversation's React tree, not the workbench DOM ancestor.
		if (workbench) event.stopPropagation();
		if (event.defaultPrevented || event.nativeEvent.isComposing) return;
		if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
		const dialog = workbench && event.key === 'Tab' ? panelRef.current?.closest('.pd-workbench[aria-modal="true"]') : null;
		if (!dialog) return;
		const elements = [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"], summary')].filter(element => element.tabIndex >= 0 && element.getClientRects().length > 0);
		const first = elements[0], last = elements.at(-1);
		if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
		else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
	}
	const root = selection ? runs.find((node) => node.id === selection.rootId) : undefined;
	const selected = root && selection ? findNode([root], selection.nodeId) : undefined;
	const native = fleet?.source === 'codex';
	const canSteer = Boolean(selected && selected.kind !== 'host-step' && selection?.rootId === selection?.nodeId && !native && isLive(selected) && commands.has('subagents-steer'));
	const canStop = Boolean(selected && selected.kind !== 'host-step' && commands.has('subagents-stop') && (native ? selected.canCancel === true : selection?.rootId === selection?.nodeId && isLive(selected)));
	const selectedModel = selected?.model ?? (selected ? activityByRun.get(selected.id)?.model : null);
	useEffect(() => { if (request && inspectReply?.requestId === request.id) setAcceptedReply(inspectReply); }, [request?.id, inspectReply]);
	const reply = request ? inspectReply?.requestId === request.id ? inspectReply : acceptedReply?.requestId === request.id ? acceptedReply : null : null;
	const timeoutMessage = t('fleet.inspectTimeout');
	useEffect(() => {
		if (!request || reply || request.error) return;
		const id = request.id;
		const timer = window.setTimeout(() => setRequest((current) => current?.id === id ? { id, error: timeoutMessage } : current), 15000);
		return () => window.clearTimeout(timer);
	}, [request, reply, timeoutMessage]);

	const runCommand = useCallback(async (name: Command, args: string): Promise<boolean> => {
		const state = useChatStore.getState();
		if (!state.bridge || !state.cwd || !state.sessionId || scopeRef.current !== scope || state.sessionId !== sessionId || state.cwd !== cwd || !commands.has(name) || actionRef.current) return false;
		const token = Symbol(name);
		const revision = viewRevision.current;
		const isCurrent = () => actionRef.current === token && scopeRef.current === scope && viewRevision.current === revision;
		actionRef.current = token;
		setPending(true);
		try {
			// Panel controls are not conversation turns: no "Worked 0s" row per inspect.
			await state.bridge.executeSlashCommand({ cwd: state.cwd, sessionId: state.sessionId, name, args, control: true });
			return isCurrent();
		} catch (error) {
			if (isCurrent()) operationFeedback.show({ id: `subagent-command:${name}`, kind: 'error', title: t('fleet.actionFailed'), detail: error instanceof Error ? error.message : String(error) });
			return false;
		} finally {
			if (actionRef.current === token) { actionRef.current = null; setPending(false); }
		}
	}, [commands, cwd, sessionId, scope, t]);
	const inspect = async (target: Selection) => {
		const state = useChatStore.getState();
		if (!commands.has('subagents-inspect-rpc') || !state.bridge || !state.cwd || !state.sessionId || scopeRef.current !== scope || state.sessionId !== sessionId || state.cwd !== cwd) return;
		const id = crypto.randomUUID();
		inspectId.current = id;
		setAcceptedReply(null);
		setRequest({ id });
		try {
			// Read-only requests may overlap: navigation never waits for an earlier agent.
			await state.bridge.executeSlashCommand({ cwd: state.cwd, sessionId: state.sessionId, name: 'subagents-inspect-rpc', args: `${id} ${target.rootId}${target.rootId !== target.nodeId ? ` ${target.nodeId}` : ''} --lines 60`, control: true });
		} catch {
			if (scopeRef.current === scope && inspectId.current === id) setRequest((current) => current?.id === id ? { id, error: t('fleet.inspectFailed') } : current);
		}
	};
	const choose = (node: UiSubagentFleetNode, rootId: string) => {
		const target = { rootId, nodeId: node.id };
		viewRevision.current += 1;
		inspectId.current = null;
		setSelection(target); setRequest(null); setAcceptedReply(null); setSteering(false); setMessage('');
		if (node.kind !== 'host-step') void inspect(target);
	};
	const chooseRef = useRef(choose);
	chooseRef.current = choose;
	const inspectRef = useRef(inspect);
	inspectRef.current = inspect;
	useEffect(() => {
		// A native session may publish its inspection command after the row first appears.
		if (open && selection && selected && selected.kind !== 'host-step' && !request && commands.has('subagents-inspect-rpc')) void inspectRef.current(selection);
	}, [open, selection, selected?.kind, request, commands]);
	useEffect(() => {
		const onOpenRequest = (event: Event) => {
			if (runs.length === 0 && !openWorkbench) return;
			const detail = (event as CustomEvent<Selection | null>).detail;
			triggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
			setOpen(true);
			if (detail?.rootId && detail?.nodeId) {
				const rootNode = runs.find((run) => run.id === detail.rootId);
				const node = rootNode && findNode([rootNode], detail.nodeId);
				if (node) chooseRef.current(node, detail.rootId);
				else back();
			} else back();
		};
		window.addEventListener(SUBAGENT_PANEL_OPEN_EVENT, onOpenRequest);
		return () => window.removeEventListener(SUBAGENT_PANEL_OPEN_EVENT, onOpenRequest);
	}, [runs, back, setOpen, openWorkbench]);
	const batchCount = (node: UiSubagentFleetNode) => t(node.kind === 'workflow' ? 'fleet.batchSteps' : 'fleet.batchAgents', { count: agentsOf(node).length });
	const renderRow = (node: UiSubagentFleetNode, rootId: string, live: boolean): ReactNode => {
		if (node.kind === 'host-step') return null;
		const lane = soleLane(node);
		const children = lane ? lane.children : node.children;
		const rows = children?.map((child) => renderRow(child, rootId, live)).filter(Boolean);
		const nested = rows?.length ? <ul className="pd-fleet-children">{rows}</ul> : null;
		if (isBatch(node) && !lane) {
			if (!nested) return null;
			// A dispatch of several agents: a light heading over its lanes, never an agent row of its own.
			const title = batchTitle(node.label);
			const matchingCount = agentsOf(node).filter((agent) => isLive(agent) === live).length;
			const count = matchingCount > 0 ? t(node.kind === 'workflow' ? 'fleet.batchSteps' : 'fleet.batchAgents', { count: matchingCount }) : '';
			return <li className="pd-fleet-node pd-fleet-batch" key={`${node.kind}:${node.id}`} data-fleet-state={node.state}>
				<button type="button" className="pd-fleet-batch-row" data-subagent-id={node.id} onClick={() => choose(node, rootId)} aria-label={[title, count, t(`fleet.state.${node.state}`)].filter(Boolean).join(' · ')}>
					<Icon name="layers" width="13" height="13" aria-hidden="true" />
					<span className="pd-fleet-batch-label">{title}</span>
					{count && <span className="pd-fleet-batch-count">{count}</span>}
					<time>{elapsed(node, now)}</time>
					<Icon name="chevronRight" width="12" height="12" />
				</button>
				{nested}
			</li>;
		}
		const agent = lane ?? node;
		if (isLive(agent) !== live || !page.visible.has(agent)) return rows?.length ? rows : null;
		const activity = node.activity ?? lane?.activity;
		const label = displayLabel(node);
		const task = node.task ?? lane?.task ?? activityByRun.get(node.id)?.task;
		const timestamp = agent.endedAt ?? agent.updatedAt ?? agent.startedAt;
		const time = live ? elapsed(agent, now) : relativeSubagentTime(timestamp, now, locale);
		return <li className="pd-fleet-node" key={`${node.kind}:${node.id}`} data-fleet-state={agent.state}>
			<button type="button" className="pd-fleet-node-row" data-subagent-id={node.id} onClick={() => choose(node, rootId)} title={[task, t(`fleet.state.${agent.state}`)].filter(Boolean).join(' · ')}>
				<span className="pd-fleet-avatar" aria-hidden="true"><SubagentAvatar id={agent.id} size={28} />{agent.state !== 'complete' && <StateGlyph state={agent.state} />}</span>
				<span className="pd-fleet-node-copy"><span className="pd-fleet-node-label">{label}</span>{live && activity?.currentTool && <span className="pd-fleet-node-preview">{activity.currentTool}</span>}</span>
				<span className="pd-fleet-node-meta">{!live && agent.state !== 'complete' && <span className="pd-fleet-node-state">{t(`fleet.state.${agent.state}`)}</span>}{time && <time>{time}</time>}</span>
			</button>
			{nested}
		</li>;
	};
	// Counts are agents, not dispatches: one parallel call of two agents reads as 2.
	const agents = page.agents;
	const activeCount = page.active.length;
	const panel = (workbench ? Boolean(workbench.host) : open && runs.length > 0) ? <aside id={panelId} className={`pd-fleet-sidepanel${workbench ? ' is-workbench-tab' : ''}`} data-subagent-source={fleet?.source ?? 'pi'} ref={panelRef} tabIndex={-1} aria-label={t('fleet.title')} aria-hidden={!open} inert={!open} onKeyDown={panelKeyDown}>
				{!workbench && <header className="pd-fleet-panel-header"><Icon name="plugins" width="15" height="15" /><h3>{t('fleet.title')}</h3><span>{agents.length}</span><button type="button" onClick={close} aria-label={t('fleet.close')}><Icon name="close" width="15" height="15" /></button></header>}
				{selection ? <>
					<div className="pd-fleet-detail-nav"><button type="button" data-fleet-back onClick={back}><Icon name="arrowLeft" width="13" height="13" />{t('fleet.back')}</button>{selected && selected.kind !== 'host-step' && commands.has('subagents-inspect-rpc') && <button type="button" onClick={() => void inspect(selection)} aria-label={t('fleet.refresh')}><Icon name="refresh" width="14" height="14" /></button>}</div>
					{selected ? <>
						<div className="pd-fleet-detail-heading" data-fleet-state={selected.state}><span className="pd-fleet-avatar" aria-hidden="true"><SubagentAvatar id={soleLane(selected)?.id ?? selected.id} size={28} /></span><h4>{displayLabel(selected)}{isBatch(selected) && !soleLane(selected) ? ` · ${batchCount(selected)}` : ''}</h4><span>{t(`fleet.state.${selected.state}`)}</span></div>
						<div className="pd-fleet-detail-meta">{selectedModel && <code>{selectedModel}</code>}{selected.activity?.currentTool && <code>{selected.activity.currentTool}</code>}{selected.activity?.turnCount != null && <span>{t('fleet.turns', { count: selected.activity.turnCount })}</span>}{selected.activity?.toolCount != null && <span>{t('fleet.tools', { count: selected.activity.toolCount })}</span>}<time>{elapsed(selected, now)}</time></div>
						<div className="pd-fleet-detail-scroll" aria-busy={Boolean(request && !reply && !request.error)}>
							{reply ? <InspectContent reply={reply} /> : request?.error ? <p className="pd-fleet-inspect-error" role="alert">{request.error}</p> : <p className="pd-fleet-empty" role="status">{t(request ? 'fleet.loading' : selected.kind === 'host-step' ? 'fleet.hostStep' : 'fleet.inspectUnavailable')}</p>}
							{selected.hostStep && <p className="pd-fleet-host-detail">{selected.hostStep.detail ?? selected.hostStep.reasonCode ?? selected.hostStep.state}</p>}
						</div>
						{(canSteer || canStop) && <div className="pd-fleet-detail-actions">
							{steering && canSteer ? <form className="pd-fleet-steer" onSubmit={(event) => { event.preventDefault(); if (message.trim()) void runCommand('subagents-steer', `${selected.id} ${message.trim()}`).then((ok) => { if (ok) { setMessage(''); setSteering(false); } }); }}>
								<label htmlFor={`${panelId}-steer`}>{t('fleet.steer')}</label><textarea id={`${panelId}-steer`} autoFocus value={message} onChange={(event) => setMessage(event.target.value)} placeholder={t('fleet.steerPlaceholder')} />
								<div><button type="button" onClick={() => setSteering(false)}>{t('fleet.cancel')}</button><button type="submit" disabled={!message.trim() || pending}>{t('fleet.steerSend')}</button></div>
							</form> : <>{canSteer && selected.state === 'running' && <button type="button" disabled={pending} onClick={() => setSteering(true)}><Icon name="steer" width="13" height="13" />{t('fleet.steer')}</button>}{canStop && <button type="button" className="is-danger" disabled={pending} onClick={() => void runCommand('subagents-stop', selected.id)}><Icon name="square" width="11" height="11" />{t('fleet.stop')}</button>}</>}
						</div>}
					</> : <p className="pd-fleet-empty">{t('fleet.runRemoved')}</p>}
				</> : <div className="pd-fleet-panel-scroll">
					{[true, false].map((live) => {
						const rows = runs.map((node) => renderRow(node, node.id, live)).filter(Boolean);
						const title = live ? 'fleet.active' : 'fleet.done';
						return <section className="pd-fleet-group" key={title} data-fleet-group={live ? 'active' : 'finished'}><h4>{t(title)}<span>· {live ? activeCount : page.finished.length}</span></h4>{rows.length > 0 ? <ul className="pd-fleet-runs">{rows}</ul> : <p className="pd-fleet-empty">{t(live ? 'fleet.noActive' : 'fleet.noFinished')}</p>}{!live && page.remaining > 0 && <button className="pd-fleet-show-more" type="button" onClick={() => setHistoryLimit(limit => limit + SUBAGENT_HISTORY_PAGE_SIZE)}>{t('fleet.showMore', { count: Math.min(SUBAGENT_HISTORY_PAGE_SIZE, page.remaining) })}</button>}</section>;
					})}
					{fleet && fleet.omittedRuns + fleet.omittedChildren > 0 && <p className="pd-fleet-empty">{t('fleet.omitted', { count: fleet.omittedRuns + fleet.omittedChildren })}</p>}
				</div>}
			</aside> : null;
	return <FleetContext.Provider value={{ panelId, canInspect: commands.has('subagents-inspect-rpc'), targets, openRun: (target) => { triggerRef.current = document.activeElement as HTMLElement; setOpen(true); const rootNode = runs.find((run) => run.id === target.rootId); const node = rootNode && findNode([rootNode], target.nodeId); if (node) choose(node, target.rootId); } }}>
		<div className={`pd-fleet-workspace${!workbench && open && runs.length ? ' has-subagents-panel' : ''}`}>
			{children}
			{workbench ? workbench.host && createPortal(panel, workbench.host) : panel}
		</div>
	</FleetContext.Provider>;
}
