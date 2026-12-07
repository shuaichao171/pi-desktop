import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { UiBackgroundTask, UiBackgroundTaskStatus } from '@pidesktop/shared';
import {
	backgroundTaskCommandPreview,
	backgroundTaskDisplayName,
	classifyBackgroundTaskStatus,
	dismissSettledBackgroundTasks,
	EMPTY_BACKGROUND_TASK_VISIBILITY,
	formatBackgroundTaskDuration,
	reconcileVisibleBackgroundTasks,
	sameStringSet,
	summarizeBackgroundTasks,
	type BackgroundTaskVisibilityState,
} from '../backgroundTasksState';
import { useT, type Translate } from '../i18n';
import { operationNoticeTimeoutMs, useOperationNoticeTimeoutSeconds } from '../operationNoticeTimeout';
import { useChatStore } from '../store';
import { Icon } from './Icons';
import './summaryBackgroundTasks.css';

interface ScopedVisibility extends Pick<BackgroundTaskVisibilityState, 'trackedIds' | 'dismissedIds'> {
	scope: string;
}

function StatusGlyph({ status }: { status: UiBackgroundTaskStatus }) {
	const icon = status === 'running' ? 'loader' : status === 'failed' ? 'close' : 'check';
	return (
		<span className="pd-summary-task-glyph" data-bg-state={status} aria-hidden="true">
			<Icon name={icon} width="13" height="13" />
		</span>
	);
}

function formatTaskStatus(task: UiBackgroundTask, t: Translate): string {
	const label = classifyBackgroundTaskStatus(task);
	switch (label.kind) {
		case 'running':
			return t('bgTasks.status.running');
		case 'completed':
			return t('bgTasks.status.completed');
		case 'completedOffline':
			return t('bgTasks.status.completedOffline');
		case 'failedSignal':
			return t('bgTasks.status.failedSignal', { signal: label.signal });
		case 'failedExitCode':
			return t('bgTasks.status.failedExitCode', { code: String(label.exitCode) });
		case 'failed':
			return t('bgTasks.status.failed');
	}
}

function formatSummaryText(summary: ReturnType<typeof summarizeBackgroundTasks>, t: Translate): string {
	if (summary.running > 0) {
		const finished = summary.completed + summary.failed;
		return finished > 0
			? t('bgTasks.summaryMixed', { running: String(summary.running), finished: String(finished) })
			: t('bgTasks.summaryRunning', { count: String(summary.running) });
	}
	if (summary.failed > 0 && summary.completed > 0) {
		return t('bgTasks.summaryCompletedFailed', { completed: String(summary.completed), failed: String(summary.failed) });
	}
	if (summary.failed > 0) return t('bgTasks.summaryFailed', { count: String(summary.failed) });
	return t('bgTasks.summaryCompleted', { count: String(summary.completed) });
}

/**
 * Background tasks section of the conversation summary. Lists this session's
 * running tasks (and the tasks observed while they ran) with live status,
 * elapsed time and stop actions, updates in place when each task settles, and
 * clears settled tasks after the user's notice timeout.
 */
