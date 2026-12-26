import type { AgentBridge, WorkspaceGitPushTarget } from '@pidesktop/shared';
import type { CommitScope, GitDeliveryPreview, TaskWorktree, WorkbenchFeaturesBridge, WorkspaceCommitPreview } from '@pidesktop/shared/workbenchFeatures';
import { translate } from './i18n.ts';
import { operationFeedback } from './operationFeedback.ts';
import { useChatStore } from './store.ts';

type GitApi = AgentBridge & Partial<WorkbenchFeaturesBridge>;

const errorText = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);
const activeCommitKeys = new Set<string>();
let stateVersion = 0;
const stateListeners = new Set<() => void>();

/** What the user had entered when a background commit failed, until one succeeds. */
interface CommitDraft { message: string; scope: CommitScope }
const commitDrafts = new Map<string, CommitDraft>();
export const OPEN_COMMIT_DIALOG_EVENT = 'pd:open-commit-dialog';

/** Return to the project whose commit failed and open its dialog with the kept message. */
async function reopenCommitDialog(cwd: string): Promise<void> {
	if (useChatStore.getState().cwd !== cwd) await useChatStore.getState().switchWorkspace(cwd);
	if (useChatStore.getState().cwd !== cwd) return;
	window.dispatchEvent(new Event(OPEN_COMMIT_DIALOG_EVENT));
}

function emitState(): void {
	stateVersion += 1;
	for (const listener of stateListeners) listener();
}

function acquireLock(key: string): boolean {
	if (activeCommitKeys.has(key)) return false;
	activeCommitKeys.add(key);
	emitState();
	return true;
}

function releaseLock(key: string): void {
	if (activeCommitKeys.delete(key)) emitState();
}

export const gitTasks = {
	commitDraft: (cwd: string): Readonly<CommitDraft> | undefined => commitDrafts.get(cwd),
	/** Edits in the reopened dialog replace the kept text, so closing it does not bring the old one back. */
	updateCommitDraft(cwd: string, change: Partial<CommitDraft>) {
		const draft = commitDrafts.get(cwd);
		if (draft) commitDrafts.set(cwd, { ...draft, ...change });
	},
	getVersion: () => stateVersion,
	subscribe(listener: () => void) {
		stateListeners.add(listener);
		return () => { stateListeners.delete(listener); };
	},
	isCommitBusy: (cwd: string) => activeCommitKeys.has(`commit:${cwd}`),
	isPushBusy: (cwd: string, branch: string) => activeCommitKeys.has(`push:${cwd}:${branch}`),
	isDeliveryPushBusy: (cwd: string, branch: string, remote: string) => activeCommitKeys.has(`git-delivery-push:${cwd}:${branch}:${remote}`),
	isDraftPrBusy: (cwd: string, branch: string, remote: string) => activeCommitKeys.has(`git-delivery-pr:${cwd}:${branch}:${remote}`),
	isWorktreeBusy: (cwd: string, branch?: string) => branch
		? activeCommitKeys.has(`git-worktree:${cwd}:${branch}`)
		: [...activeCommitKeys].some((key) => key.startsWith(`git-worktree:${cwd}:`)),
};

function isBridgeAlive(api: unknown, initialStoreBridge: unknown): boolean {
	const current = useChatStore.getState().bridge;
	if (initialStoreBridge === null) return current === null;
	return current === api;
}

function isStalePreviewError(message: string): boolean {
	return /提交预览已过期|提交预览无效|工作区或暂存区已改变|工作区或提交范围无效|交付预览无效|分支、提交或远端已变化|工作区或推送预览已变化|推送预览无效|分支或提交已变化|推送远程地址或目标分支已变化|工作区已切换/.test(message);
}

