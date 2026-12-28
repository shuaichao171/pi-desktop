import { BrowserWindow, Notification } from 'electron';
import type { AgentEventEnvelope, UiConversationRun, UiExtensionDialogRequest } from '@pidesktop/shared';
import { getAppLocale } from './appLocale';
import { readDesktopSettings } from './desktopSettings';

export interface DesktopNotifierOptions {
	settingsPath: () => string;
	getMainWindow: () => BrowserWindow | null;
	/** Brings the conversation back on click (window is shown and focused first). */
	revealSession: (sessionPath: string, cwd: string | undefined, owner: BrowserWindow | null) => void;
}

/**
 * OS notifications (4.1): fire only while the window is unfocused or hidden,
 * covering foreground turn completion/failure, approvals or questions the run
 * waits on, and finished automation runs.
 * Windows Focus Assist / system do-not-disturb suppress toasts natively.
 */
export function createDesktopNotifier(options: DesktopNotifierOptions) {
	let turn: { sessionPath: string | null; status?: UiConversationRun['status']; error?: string } | null = null;
	const notifiedRequests = new Set<string>();

	const english = (): boolean => getAppLocale() === 'en-US';

	const windowActive = (win = options.getMainWindow()): boolean => {
		return !!win && !win.isDestroyed() && win.isVisible() && win.isFocused();
	};

	const notify = (title: string, body: string, sessionPath: string | null, cwd?: string, owner = options.getMainWindow()): void => {
		try {
			if (!readDesktopSettings(options.settingsPath()).notificationsEnabled) return;
			if (!Notification.isSupported()) return;
			const notification = new Notification({ title, body: body.slice(0, 200), silent: false });
			notification.on('click', () => {
				if (owner?.isDestroyed()) return;
				if (owner?.isMinimized()) owner.restore();
				owner?.show();
				owner?.focus();
				if (sessionPath) options.revealSession(sessionPath, cwd, owner);
			});
			notification.show();
		} catch (error) {
			console.error('Desktop notification failed:', error);
		}
	};

	return {
		/** Tracks foreground turns via the active session's status events. */
		handleAgentEvent(envelope: AgentEventEnvelope, activeSessionPath: string | null, cwd?: string): void {
			const event = envelope.event;
			if (event.type === 'reset' || activeSessionPath !== turn?.sessionPath) turn = null;
			if (event.type === 'status' && event.status === 'busy') {
				turn = { sessionPath: activeSessionPath };
				return;
			}
			if (!turn) return;
			if (event.type === 'assistant-end' && event.errorMessage) {
				turn.error = event.errorMessage;
			} else if (event.type === 'run') {
				// A run may finish without an assistant message. The final idle
				// status only indicates that the agent can accept input again.
				turn.status = event.run.status;
				if (turn.status === 'running') delete turn.error;
			} else if (event.type === 'error' && turn.status === 'failed') {
				turn.error ??= event.message;
			} else if (event.type === 'status' && (event.status === 'idle' || event.status === 'error')) {
				const { status, error } = turn;
				turn = null;
				if (status === 'cancelled' || windowActive()) return;
				if (event.status === 'error' || error || status === 'failed' || status === 'interrupted') {
					const fallback = status === 'interrupted'
						? (english() ? 'Task interrupted' : '任务中断')
						: (english() ? 'Unknown error' : '未知错误');
					notify(english() ? 'Task failed · Pi Desktop' : '任务失败 · Pi Desktop', error ?? event.message ?? fallback, activeSessionPath, cwd);
				} else {
					notify(english() ? 'Task finished · Pi Desktop' : '任务完成 · Pi Desktop', english() ? 'Task finished' : '任务已完成', activeSessionPath, cwd);
				}
			}
		},
		/**
		 * A run blocked on an approval or question stalls silently while the
		 * window is in the background (ZCode taskNotificationOrchestrator). Each
		 * request notifies at most once; plain notices never notify.
		 */
		handleInputRequest(request: UiExtensionDialogRequest, sessionPath: string | null, cwd?: string, owner = options.getMainWindow()): void {
			if (request.kind === 'notify' || notifiedRequests.has(request.id) || windowActive(owner)) return;
			notifiedRequests.add(request.id);
			if (notifiedRequests.size > 200) notifiedRequests.delete(notifiedRequests.values().next().value!);
			const approval = request.kind === 'confirm' && request.approval;
			const title = approval
				? (english() ? 'Approval needed · Pi Desktop' : '需要你的确认 · Pi Desktop')
				: (english() ? 'Input needed · Pi Desktop' : '需要你的回答 · Pi Desktop');
			const body = [request.title, request.message].filter((part): part is string => Boolean(part?.trim())).join(' — ');
			const target = request.scope ?? { sessionPath, cwd };
			notify(title, body || (english() ? 'The task is waiting for you.' : '任务正在等待你的操作。'), target.sessionPath, target.cwd, owner);
		},
		/** Notifies about finished automation runs (cancelled runs stay silent). */
		handleAutomationRun(entry: { status: string; summary: string; error: string | null; sessionPath: string | null }, taskName: string, cwd?: string): void {
			if (entry.status !== 'succeeded' && entry.status !== 'failed') return;
			if (windowActive()) return;
			if (entry.status === 'failed') {
				notify(english() ? `Automation failed: ${taskName}` : `自动化任务失败：${taskName}`, entry.error ?? '', entry.sessionPath, cwd);
			} else {
				notify(english() ? `Automation finished: ${taskName}` : `自动化任务完成：${taskName}`, entry.summary ?? '', entry.sessionPath, cwd);
			}
		},
	};
}
