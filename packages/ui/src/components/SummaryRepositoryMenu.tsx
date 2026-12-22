import { useEffect, useId, useRef, useState } from 'react';
import type { WorkspaceGitStatus } from '@pidesktop/shared';
import type { WorkbenchFeaturesBridge } from '@pidesktop/shared/workbenchFeatures';
import { useT } from '../i18n';
import { useChatStore } from '../store';
import { Icon, type IconName } from './Icons';
import { SidebarSubmenu } from './SidebarSubmenu';

export type SummaryRepositoryAction = 'commit' | 'push' | 'branch' | 'worktree' | 'changes' | 'terminal';

/** Hover keeps the summary visible while exposing the repository's actions beside it. */
export function SummaryRepositoryMenu({ cwd, label, gitStatus, onAction, canCommit, canOpenChanges, canOpenTerminal }: {
	cwd: string | null;
	label: string;
	gitStatus: WorkspaceGitStatus | null;
	onAction(action: SummaryRepositoryAction): void;
	canCommit: boolean;
	canOpenChanges: boolean;
	canOpenTerminal: boolean;
}) {
	const { t } = useT();
	const bridge = useChatStore(s => s.bridge);
	const features = bridge as (typeof bridge & Partial<WorkbenchFeaturesBridge>);
	const navigationPending = useChatStore(s => s.navigationPending);
	const trigger = useRef<HTMLButtonElement>(null);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const menuId = useId();
	const [open, setOpen] = useState(false);
	const [autoFocus, setAutoFocus] = useState(false);
	const [environment, setEnvironment] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const repository = Boolean(gitStatus?.isRepository);
	const ahead = repository ? gitStatus?.ahead ?? 0 : 0;
	const behind = repository ? gitStatus?.behind ?? 0 : 0;
	const sync = [
		ahead > 0 && t('chat.summary.ahead', { count: String(ahead) }),
		behind > 0 && t('chat.summary.behind', { count: String(behind) }),
	].filter(Boolean).join(' · ');
	function cancelClose() { if (timer.current) clearTimeout(timer.current); timer.current = null; }
	function close(restoreFocus = false) {
		cancelClose(); setOpen(false); setEnvironment(false); setError(null);
		if (restoreFocus) trigger.current?.focus();
	}
	function scheduleClose() { cancelClose(); timer.current = setTimeout(() => close(), 220); }
	function show(keyboard: boolean) {
		if (!cwd || navigationPending) return;
		cancelClose(); setAutoFocus(keyboard); setOpen(true);
	}
	function showEnvironment(next: boolean) {
		setEnvironment(next); setError(null);
		requestAnimationFrame(() => document.getElementById(menuId)?.querySelector<HTMLButtonElement>(`[data-summary-action="${next ? 'back' : 'environment'}"]`)?.focus());
	}
	useEffect(() => { close(); return cancelClose; }, [cwd, bridge]);
	// Moving focus to another summary section dismisses just the flyout.
	useEffect(() => {
		if (!open) return;
		const onFocus = (event: FocusEvent) => {
			const target = event.target as Node;
			if (!trigger.current?.contains(target) && !document.getElementById(menuId)?.contains(target)) close();
		};
		document.addEventListener('focusin', onFocus);
		document.addEventListener('pointerdown', onFocus, true);
		return () => { document.removeEventListener('focusin', onFocus); document.removeEventListener('pointerdown', onFocus, true); };
	}, [open, menuId]);
	function item(action: SummaryRepositoryAction, icon: IconName, text: string, disabled = false) {
		return <button type="button" role="menuitem" className="pd-menu-item" data-summary-action={action} disabled={disabled || navigationPending} onClick={() => { close(); onAction(action); }}>
			<Icon name={icon} width="15" height="15" /><span>{text}</span>
		</button>;
	}
	return <>
		<button ref={trigger} type="button" className="pd-summary-row pd-summary-repository-trigger" disabled={!cwd || navigationPending}
			aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} title={sync ? `${label}\n${sync}` : label}
			onPointerEnter={event => { if (event.pointerType !== 'touch') show(false); }} onPointerLeave={scheduleClose}
			onClick={() => show(true)} onKeyDown={event => {
				if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') { event.preventDefault(); event.stopPropagation(); show(true); }
			}}>
			<Icon name="gitBranch" width="15" height="15" /><span className="pd-summary-row-label">{label}</span>
			{sync && <small className="pd-summary-row-meta pd-summary-sync" aria-label={sync}>{[ahead > 0 && `↑${ahead}`, behind > 0 && `↓${behind}`].filter(Boolean).join(' ')}</small>}
			{cwd && gitStatus && !repository && <small className="pd-summary-row-meta">{t('chat.summary.notRepository')}</small>}
		</button>
		{open && trigger.current && <SidebarSubmenu anchor={trigger.current} side="left" id={menuId} label={t('chat.summary.repositoryActions')} autoFocus={autoFocus}
			className="pd-summary-actions-menu" onClose={close} onPointerEnter={cancelClose} onPointerLeave={scheduleClose}>
			{environment ? <>
				<button type="button" role="menuitem" className="pd-menu-item" data-summary-action="back" onClick={() => showEnvironment(false)}><Icon name="chevronLeft" width="15" height="15" /><span>{t('chat.summary.environment')}</span></button>
				<div className="pd-summary-environment"><span>{t('chat.summary.localEnvironment')}</span><small title={cwd ?? ''}>{cwd}</small></div>
				<button type="button" role="menuitem" className="pd-menu-item" data-summary-action="folder" disabled={!bridge?.openWorkspaceFolder || navigationPending} onClick={() => {
					if (cwd && bridge) void bridge.openWorkspaceFolder(cwd).then(() => close(), cause => setError(cause instanceof Error ? cause.message : String(cause)));
				}}><Icon name="folder" width="15" height="15" /><span>{t('chat.openWorkspaceFolder')}</span></button>
				{item('terminal', 'terminal', t('workbenchTabs.terminal'), !canOpenTerminal)}
				{error && <p role="alert" className="pd-sidebar-error">{error}</p>}
			</> : <>
				{item('commit', 'gitCommit', t('chat.menuCommit'), !repository || !canCommit)}
				{item('push', 'arrowUp', t('workbench.gitPush'), !repository || !gitStatus?.branch || typeof features?.getGitDeliveryPreview !== 'function')}
				{item('branch', 'gitBranch', t('chat.summary.switchBranch'), !repository || typeof bridge?.getWorkspaceBranches !== 'function')}
				{item('worktree', 'externalLink', t('gitFeatures.worktreeTask'), !repository || typeof features?.listTaskWorktrees !== 'function')}
				<button type="button" role="menuitem" className="pd-menu-item" data-summary-action="environment" onClick={() => showEnvironment(true)}><Icon name="terminal" width="15" height="15" /><span>{t('chat.summary.environment')}</span><Icon name="chevronRight" width="13" height="13" /></button>
				<hr />
				{item('changes', 'diffSquare', t('chat.summary.viewChanges'), !canOpenChanges)}
			</>}
		</SidebarSubmenu>}
	</>;
}
