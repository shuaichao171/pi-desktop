import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentBridge, UiGoalRecord, UiGoalSnapshot, UiGoalTask } from '@pidesktop/shared';
import { useChatStore, useChatStoreInstance } from '../store';
import { useT } from '../i18n';
import { operationFeedback } from '../operationFeedback';
import { Icon } from './Icons';
import './goalBeacon.css';

/**
 * Native desktop replacement for the pi-goal-x TUI "Goal Beacon" widget
 * (ctx.ui.setWidget / onTerminalInput are no-ops outside the terminal UI).
 * Reads the plugin's durable `.pi/goals/` state through the main-process
 * watcher and renders a compact status strip above the composer; it stays
 * completely invisible when the plugin is absent or has no open goals, and
 * its action buttons only appear when the plugin's slash commands exist.
 */

const GOAL_COMMANDS = [
	{ name: 'goal-pause', label: 'goal.pause' },
	{ name: 'goal-resume', label: 'goal.resume' },
	{ name: 'goal-focus', label: 'goal.focus' },
	{ name: 'goal-status', label: 'goal.statusCommand' },
] as const;
type GoalCommandName = (typeof GOAL_COMMANDS)[number]['name'];

function formatTokens(value: number): string {
	if (value < 1000) return String(value);
	if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
	return `${(value / 1_000_000).toFixed(2)}M`;
}