export function SummaryBackgroundTasks() {
	const { t } = useT();
	const bridge = useChatStore((s) => s.bridge);
	const cwd = useChatStore((s) => s.cwd);
	const sessionId = useChatStore((s) => s.sessionId);
	const sessionPath = useChatStore((s) => s.sessionPath);
	const agentStatus = useChatStore((s) => s.status);
	const backgroundTasks = useChatStore((s) => s.backgroundTasks);
	const stopBackgroundTask = useChatStore((s) => s.stopBackgroundTask);

	const scope = `${cwd}\0${sessionPath ?? ''}\0${sessionId ?? ''}`;
	const detailIdPrefix = useId();
	const [visibility, setVisibility] = useState<ScopedVisibility>(() => ({
		scope,
		trackedIds: EMPTY_BACKGROUND_TASK_VISIBILITY.trackedIds,
		dismissedIds: EMPTY_BACKGROUND_TASK_VISIBILITY.dismissedIds,
	}));
	const [openIds, setOpenIds] = useState<ReadonlySet<string>>(() => new Set());
	const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set());
	const [hovered, setHovered] = useState(false);
	const [focused, setFocused] = useState(false);
	const [now, setNow] = useState(Date.now);
	const [timeoutSeconds] = useOperationNoticeTimeoutSeconds();
	const remainingRef = useRef<number | null>(null);
	const countdownKeyRef = useRef<string>('');

	const effectivePrev = visibility.scope === scope ? visibility : EMPTY_BACKGROUND_TASK_VISIBILITY;
	const reconciled = useMemo(
		() => reconcileVisibleBackgroundTasks(effectivePrev, backgroundTasks),
		[effectivePrev, backgroundTasks],
	);
	const visible = reconciled.visible;
	const summary = useMemo(() => summarizeBackgroundTasks(visible), [visible]);

	// Persist newly observed running/undelivered task IDs for this session visit so
	// settled tasks remain visible after delivery until dismissed or auto-cleared.
	useEffect(() => {
		setVisibility((current) => {
			const base = current.scope === scope ? current : EMPTY_BACKGROUND_TASK_VISIBILITY;
			const next = reconcileVisibleBackgroundTasks(base, backgroundTasks);
			if (
				current.scope === scope
				&& sameStringSet(current.trackedIds, next.trackedIds)
				&& sameStringSet(current.dismissedIds, next.dismissedIds)
			) {
				return current;
			}
			return { scope, trackedIds: next.trackedIds, dismissedIds: next.dismissedIds };
		});
	}, [scope, backgroundTasks]);

	// Clear per-task stopping flags once tasks leave the running state or scope changes.
	useEffect(() => {
		setStoppingIds((current) => {
			if (current.size === 0) return current;
			const runningIds = new Set(backgroundTasks.filter((task) => task.status === 'running').map((task) => task.taskId));
			const next = new Set([...current].filter((id) => runningIds.has(id)));
			return next.size === current.size ? current : next;
		});
	}, [scope, backgroundTasks]);

	// Fold open detail rows for tasks that are no longer listed.
	useEffect(() => {
		setOpenIds((current) => {
			if (current.size === 0) return current;
			const next = new Set([...current].filter((id) => visible.some((task) => task.taskId === id)));
			return next.size === current.size ? current : next;
		});
	}, [scope, visible]);

	// Live elapsed-time ticker while at least one visible task is still running.
	useEffect(() => {
		if (summary.running === 0) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [summary.running]);

	const dismissSettled = useCallback(() => {
		setVisibility((current) => {
			const base = current.scope === scope ? current : EMPTY_BACKGROUND_TASK_VISIBILITY;
			const next = dismissSettledBackgroundTasks(base, backgroundTasks);
			return { scope, trackedIds: next.trackedIds, dismissedIds: next.dismissedIds };
		});
	}, [scope, backgroundTasks]);

	const manualDetailOpen = openIds.size > 0;
	const holdCountdown = hovered || focused || manualDetailOpen;

	// Once every visible task has settled and been delivered, clear the completion
	// notice automatically following the user's notice timeout (pauses on hover/focus).
	const autoDismissMs = summary.allSettledAndDelivered
		? operationNoticeTimeoutMs(summary.failed > 0 ? 'error' : 'success', timeoutSeconds)
		: null;
	const countdownKey = summary.allSettledAndDelivered
		? `${scope}:${autoDismissMs}:${visible.map((task) => `${task.taskId}:${task.status}:${task.endedAt ?? ''}`).join(',')}`
		: '';

	useEffect(() => {
		if (!countdownKey || autoDismissMs === null) {
			countdownKeyRef.current = '';
			remainingRef.current = null;
			return;
		}
		if (countdownKeyRef.current !== countdownKey) {
			countdownKeyRef.current = countdownKey;
			remainingRef.current = autoDismissMs;
		}
		if (holdCountdown) return;
		const delay = remainingRef.current ?? autoDismissMs;
		const started = performance.now();
		const timer = window.setTimeout(() => {
			remainingRef.current = 0;
			dismissSettled();
		}, delay);
		return () => {
			window.clearTimeout(timer);
			remainingRef.current = Math.max(0, delay - (performance.now() - started));
		};
	}, [countdownKey, autoDismissMs, holdCountdown, dismissSettled]);

	if (visible.length === 0) return null;

	const canStop = typeof bridge?.stopBackgroundTask === 'function';
	const handleStop = async (taskId: string) => {
		if (!canStop || stoppingIds.has(taskId)) return;
		setStoppingIds((current) => new Set([...current, taskId]));
		try {
			const ok = await stopBackgroundTask(taskId);
			if (!ok) {
				setStoppingIds((current) => {
					const next = new Set(current);
					next.delete(taskId);
					return next;
				});
			}
		} catch {
			setStoppingIds((current) => {
				const next = new Set(current);
				next.delete(taskId);
				return next;
			});
		}
	};

	const toggleOpen = (taskId: string) => setOpenIds((current) => {
		const next = new Set(current);
		if (!next.delete(taskId)) next.add(taskId);
		return next;
	});

	const showAutoResumeHint = agentStatus === 'idle' && summary.running > 0;

	return (
		<>
			<hr className="pd-summary-divider" />
			<section
				className="pd-summary-section pd-summary-tasks"
				data-bg-state={summary.overallStatus}
				aria-label={t('bgTasks.label')}
				onMouseEnter={() => setHovered(true)}
				onMouseLeave={() => setHovered(false)}
				onFocusCapture={() => setFocused(true)}
				onBlurCapture={(event) => {
					if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
				}}
			>
				<div className="pd-summary-heading">
					<span className="pd-summary-tasks-title">
						<StatusGlyph status={summary.overallStatus} />
						<span>{t('bgTasks.title')}</span>
					</span>
					<span className="pd-summary-tasks-head-actions">
						<span className="pd-summary-badge" aria-live="polite">{formatSummaryText(summary, t)}</span>
						{summary.running === 0 && (
							<button
								type="button"
								className="pd-summary-icon-btn pd-summary-tasks-dismiss"
								aria-label={t('bgTasks.dismiss')}
								title={t('bgTasks.dismiss')}
								onClick={dismissSettled}
							>
								<Icon name="close" width="14" height="14" />
							</button>
						)}
					</span>
				</div>
				{showAutoResumeHint && <div className="pd-summary-tasks-hint">{t('bgTasks.autoResumeHint')}</div>}
				<ul className="pd-summary-tasks-list">
					{visible.map((task, index) => {
						const name = backgroundTaskDisplayName(task);
						const cmdPreview = backgroundTaskCommandPreview(task);
						const stopping = stoppingIds.has(task.taskId);
						const open = openIds.has(task.taskId);
						const detailId = `${detailIdPrefix}-${index}`;
						return (
							<li key={task.taskId} className="pd-summary-task" data-bg-state={task.status} data-task-id={task.taskId}>
								<div className="pd-summary-task-row">
									<button
										type="button"
										className="pd-summary-task-toggle"
										aria-expanded={open}
										aria-controls={open ? detailId : undefined}
										title={task.note ? `${task.note}\n${task.command}` : task.command}
										onClick={() => toggleOpen(task.taskId)}
									>
										<StatusGlyph status={task.status} />
										<span className="pd-summary-task-copy">
											<span className="pd-summary-task-name">{name}</span>
											{cmdPreview && <code className="pd-summary-task-cmd">{cmdPreview}</code>}
										</span>
									</button>
									<span className="pd-summary-task-side">
										<span className="pd-summary-task-pill" data-bg-state={task.status}>{formatTaskStatus(task, t)}</span>
										<span className="pd-summary-task-meta">
											<time className="pd-summary-task-duration">
												{formatBackgroundTaskDuration(task.startedAt, task.endedAt, now)}
											</time>
											{task.status === 'running' && canStop && (
												<button
													type="button"
													className="pd-summary-task-stop"
													disabled={stopping}
													onClick={() => void handleStop(task.taskId)}
												>
													<Icon name="square" width="10" height="10" />
													<span>{t(stopping ? 'bgTasks.stopping' : 'bgTasks.stop')}</span>
												</button>
											)}
										</span>
									</span>
								</div>
								{task.status !== 'running' && !task.delivered && (
									<div className="pd-summary-task-pending">{t('bgTasks.pendingDelivery')}</div>
								)}
								{open && (
									<div id={detailId} className="pd-summary-task-detail">
										<pre className="pd-summary-task-detail-cmd">{task.command}</pre>
										<div className="pd-summary-task-detail-meta">
											<span>{t('bgTasks.taskId')} <code>{task.taskId}</code></span>
											{task.status === 'running' && task.pid > 0 && <span>PID <code>{task.pid}</code></span>}
											{task.logFile && <span>{t('bgTasks.logFile')} <code>{task.logFile}</code></span>}
										</div>
									</div>
								)}
							</li>
						);
					})}
				</ul>
			</section>
		</>
	);
}
