import { useRef, type RefObject } from 'react';
import type { UiSideChat } from '@pidesktop/shared';
import { ChatHeaderMenu } from './ChatHeaderMenu';
import { ChatTitle, type ChatTitleHandle } from './ChatTitle';
import { ConversationSummary } from './ConversationSummary';
import { useSummaryLayout } from './ConversationSummaryLayout';
import { SubagentPanelButton } from './FleetCard';
import { HoverTooltip } from './HoverTooltip';
import { Icon } from './Icons';
import { WorkspaceOpenButton } from './WorkspaceOpenButton';
import { useT } from '../i18n';

/**
 * Session identity strip rendered at the top of every conversation surface
 * (main chat area and split panes alike): project capsule › clickable inline
 * title (click to rename), branch badge, and Codex-style right-aligned
 * More + Summary + Show Tabs actions (or pane close button).
 */
export function ConversationHeader({
	cwd,
	title,
	sessionPath,
	branches,
	branchTitle,
	onOpenCommit,
	workbenchOpen = false,
	onToggleWorkbench,
	workbenchToggleRef,
	onOpenChanges,
	onOpenTerminal,
	onOpenSideChat,
	sideChats,
	onOpenMcpSettings,
	onOpenPlugins,
	paneMode = false,
	onClose,
	closeLabel,
}: {
	cwd: string | null;
	title: string;
	sessionPath: string | null;
	/** Number of distinct branches (conversation-tree paths) in this session; hidden below 2. */
	branches?: number;
	branchTitle?: string;
	onOpenCommit?: () => void;
	workbenchOpen?: boolean;
	onToggleWorkbench?: () => void;
	workbenchToggleRef?: RefObject<HTMLButtonElement | null>;
	onOpenChanges?: () => void;
	onOpenTerminal?: () => void;
	onOpenSideChat?: (id?: string) => void;
	sideChats?: readonly UiSideChat[];
	onOpenMcpSettings?: () => void;
	onOpenPlugins?: () => void;
	paneMode?: boolean;
	onClose?: () => void;
	closeLabel?: string;
}) {
	const { t } = useT();
	const titleRef = useRef<ChatTitleHandle>(null);
	const layout = useSummaryLayout();
	const docked = Boolean(layout?.docked && layout.dock);
	const showRightActions = Boolean(!paneMode && (onToggleWorkbench || onOpenChanges || onOpenSideChat || onOpenMcpSettings || onOpenPlugins));
	return (
		<div className="pd-conversation-header">
			{cwd && <WorkspaceOpenButton key={cwd} cwd={cwd} />}
			{cwd && <span className="pd-conversation-header-sep" aria-hidden="true">›</span>}
			<div className="pd-conversation-title-group">
				<ChatTitle key={`${cwd ?? ''}\0${sessionPath ?? ''}`} ref={titleRef} title={title} sessionPath={sessionPath} />
			</div>
			{branches !== undefined && branches >= 2 && <span className="pd-conversation-header-branches" title={branchTitle ?? t('chat.branch.headerCount', { count: String(branches) })}><Icon name="gitBranch" width="12" height="12" />{branches}</span>}
			<div className="pd-conversation-header-actions">
				{paneMode && <SubagentPanelButton />}
				<ChatHeaderMenu title={title} sessionPath={sessionPath} cwd={cwd ?? ''} paneMode={paneMode} onRename={() => titleRef.current?.beginRename()} onOpenCommit={onOpenCommit} />
				{showRightActions && <div className={`pd-summary-toolbar${docked ? ' is-docked' : ''}`}>
					{docked && <span className="pd-summary-title">{t('chat.summary.label')}</span>}
					<ConversationSummary cwd={cwd} sideChats={sideChats} onOpenSideChat={onOpenSideChat} onOpenCommit={onOpenCommit} onOpenTerminal={onOpenTerminal} onOpenChanges={onOpenChanges} onOpenMcpSettings={onOpenMcpSettings} onOpenPlugins={onOpenPlugins} />
					{onToggleWorkbench && !workbenchOpen && (
						<HoverTooltip title={t('app.showTabs')}>
							<button
								ref={workbenchToggleRef}
								type="button"
								className="pd-conversation-action-btn pd-conversation-tabs-btn"
								aria-label={t('app.showTabs')}
								aria-pressed={false}
								onClick={onToggleWorkbench}
							>
								<Icon name="panelRight" width="16" height="16" />
							</button>
						</HoverTooltip>
					)}
				</div>}
				{onClose && <HoverTooltip title={closeLabel ?? t('pane.close')}><button className="pd-icon-button pd-conversation-header-close" type="button" aria-label={closeLabel ?? t('pane.close')} onClick={onClose}><Icon name="close" width="15" height="15" /></button></HoverTooltip>}
			</div>
		</div>
	);
}