async function runPushOnlyStep(options: {
	api: GitApi;
	noticeId: string;
	cwd: string;
	branch: string;
	head: string;
	target: WorkspaceGitPushTarget;
	committedHash?: string;
	initialStoreBridge?: unknown;
}): Promise<boolean> {
	const { api, noticeId, cwd, branch, head, target, committedHash } = options;
	const initialStoreBridge = options.initialStoreBridge !== undefined ? options.initialStoreBridge : useChatStore.getState().bridge;
	if (!isBridgeAlive(api, initialStoreBridge)) {
		operationFeedback.dismiss(noticeId);
		return false;
	}
	const lockKey = `push:${cwd}:${branch}`;
	if (!acquireLock(lockKey)) {
		// If a commit just succeeded under noticeId while another push for the same
		// branch is still in flight, never leave noticeId stuck on "committing…".
		if (committedHash) {
			operationFeedback.show({
				id: noticeId,
				kind: 'warning',
				title: translate('chat.commitDone', { hash: committedHash }),
				detail: translate('operation.gitPushing', { remote: target.remote }),
				action: {
					label: translate('operation.gitRetryPush'),
					run: () => runPushOnlyStep({ ...options, initialStoreBridge }),
				},
			});
		}
		return false;
	}
	operationFeedback.show({
		id: noticeId,
		kind: 'pending',
		title: translate('operation.gitPushing', { remote: target.remote }),
		detail: `${branch} → ${target.remote}`,
	});
	try {
		const result = await api.syncWorkspaceGit('push', { cwd, branch, head, target });
		if (!isBridgeAlive(api, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		if (result?.upstreamWarning) {
			operationFeedback.show({
				id: noticeId,
				kind: 'warning',
				title: committedHash
					? translate('chat.commitPushUpstreamWarning', { hash: committedHash, message: result.upstreamWarning })
					: translate('chat.pushUpstreamWarning', { message: result.upstreamWarning }),
			});
			return true;
		}
		operationFeedback.show({
			id: noticeId,
			kind: 'success',
			title: committedHash
				? translate('chat.commitPushDone', { hash: committedHash })
				: translate('chat.pushDone'),
		});
		return true;
	} catch (cause) {
		if (!isBridgeAlive(api, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		const message = errorText(cause);
		operationFeedback.show({
			id: noticeId,
			kind: 'error',
			title: committedHash ? translate('chat.commitAndPush') : translate('chat.pushOnly'),
			detail: committedHash
				? translate('chat.commitPushFailedAfter', { hash: committedHash, message })
				: translate('chat.pushFailed', { message }),
			// A post-commit retry must only retry pushing the exact committed hash/target
			// and never consume or re-create a second commit; omit retry when the target itself went stale.
			...(!isStalePreviewError(message) ? {
				action: {
					label: translate('operation.gitRetryPush'),
					run: () => runPushOnlyStep({ ...options, initialStoreBridge }),
				},
			} : {}),
		});
		return false;
	} finally {
		releaseLock(lockKey);
	}
}

export async function runGitCommitInBackground(options: {
	api: GitApi;
	preview: WorkspaceCommitPreview;
	message: string;
	withPush: boolean;
	pushTarget?: WorkspaceGitPushTarget | null;
}): Promise<boolean> {
	const { api, preview, withPush, pushTarget } = options;
	if (!api.commitWorkspacePreview) return false;
	const initialStoreBridge = useChatStore.getState().bridge;
	if (!isBridgeAlive(api, initialStoreBridge)) return false;
	const lockKey = `commit:${preview.cwd}`;
	if (!acquireLock(lockKey)) return false;
	const noticeId = `git-commit:${preview.cwd}:${preview.id}`;
	let commitMessage = options.message.trim();
	let committedHash: string | null = null;
	try {
		if (!commitMessage) {
			operationFeedback.show({ id: noticeId, kind: 'pending', title: translate('operation.gitGenerating') });
			try {
				commitMessage = (await api.generateCommitMessage(preview.context)).trim();
				if (!commitMessage) throw new Error(translate('chat.commitGeneratedEmpty'));
			} catch (cause) {
				if (!isBridgeAlive(api, initialStoreBridge)) {
					operationFeedback.dismiss(noticeId);
					return false;
				}
				operationFeedback.show({
					id: noticeId,
					kind: 'error',
					title: translate('chat.commitTitle'),
					detail: translate('chat.commitGenerateFailed', { message: errorText(cause) }),
					retry: () => {
						if (!isBridgeAlive(api, initialStoreBridge)) {
							operationFeedback.dismiss(noticeId);
							return Promise.resolve(false);
						}
						return runGitCommitInBackground(options);
					},
				});
				return false;
			}
		}
		if (!isBridgeAlive(api, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		operationFeedback.show({ id: noticeId, kind: 'pending', title: translate('operation.gitCommitting') });
		committedHash = await api.commitWorkspacePreview({ id: preview.id, message: commitMessage });
		commitDrafts.delete(preview.cwd);
	} catch (cause) {
		if (!isBridgeAlive(api, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		const message = errorText(cause);
		// The dialog is already closed; this is the only copy of what the user wrote.
		commitDrafts.set(preview.cwd, { message: options.message, scope: preview.scope });
		operationFeedback.show({
			id: noticeId,
			kind: 'error',
			title: translate('chat.commitTitle'),
			detail: translate('chat.commitFailed', { message }),
			...(!isStalePreviewError(message) ? {
				retry: () => {
					if (!isBridgeAlive(api, initialStoreBridge)) {
						operationFeedback.dismiss(noticeId);
						return Promise.resolve(false);
					}
					return runGitCommitInBackground({ ...options, message: commitMessage });
				},
			} : {
				action: {
					label: translate('operation.gitReopenCommit'),
					run: async () => {
						if (isBridgeAlive(api, initialStoreBridge)) await reopenCommitDialog(preview.cwd);
						operationFeedback.dismiss(noticeId);
					},
				},
			}),
		});
		return false;
	} finally {
		releaseLock(lockKey);
	}

	if (!isBridgeAlive(api, initialStoreBridge)) {
		operationFeedback.dismiss(noticeId);
		return false;
	}
	if (withPush && preview.branch && pushTarget) {
		return runPushOnlyStep({
			api,
			noticeId,
			cwd: preview.cwd,
			branch: preview.branch,
			head: committedHash,
			target: pushTarget,
			committedHash,
			initialStoreBridge,
		});
	}
	operationFeedback.show({
		id: noticeId,
		kind: 'success',
		title: translate('chat.commitDone', { hash: committedHash }),
	});
	return true;
}

export async function runGitPushOnlyInBackground(options: {
	api: GitApi;
	cwd: string;
	branch: string;
	head: string;
	target: WorkspaceGitPushTarget;
	committedHash?: string;
}): Promise<boolean> {
	return runPushOnlyStep({
		...options,
		noticeId: `git-push:${options.cwd}:${options.branch}:${options.head.slice(0, 12)}`,
	});
}

export async function runDeliveryPushInBackground(options: {
	api: WorkbenchFeaturesBridge;
	delivery: GitDeliveryPreview;
	remote: string;
}): Promise<boolean> {
	const { api, delivery, remote } = options;
	const initialStoreBridge = useChatStore.getState().bridge;
	if (!isBridgeAlive(api, initialStoreBridge)) return false;
	const noticeId = `git-delivery-push:${delivery.cwd}:${delivery.branch}:${remote}`;
	if (!acquireLock(noticeId)) return false;
	operationFeedback.show({
		id: noticeId,
		kind: 'pending',
		title: translate('operation.gitPushing', { remote }),
		detail: `${delivery.branch} · ${delivery.head.slice(0, 12)}`,
	});
	try {
		const result = await api.pushWorkspaceBranch({ id: delivery.id, remote });
		if (!isBridgeAlive(api, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		operationFeedback.show({
			id: noticeId,
			kind: result?.upstreamWarning ? 'warning' : 'success',
			title: translate('gitFeatures.pushed', { commit: delivery.head.slice(0, 12), remote, branch: delivery.branch }),
			...(result?.upstreamWarning ? { detail: translate('chat.pushUpstreamWarning', { message: result.upstreamWarning }) } : {}),
		});
		return true;
	} catch (cause) {
		if (!isBridgeAlive(api, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		const message = errorText(cause);
		operationFeedback.show({
			id: noticeId,
			kind: 'error',
			title: translate('gitFeatures.push'),
			detail: message,
			...(!isStalePreviewError(message) ? {
				retry: () => {
					if (!isBridgeAlive(api, initialStoreBridge)) {
						operationFeedback.dismiss(noticeId);
						return Promise.resolve(false);
					}
					return runDeliveryPushInBackground(options);
				},
			} : {}),
		});
		return false;
	} finally {
		releaseLock(noticeId);
	}
}

export async function runDraftPrInBackground(options: {
	api: WorkbenchFeaturesBridge;
	delivery: GitDeliveryPreview;
	remote: string;
	base: string;
	title: string;
	body: string;
}): Promise<boolean> {
	const { api, delivery, remote, base, title, body } = options;
	const initialStoreBridge = useChatStore.getState().bridge;
	if (!isBridgeAlive(api, initialStoreBridge)) return false;
	const noticeId = `git-delivery-pr:${delivery.cwd}:${delivery.branch}:${remote}`;
	if (!acquireLock(noticeId)) return false;
	operationFeedback.show({
		id: noticeId,
		kind: 'pending',
		title: translate('operation.gitCreatingPr'),
		detail: title,
	});
	try {
		const result = await api.createWorkspaceDraftPr({ id: delivery.id, remote, base, title, body });
		if (!isBridgeAlive(api, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		operationFeedback.show({
			id: noticeId,
			kind: 'success',
			title: translate(result.existing ? 'gitFeatures.prExisting' : 'gitFeatures.prCreated'),
			detail: result.url,
			...(result.url ? {
				action: {
					label: translate('operation.gitOpenPr'),
					run: async () => { window.open(result.url, '_blank', 'noopener,noreferrer'); },
				},
			} : {}),
		});
		return true;
	} catch (cause) {
		if (!isBridgeAlive(api, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		const message = errorText(cause);
		operationFeedback.show({
			id: noticeId,
			kind: 'error',
			title: translate('gitFeatures.createPr'),
			detail: message,
			...(!isStalePreviewError(message) ? {
				retry: () => {
					if (!isBridgeAlive(api, initialStoreBridge)) {
						operationFeedback.dismiss(noticeId);
						return Promise.resolve(false);
					}
					return runDraftPrInBackground(options);
				},
			} : {}),
		});
		return false;
	} finally {
		releaseLock(noticeId);
	}
}

export async function openTaskWorktree(api: WorkbenchFeaturesBridge, bridge: AgentBridge, item: TaskWorktree): Promise<void> {
	if (useChatStore.getState().bridge !== bridge) return;
	await useChatStore.getState().switchWorkspace(item.cwd);
	if (useChatStore.getState().cwd !== item.cwd || useChatStore.getState().bridge !== bridge) return;
	if (item.sessionPath && !item.sessionMissing) {
		await useChatStore.getState().switchSession(item.sessionPath);
		return;
	}
	await useChatStore.getState().newSession({ cwd: item.cwd });
	if (useChatStore.getState().cwd !== item.cwd || useChatStore.getState().bridge !== bridge) return;
	const path = useChatStore.getState().sessionPath;
	if (!path) throw new Error(translate('gitFeatures.noSessionPath'));
	try {
		await api.bindTaskWorktree({ id: item.id, sessionPath: path });
	} catch (reason) {
		if (useChatStore.getState().cwd === item.cwd && useChatStore.getState().bridge === bridge) {
			useChatStore.setState({ error: translate('gitFeatures.bindFailed', { reason: String(reason) }) });
		}
		throw reason;
	}
}

export async function runCreateWorktreeInBackground(options: {
	api: WorkbenchFeaturesBridge;
	bridge: AgentBridge;
	cwd: string;
	ref: string;
	branch: string;
}): Promise<TaskWorktree | null> {
	const { api, bridge, cwd, ref, branch } = options;
	const initialStoreBridge = useChatStore.getState().bridge;
	if (!isBridgeAlive(bridge, initialStoreBridge)) return null;
	const noticeId = `git-worktree:${cwd}:${branch}`;
	if (!acquireLock(noticeId)) return null;
	operationFeedback.show({
		id: noticeId,
		kind: 'pending',
		title: translate('operation.gitCreatingWorktree', { branch }),
	});
	try {
		const item = await api.createTaskWorktree({ cwd, ref, branch });
		if (!isBridgeAlive(bridge, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return item;
		}
		let opening = false;
		const openCreatedTask = async () => {
			if (opening) return;
			if (!isBridgeAlive(bridge, initialStoreBridge)) {
				operationFeedback.dismiss(noticeId);
				return;
			}
			opening = true;
			try {
				await openTaskWorktree(api, bridge, item);
				operationFeedback.dismiss(noticeId);
			} catch (cause) {
				if (!isBridgeAlive(bridge, initialStoreBridge)) {
					operationFeedback.dismiss(noticeId);
					return;
				}
				operationFeedback.show({
					id: noticeId,
					kind: 'error',
					title: translate('operation.gitOpenTask'),
					detail: errorText(cause),
					action: {
						label: translate('operation.gitOpenTask'),
						run: openCreatedTask,
					},
				});
			} finally {
				opening = false;
			}
		};
		operationFeedback.show({
			id: noticeId,
			kind: 'success',
			title: translate('operation.gitWorktreeCreated', { branch: item.branch }),
			detail: item.cwd,
			action: {
				label: translate('operation.gitOpenTask'),
				run: openCreatedTask,
			},
		});
		return item;
	} catch (cause) {
		if (!isBridgeAlive(bridge, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return null;
		}
		const message = errorText(cause);
		operationFeedback.show({
			id: noticeId,
			kind: 'error',
			title: translate('gitFeatures.worktreeTask'),
			detail: message,
			...(!isStalePreviewError(message) ? {
				retry: () => {
					if (!isBridgeAlive(bridge, initialStoreBridge)) {
						operationFeedback.dismiss(noticeId);
						return Promise.resolve(null);
					}
					return runCreateWorktreeInBackground(options);
				},
			} : {}),
		});
		return null;
	} finally {
		releaseLock(noticeId);
	}
}
