import { useEffect, useRef, useState } from 'react';
import type { WorkspaceGitPushTarget } from '@pidesktop/shared';
import type { CommitScope, WorkbenchFeaturesBridge, WorkspaceCommitPreview } from '@pidesktop/shared/workbenchFeatures';
import { useT } from '../i18n';
import { useChatStore } from '../store';
import { Icon } from './Icons';

function errorText(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

/** Preview, generated message, and final commit share the same scoped tree. */
export function ChatCommitDialog({ onClose }: { onClose(): void }) {
	const { t } = useT();
	const cwd = useChatStore(state => state.cwd), bridge = useChatStore(state => state.bridge);
	const api = bridge as (typeof bridge & WorkbenchFeaturesBridge);
	const [preview, setPreview] = useState<WorkspaceCommitPreview | null>(null);
	const [pushTarget, setPushTarget] = useState<WorkspaceGitPushTarget | null>(null);
	const [pushTargetLoading, setPushTargetLoading] = useState(false);
	const [pushTargetError, setPushTargetError] = useState<string | null>(null);
	const [scope, setScope] = useState<CommitScope>('all');
	const [revision, setRevision] = useState(0);
	const [branches, setBranches] = useState<string[]>([]);
	const actionLock = useRef(false);
	const generatedMessage = useRef(false);
	const generation = useRef(0), closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const [loading, setLoading] = useState(true);
	const [working, setWorking] = useState<'generate' | 'commit' | 'push' | 'branch' | null>(null);
	const [activeAction, setActiveAction] = useState<'commit' | 'commit-and-push' | 'push'>('commit');
	const [done, setDone] = useState(false);
	const [committedHash, setCommittedHash] = useState<string | null>(null);
	const [message, setMessage] = useState('');
	const [notice, setNotice] = useState<{ tone: 'error' | 'info' | 'warning'; text: string } | null>(null);
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const dialogRef = useRef<HTMLElement | null>(null);
	const busy = working !== null;
	const canCommit = !busy && !done && !loading && !committedHash && Boolean(preview?.files.length);
	const canPush = !busy && !done && !loading && !pushTargetLoading && Boolean(preview?.branch && pushTarget) && typeof api?.syncWorkspaceGit === 'function';
	const pushHead = committedHash ?? preview?.head;
	const newFileCount = preview?.files.filter(file => file.status.trim() === 'A').length ?? 0;
	const binaryFileCount = preview?.files.filter(file => file.binary).length ?? 0;
	const shortcut = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) ? '⌘↵' : 'Ctrl+↵';

	useEffect(() => {
		if (typeof document === 'undefined') return;
		const trigger = document.activeElement;
		textareaRef.current?.focus();
		return () => { if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus(); };
	}, []);

	useEffect(() => {
		let alive = true;
		generation.current++; actionLock.current = false;
		if (generatedMessage.current) { setMessage(''); generatedMessage.current = false; }
		setWorking(null); setDone(false); setCommittedHash(null);
		if (closeTimer.current) clearTimeout(closeTimer.current);
		setLoading(true); setPreview(null); setNotice(null); setPushTarget(null); setPushTargetError(null); setPushTargetLoading(false);
		if (api) void api.getWorkspaceCommitPreview({ cwd, scope }).then(async snapshot => {
			if (!alive) return;
			setPreview(snapshot); setLoading(false);
			if (!snapshot.branch) return;
			if (typeof api.getWorkspaceGitPushTarget !== 'function' || typeof api.syncWorkspaceGit !== 'function') { setPushTargetError(t('chat.pushUnavailable')); return; }
			setPushTargetLoading(true);
			try {
				const target = await api.getWorkspaceGitPushTarget(snapshot.cwd, snapshot.branch);
				if (alive) setPushTarget(target);
			} catch (cause) {
				if (alive) setPushTargetError(errorText(cause));
			} finally { if (alive) setPushTargetLoading(false); }
		}).catch((cause: unknown) => {
			if (alive) { setLoading(false); setNotice({ tone: 'error', text: errorText(cause) }); }
		});
		else { setLoading(false); setNotice({ tone: 'error', text: t('chat.commitNoRepo') }); }
		return () => { alive = false; generation.current++; if (closeTimer.current) clearTimeout(closeTimer.current); };
	}, [api, cwd, scope, revision]);

	useEffect(() => {
		if (busy) dialogRef.current?.focus();
	}, [busy]);

	useEffect(() => {
		let alive = true;
		setBranches([]);
		if (typeof api?.getWorkspaceBranches === 'function') void api.getWorkspaceBranches().then(result => {
			if (alive) setBranches(result.branches);
		}).catch(() => { /* The preview still supplies the current branch. */ });
		return () => { alive = false; };
	}, [api, cwd, revision]);

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.target instanceof Element && event.target.closest('.pd-extension-request')) return;
			if (event.key === 'Escape' && !busy && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); onClose(); }
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [busy, onClose]);

	function isCurrent(token: number) {
		return token === generation.current && useChatStore.getState().cwd === cwd && useChatStore.getState().bridge === bridge;
	}

	async function switchBranch(branch: string) {
		if (!api || busy || done || actionLock.current || branch === preview?.branch) return;
		const token = generation.current;
		actionLock.current = true; setWorking('branch'); setNotice(null);
		try {
			const result = await api.checkoutWorkspaceBranch(branch);
			if (!isCurrent(token)) return;
			if (!result.ok) { setNotice({ tone: 'error', text: result.issue.message }); return; }
			setPreview(null); setLoading(true); setRevision(value => value + 1);
		} catch (cause) {
			if (isCurrent(token)) setNotice({ tone: 'error', text: errorText(cause) });
		} finally {
			if (isCurrent(token)) { actionLock.current = false; setWorking(null); }
		}
	}

	async function submit(withPush = false) {
		if (!api || !canCommit || !preview || actionLock.current) return;
		if (withPush && !canPush) return;
		const token = generation.current;
		actionLock.current = true;
		setActiveAction(withPush ? 'commit-and-push' : 'commit'); setNotice(null);
		let commitMessage = message.trim();
		try {
			if (!commitMessage) {
				setWorking('generate');
				try {
					commitMessage = (await api.generateCommitMessage(preview.context)).trim();
					if (!isCurrent(token)) return;
					if (!commitMessage) throw new Error(t('chat.commitGeneratedEmpty'));
					generatedMessage.current = true;
					setMessage(commitMessage);
				} catch (cause) {
					if (isCurrent(token)) setNotice({ tone: 'error', text: t('chat.commitGenerateFailed', { message: errorText(cause) }) });
					return;
				}
			}
			setWorking('commit');
			const hash = await api.commitWorkspacePreview({ id: preview.id, message: commitMessage });
			if (!isCurrent(token)) return;
			// A failed push must never reuse an already consumed commit preview.
			setCommittedHash(hash);
			if (withPush) {
				setWorking('push'); setNotice({ tone: 'info', text: t('chat.commitPushing', { hash }) });
				try {
					const result = await api.syncWorkspaceGit('push', { cwd: preview.cwd, branch: preview.branch!, head: hash, target: pushTarget! });
					if (!isCurrent(token)) return;
					if (result?.upstreamWarning) {
						setDone(true);
						setNotice({ tone: 'warning', text: t('chat.commitPushUpstreamWarning', { hash, message: result.upstreamWarning }) });
						return;
					}
				}
				catch (cause) {
					if (isCurrent(token)) setNotice({ tone: 'error', text: t('chat.commitPushFailedAfter', { hash, message: errorText(cause) }) });
					return;
				}
				if (!isCurrent(token)) return;
			}
			setNotice({ tone: 'info', text: t(withPush ? 'chat.commitPushDone' : 'chat.commitDone', { hash }) });
			setDone(true);
			closeTimer.current = setTimeout(() => { if (isCurrent(token)) onClose(); }, 1400);
		} catch (cause) {
			if (isCurrent(token)) setNotice({ tone: 'error', text: t('chat.commitFailed', { message: errorText(cause) }) });
		} finally {
			if (isCurrent(token)) { actionLock.current = false; setWorking(null); }
		}
	}

	async function pushOnly() {
		if (!api || !canPush || !preview?.branch || !pushHead || !pushTarget || actionLock.current) return;
		const token = generation.current;
		actionLock.current = true;
		setActiveAction('push'); setWorking('push'); setNotice(null);
		try {
			// The snapshot remains the retry target even if a terminal changes HEAD.
			const result = await api.syncWorkspaceGit('push', { cwd: preview.cwd, branch: preview.branch, head: pushHead, target: pushTarget });
			if (!isCurrent(token)) return;
			if (result?.upstreamWarning) {
				setDone(true);
				setNotice({ tone: 'warning', text: committedHash
					? t('chat.commitPushUpstreamWarning', { hash: committedHash, message: result.upstreamWarning })
					: t('chat.pushUpstreamWarning', { message: result.upstreamWarning }) });
				return;
			}
			setNotice({ tone: 'info', text: committedHash ? t('chat.commitPushDone', { hash: committedHash }) : t('chat.pushDone') });
			setDone(true);
			closeTimer.current = setTimeout(() => { if (isCurrent(token)) onClose(); }, 1400);
		} catch (cause) {
			if (isCurrent(token)) setNotice({ tone: 'error', text: t('chat.pushFailed', { message: errorText(cause) }) });
		} finally {
			if (isCurrent(token)) { actionLock.current = false; setWorking(null); }
		}
	}

	const progressLabel = working === 'generate' ? t('chat.commitGenerating') : working === 'push' ? t('chat.pushing') : t('chat.commitSubmitting');
	return (
		<div className="pd-commit-backdrop" onClick={() => { if (!busy) onClose(); }}>
			<section ref={dialogRef} className="pd-commit-dialog" role="dialog" aria-modal="true" aria-label={t('chat.commitTitle')} aria-busy={busy || loading} tabIndex={-1}
				onClick={event => event.stopPropagation()}
				onKeyDown={event => {
					if (event.nativeEvent.isComposing) return;
					if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void submit(); }
					if (event.key === 'Tab') {
						const controls = [...(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary') ?? [])].filter(control => control.getClientRects().length > 0);
						const next = event.shiftKey ? controls.at(-1) : controls[0];
						if (!controls.length || document.activeElement === dialogRef.current || document.activeElement === (event.shiftKey ? controls[0] : controls.at(-1))) { event.preventDefault(); next?.focus(); }
					}
				}}>
				<header className="pd-commit-header">
					<label className="pd-commit-branch-picker">
						<Icon name="gitBranch" width="16" height="16" />
						<select className="pd-commit-branch" aria-label={t('chat.commitBranchLabel')} value={preview?.branch ?? ''} disabled={busy || done || loading || Boolean(committedHash) || typeof api?.checkoutWorkspaceBranch !== 'function'} onChange={event => { void switchBranch(event.target.value); }}>
							<option value={preview?.branch ?? ''}>{preview?.branch || (loading ? '…' : 'HEAD')}</option>
							{branches.filter(branch => branch !== preview?.branch).map(branch => <option key={branch} value={branch}>{branch}</option>)}
						</select>
					</label>
				</header>
				<textarea id="pd-commit-message" ref={textareaRef} value={message} disabled={busy || done || Boolean(committedHash)} rows={3} maxLength={4000}
					aria-label={t('chat.commitMessageLabel')} placeholder={t('chat.commitPlaceholder')} onChange={event => { generatedMessage.current = false; setMessage(event.target.value); }} />
				<div className="pd-commit-scope-row">
					<label className="pd-commit-include-unstaged"><input type="checkbox" checked={scope === 'all'} disabled={busy || done || loading || Boolean(committedHash)} onChange={event => { setLoading(true); setPreview(null); setScope(event.target.checked ? 'all' : 'stagedOnly'); }} />{t('chat.commitIncludeUnstaged')}</label>
					{preview && <span className="pd-commit-diff" title={t('chat.commitFilesCount', { count: String(preview.files.length) })} aria-label={t('chat.commitDiffStats', { additions: String(preview.additions ?? 0), deletions: String(preview.deletions ?? 0) })}>
						<span className="pd-commit-diff-additions">+{preview.additions ?? 0}</span><span className="pd-commit-diff-deletions">-{preview.deletions ?? 0}</span>
					</span>}
				</div>
				{preview && preview.files.length > 0 && <details className="pd-commit-files">
					<summary>
						<span>{t('chat.commitFilesCount', { count: preview.files.length })}</span>
						{newFileCount > 0 && <span className="pd-commit-file-new">{t('chat.commitNewFilesCount', { count: newFileCount })}</span>}
						{binaryFileCount > 0 && <span className="pd-commit-file-binary">{t('chat.commitBinaryFilesCount', { count: binaryFileCount })}</span>}
					</summary>
					<ul>{preview.files.map(file => {
						const status = file.status.trim();
						const label = status === 'A' ? t('chat.commitFileNew') : status === 'D' ? t('chat.commitFileDeleted') : status === 'M' ? t('chat.commitFileModified') : status === 'T' ? t('chat.commitFileTypeChanged') : status;
						return <li key={file.path} data-file-status={status}>
							<span className="pd-commit-file-path" title={file.path}>{file.path}</span>
							<span className="pd-commit-file-status">{label}</span>
							{file.binary && <span className="pd-commit-file-binary">{t('chat.commitFileBinary')}</span>}
						</li>;
					})}</ul>
				</details>}
				{pushTarget && <div className="pd-commit-push-target" aria-label={t('chat.pushTarget')}>
					<span>{t('chat.pushTarget')} · {pushTarget.remote}</span>
					<span className="pd-commit-push-target-url">{pushTarget.url}</span>
					<span className="pd-commit-push-target-ref">{pushTarget.ref}</span>
				</div>}
				{pushTargetLoading && <p className="pd-commit-status" role="status">{t('chat.pushTargetLoading')}</p>}
				{pushTargetError && <div className="pd-commit-status pd-commit-warning" role="alert">
					<span>{t('chat.pushTargetUnavailable', { message: pushTargetError })}</span>
					{!done && <button type="button" className="pd-commit-refresh" disabled={busy || loading} onClick={() => { setLoading(true); setPreview(null); setRevision(value => value + 1); }}>{t('chat.commitRefresh')}</button>}
				</div>}
				{loading && <p className="pd-commit-status" role="status">{t('chat.commitLoading')}</p>}
				{working === 'branch' && <p className="pd-commit-status" role="status">{t('composer.branchSwitching')}</p>}
				{!loading && preview && !preview.files.length && !notice && <p className="pd-commit-status" role="status">{t('chat.commitEmpty')}</p>}
				{notice && <div className={`pd-commit-status ${notice.tone === 'warning' ? 'pd-commit-warning pd-commit-pushed-warning' : notice.tone === 'error' ? 'pd-commit-warning' : 'pd-commit-ok'}`} role={notice.tone === 'info' ? 'status' : 'alert'}>
					<span>{notice.text}</span>
					{notice.tone === 'error' && <button type="button" className="pd-commit-refresh" disabled={busy || loading} onClick={() => { setLoading(true); setPreview(null); setRevision(value => value + 1); }}>{t('chat.commitRefresh')}</button>}
					{notice.tone === 'warning' && <button type="button" className="pd-commit-close" onClick={onClose}>{t('chat.commitClose')}</button>}
				</div>}
				<footer className="pd-commit-actions">
					<button type="button" className="pd-commit-action is-primary" data-action="commit" disabled={!canCommit} onClick={() => { void submit(); }}>
						<Icon name="gitCommit" /><span>{working && working !== 'branch' && activeAction === 'commit' ? progressLabel : t('chat.commitSubmit')}</span><kbd>{shortcut}</kbd>
					</button>
					<button type="button" className="pd-commit-action" data-action="commit-and-push" disabled={!canCommit || !canPush} onClick={() => { void submit(true); }}>
						<PushIcon /><span>{working && working !== 'branch' && activeAction === 'commit-and-push' ? progressLabel : t('chat.commitAndPush')}</span>
					</button>
					<button type="button" className="pd-commit-action" data-action="push" disabled={!canPush || !pushHead} onClick={() => { void pushOnly(); }}>
						<PushIcon /><span>{working && working !== 'branch' && activeAction === 'push' ? progressLabel : t('chat.pushOnly')}</span>
					</button>
				</footer>
			</section>
		</div>
	);
}

function PushIcon() {
	return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 17a4 4 0 0 1-.5-8A6.5 6.5 0 0 1 18 7.5a4.5 4.5 0 0 1 .5 9M12 20V10m-4 4 4-4 4 4" /></svg>;
}