function formatDuration(totalSeconds: number): string {
	const seconds = Math.max(0, Math.floor(totalSeconds));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function formatEventTime(iso: string | undefined): string {
	if (!iso) return '';
	const time = Date.parse(iso);
	if (!Number.isFinite(time)) return '';
	return new Date(time).toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** `task_completed` → `task completed`: ledger types are raw plugin strings, shown as words. */
function humanizeEventType(type: string): string {
	return type.replace(/[_-]+/g, ' ').trim();
}

function taskTotal(goal: UiGoalRecord): number {
	return goal.pendingTasks + goal.completedTasks + goal.skippedTasks;
}

/** Status-coloured ring that fills with completed tasks; a goal without tasks shows its core dot only. */
function GoalRing({ goal }: { goal: UiGoalRecord }) {
	const total = taskTotal(goal);
	const fraction = total > 0 ? goal.completedTasks / total : goal.status === 'complete' ? 1 : 0;
	const radius = 6.25;
	const circumference = 2 * Math.PI * radius;
	return (
		<svg className="pd-goal-ring" data-goal-status={goal.status} width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
			<circle className="pd-goal-ring-track" cx="8" cy="8" r={radius} />
			{fraction > 0 && <circle className="pd-goal-ring-fill" cx="8" cy="8" r={radius} strokeDasharray={`${fraction * circumference} ${circumference}`} transform="rotate(-90 8 8)" />}
			<circle className="pd-goal-ring-core" cx="8" cy="8" r="2.25" />
		</svg>
	);
}

function GoalStatusPill({ status }: { status: UiGoalRecord['status'] }) {
	const { t } = useT();
	return <span className="pd-goal-pill" data-goal-status={status}>{t(`goal.status.${status}`)}</span>;
}

function TaskProgress({ goal }: { goal: UiGoalRecord }) {
	const { t } = useT();
	const total = taskTotal(goal);
	if (total === 0) return null;
	const label = t('goal.tasksProgress', { done: String(goal.completedTasks), total: String(total) });
	const share = (count: number) => `${(count / total) * 100}%`;
	return (
		<div className="pd-goal-progress">
			<span className="pd-goal-progress-bar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={total} aria-valuenow={goal.completedTasks}>
				<span className="is-complete" style={{ width: share(goal.completedTasks) }} />
				<span className="is-skipped" style={{ width: share(goal.skippedTasks) }} />
			</span>
			<span className="pd-goal-progress-label">{label}</span>
		</div>
	);
}

function GoalTaskRow({ task, current }: { task: UiGoalTask; current: boolean }) {
	const { t } = useT();
	return (
		<li data-task-status={task.status} data-current={current || undefined}>
			<span className="pd-goal-task-check" aria-hidden="true">{task.status === 'complete' && <Icon name="check" width="10" height="10" />}</span>
			<span className="pd-goal-task-title">{task.title}</span>
			{current && <span className="pd-goal-task-current">{t('goal.currentTask')}</span>}
			{task.evidence && <span className="pd-goal-task-evidence" title={task.evidence}><Icon name="eye" width="11" height="11" />{t('goal.evidence')}</span>}
		</li>
	);
}

function GoalCard({ goal, actions }: { goal: UiGoalRecord; actions: GoalActions }) {
	const { t } = useT();
	const budgetShare = goal.tokenBudget ? goal.tokensUsed / goal.tokenBudget : 0;
	const commands = GOAL_COMMANDS.filter(({ name }) => {
		if (!actions.available.has(name)) return false;
		if (name === 'goal-pause') return goal.status === 'active' && goal.autoContinue;
		if (name === 'goal-resume') return goal.status === 'paused' || goal.status === 'blocked';
		return true;
	});
	return (
		<section className="pd-goal-card" data-goal-status={goal.status}>
			<header className="pd-goal-card-head">
				<GoalRing goal={goal} />
				<p className="pd-goal-objective">{goal.objective}</p>
				<GoalStatusPill status={goal.status} />
			</header>
			<TaskProgress goal={goal} />
			<div className="pd-goal-meta">
				<span className={budgetShare >= 0.8 ? 'is-warning' : undefined} title={t('goal.tokens')}><Icon name="cpu" width="12" height="12" />{formatTokens(goal.tokensUsed)}{goal.tokenBudget ? ` / ${formatTokens(goal.tokenBudget)}` : ''} {t('goal.tokens')}</span>
				<span title={t('goal.timeSpent')}><Icon name="clock" width="12" height="12" />{formatDuration(goal.activeSeconds)}</span>
				{goal.autoContinue && <span className="pd-goal-tag"><Icon name="refresh" width="11" height="11" />{t('goal.autoContinue')}</span>}
				{goal.sisyphus && <span className="pd-goal-tag">{t('goal.sisyphus')}</span>}
			</div>
			{goal.pauseReason && (
				<div className="pd-goal-pause-note">
					<Icon name="alert" width="13" height="13" />
					<p><strong>{t('goal.pauseReason')}</strong>{goal.pauseReason}{goal.pauseSuggestedAction && <><br /><strong>{t('goal.suggestedAction')}</strong>{goal.pauseSuggestedAction}</>}</p>
				</div>
			)}
			{goal.tasks.length > 0 && (
				<ul className="pd-goal-tasks">
					{goal.tasks.map((task) => <GoalTaskRow key={task.id} task={task} current={task.id === goal.currentTaskId && task.status === 'pending'} />)}
				</ul>
			)}
			{commands.length > 0 && (
				<div className="pd-goal-actions">
					{commands.map(({ name, label }) => (
						<button key={name} type="button" onClick={() => void actions.run(name)} disabled={!actions.enabled}>{t(label)}</button>
					))}
				</div>
			)}
		</section>
	);
}

interface GoalActions {
	available: ReadonlySet<string>;
	enabled: boolean;
	run(name: GoalCommandName): Promise<void>;
}

interface OtherWorkspaceGoals {
	cwd: string;
	name: string;
	goals: UiGoalRecord[];
}

function openGoalsFor(snapshot: UiGoalSnapshot | null) {
	return snapshot?.available ? snapshot.goals.filter(goal => goal.status !== 'complete') : [];
}

function useOtherWorkspaceGoals(bridge: AgentBridge, cwd: string, visible: boolean) {
	const workspaces = useChatStore(s => s.workspaces);
	const [others, setOthers] = useState<OtherWorkspaceGoals[]>([]);
	useEffect(() => {
		setOthers([]);
		if (!visible) return;
		let active = true;
		const paths = workspaces.filter(path => path !== cwd);
		const pending = new Map<string, number>();
		const results = new Map<string, OtherWorkspaceGoals>();
		const load = async (path: string) => {
			const ticket = (pending.get(path) ?? 0) + 1;
			pending.set(path, ticket);
			const other = await bridge.getGoalSnapshot(path).catch(() => null);
			if (!active || pending.get(path) !== ticket) return;
			const goals = openGoalsFor(other);
			if (goals.length) results.set(path, { cwd: path, name: path.split(/[\\/]/).filter(Boolean).pop() ?? path, goals });
			else results.delete(path);
			setOthers(paths.flatMap(key => results.get(key) ?? []));
		};
		// Keep the initial scan sequential. A later event only rereads the affected workspace.
		void (async () => {
			for (const path of paths) {
				if (!active) return;
				if (!pending.has(path)) await load(path);
			}
		})();
		const unsubscribe = bridge.onGoalChanged?.(path => { if (paths.includes(path)) void load(path); });
		return () => { active = false; unsubscribe?.(); };
	}, [visible, bridge, cwd, workspaces]);
	return others;
}

export function GoalBeacon() {
	const bridge = useChatStore(s => s.bridge);
	const cwd = useChatStore(s => s.cwd);
	const sessionId = useChatStore(s => s.sessionId);
	if (!bridge || typeof bridge.getGoalSnapshot !== 'function' || !cwd) return null;
	// Never carry the previous session's controls into a new session while its requests are pending.
	return <WorkspaceGoals key={JSON.stringify([cwd, sessionId])} bridge={bridge} cwd={cwd} sessionId={sessionId} />;
}

function WorkspaceGoals({ bridge, cwd, sessionId }: { bridge: AgentBridge; cwd: string; sessionId: string | null }) {
	const { t } = useT();
	const store = useChatStoreInstance();
	const idle = useChatStore(s => s.status === 'idle' && !s.navigationPending && !s.sessionLoading);
	const [snapshot, setSnapshot] = useState<UiGoalSnapshot | null>(null);
	const [expanded, setExpanded] = useState(false);
	const [availableCommands, setAvailableCommands] = useState<Set<string>>(new Set());
	const [actionPending, setActionPending] = useState(false);
	const refreshTimer = useRef<number | undefined>(undefined);
	const refresh = useRef<(() => Promise<void>) | null>(null);
	const openGoals = openGoalsFor(snapshot);
	const otherWorkspaces = useOtherWorkspaceGoals(bridge, cwd, expanded && openGoals.length > 0);

	// Watcher broadcasts and command fallbacks must use the same request order.
	useEffect(() => {
		let reload = 0;
		const load = async () => {
			const ticket = ++reload;
			const next = await bridge.getGoalSnapshot(cwd).catch(() => null);
			if (refresh.current === load && ticket === reload) setSnapshot(next);
		};
		refresh.current = load;
		setSnapshot(null);
		setActionPending(false);
		void load();
		const unsubscribe = bridge.onGoalChanged?.(changed => { if (changed === cwd) void load(); });
		return () => {
			refresh.current = null;
			unsubscribe?.();
			window.clearTimeout(refreshTimer.current);
		};
	}, [bridge, cwd]);

	useEffect(() => {
		setAvailableCommands(new Set());
		if (!expanded || !sessionId || typeof bridge.listSlashCommands !== 'function') return;
		let active = true;
		void bridge.listSlashCommands().then(commands => {
			if (active) setAvailableCommands(new Set(commands.filter(command => command.source === 'extension').map(command => command.name)));
		}).catch(() => { /* plugin unavailable */ });
		return () => { active = false; };
	}, [expanded, bridge, sessionId, cwd]);

	const runCommand = useCallback(async (name: GoalCommandName) => {
		const current = store.getState();
		const load = refresh.current;
		if (!load || !sessionId || actionPending || !availableCommands.has(name) || current.bridge !== bridge
			|| current.cwd !== cwd || current.sessionId !== sessionId || current.status !== 'idle'
			|| current.navigationPending || current.sessionLoading) return;
		setActionPending(true);
		try {
			await bridge.executeSlashCommand({ cwd, sessionId, name, control: true });
			if (refresh.current !== load) return;
			window.clearTimeout(refreshTimer.current);
			refreshTimer.current = window.setTimeout(() => void load(), 1200);
		} catch (error) {
			if (refresh.current !== load) return;
			operationFeedback.show({ id: `goal-command:${name}`, kind: 'error', title: t('goal.actionFailed'), detail: error instanceof Error ? error.message : String(error) });
		} finally {
			if (refresh.current === load) setActionPending(false);
		}
	}, [actionPending, availableCommands, bridge, cwd, sessionId, store, t]);

	if (!snapshot || openGoals.length === 0) return null;
	const activeCount = openGoals.filter((goal) => goal.status === 'active').length;
	const headline = openGoals[0];
	const totalTasks = taskTotal(headline);
	const actions: GoalActions = {
		available: availableCommands,
		enabled: Boolean(sessionId) && idle && !actionPending,
		run: runCommand,
	};

	return (
		<div className={`pd-goal-beacon${expanded ? ' is-expanded' : ''}`} data-goal-count={openGoals.length}>
			<button type="button" className="pd-goal-strip" onClick={() => setExpanded(!expanded)} aria-expanded={expanded} aria-label={t(expanded ? 'goal.collapse' : 'goal.expand')}>
				<GoalRing goal={headline} />
				<span className="pd-goal-strip-title">{t('goal.title')}</span>
				{openGoals.length > 1 && <span className="pd-goal-count">{openGoals.length}</span>}
				<span className="pd-goal-strip-objective" title={headline.objective}>{headline.objective}</span>
				{activeCount > 1 && <span className="pd-goal-strip-meta">{t('goal.activeCount', { count: String(activeCount) })}</span>}
				{headline.autoContinue && <span className="pd-goal-strip-meta"><Icon name="refresh" width="11" height="11" />{t('goal.autoContinue')}</span>}
				{totalTasks > 0 && <span className="pd-goal-strip-tasks">{t('goal.tasksProgress', { done: String(headline.completedTasks), total: String(totalTasks) })}</span>}
				<GoalStatusPill status={headline.status} />
				<Icon name={expanded ? 'chevronDown' : 'chevronUp'} width="13" height="13" className="pd-goal-chevron" />
			</button>
			{expanded && (
				<div className="pd-goal-panel">
					{openGoals.map((goal) => <GoalCard key={goal.id} goal={goal} actions={actions} />)}
					{snapshot.recentEvents.length > 0 && (
						<section className="pd-goal-activity">
							<h4>{t('goal.recentActivity')}</h4>
							<ul>
								{snapshot.recentEvents.slice(0, 8).map((event, index) => (
									<li key={`${event.type}-${event.at ?? index}-${index}`}><span className="pd-goal-activity-type" title={event.type}>{humanizeEventType(event.type)}</span>{event.at ? <time>{formatEventTime(event.at)}</time> : null}</li>
								))}
							</ul>
						</section>
					)}
					{otherWorkspaces.length > 0 && (
						<section className="pd-goal-other-workspaces">
							<h4>{t('goal.otherProjects')}</h4>
							{otherWorkspaces.map((workspace) => (
								<div key={workspace.cwd} className="pd-goal-other-workspace">
									<span className="pd-goal-other-name" title={workspace.cwd}>{workspace.name}</span>
									<ul>
										{workspace.goals.slice(0, 5).map((goal) => (
											<li key={goal.id} data-goal-status={goal.status}>
												<GoalRing goal={goal} />
												<span className="pd-goal-strip-objective" title={goal.objective}>{goal.objective}</span>
												<GoalStatusPill status={goal.status} />
											</li>
										))}
									</ul>
								</div>
							))}
						</section>
					)}
				</div>
			)}
		</div>
	);
}
