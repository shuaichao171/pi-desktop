import { useT } from '../i18n';
import { HistoryNavigation, type HistoryNavigationProps } from './HistoryNavigation';
import { SearchButton } from './SearchButton';
import { WindowControls } from './WindowControls';
import type { RefObject } from 'react';

interface TopBarProps {
	history: HistoryNavigationProps;
	searchOpen: boolean;
	searchButtonRef: RefObject<HTMLButtonElement | null>;
	onOpenSearch(): void;
	isWindows: boolean;
}

/** Window-wide VS Code-style title bar. It owns app navigation and global chrome controls. */
export function TopBar({ history, searchOpen, searchButtonRef, onOpenSearch, isWindows }: TopBarProps) {
	const { t } = useT();
	return (
		<header className="pd-top-bar" aria-label={t('sidebar.main')}>
			{/* Brand tile: the packaged app icon itself, synced from packages/desktop/build/icon.png
			    by scripts/sync-renderer-icon.mjs into the renderer public dir. */}
			<img className="pd-brand-mark" src="./icon.png" alt="" aria-hidden="true" draggable={false} />
			<div className="pd-top-bar-navigation">
				<HistoryNavigation {...history} />
				<SearchButton open={searchOpen} buttonRef={searchButtonRef} onClick={onOpenSearch} />
			</div>
			<div className="pd-top-bar-session" />
			{/* Extension slot: views contributed by plugins render here, left of the divider. */}
			<div className="pd-top-bar-extensions" data-extension-slot="top-bar" />
			<div className="pd-top-bar-divider" aria-hidden="true" />
			<div className="pd-top-bar-actions">{isWindows && <WindowControls inline />}</div>
		</header>
	);
}
