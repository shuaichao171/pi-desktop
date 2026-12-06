import { useCallback, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UiRemoteAccessState } from '@pidesktop/shared';
import { useT } from '../i18n';
import { Icon } from './Icons';
import { RemoteAccessPanel, RemoteAppDownload } from './RemoteAccessPanel';
import type { SidebarPeekSurfaceProps } from './useSidebarPeek';
import './remoteControlPage.css';

/**
 * Activity-bar 手机远控 view: pair a phone by QR and manage remote access without
 * opening Settings. Reuses the Settings panel in its `page` layout so both entry
 * points always show the same live state.
 */
export function RemoteControlPage({ navigationOpen = true, narrow = false, peek }: { navigationOpen?: boolean; narrow?: boolean; peek?: SidebarPeekSurfaceProps } = {}) {
	const { t } = useT();
	const [state, setState] = useState<UiRemoteAccessState | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const receiveState = useCallback((next: UiRemoteAccessState | null, initialError: string | null) => {
		setState(next);
		setLoadError(initialError);
	}, []);
	const devices = useMemo(() => [...(state?.sessions ?? [])].sort((a, b) =>
		Number(Boolean(state?.running && b.connected)) - Number(Boolean(state?.running && a.connected))), [state]);
	const peeking = Boolean(!navigationOpen && peek?.active);
	const sidebarVisible = navigationOpen || peeking;
	const sidebar = <aside id="pd-remote-navigation" className={`pd-remote-sidebar${navigationOpen ? ' is-open' : ''}${narrow && !peeking ? ' is-narrow' : ''}${peeking ? ' is-peeking' : ''}`} data-tooltip-rail={peeking ? '' : undefined} hidden={!sidebarVisible} inert={!sidebarVisible} aria-label={t('settings.remote.groupDevices')} onPointerEnter={peeking ? peek?.onPointerEnter : undefined} onPointerLeave={peeking ? peek?.onPointerLeave : undefined}>
		<div className="pd-remote-sidebar-heading"><h2>{t('settings.remote.groupDevices')}</h2>{state && <span>{devices.length}</span>}</div>
		<div className="pd-remote-sidebar-body" aria-busy={!state && !loadError}>
			{!state ? <p className={`pd-remote-sidebar-message${loadError ? ' is-error' : ''}`} role={loadError ? 'alert' : 'status'}>{t(loadError ? 'remote.page.devicesLoadFailed' : 'remote.page.devicesLoading')}</p>
				: !devices.length ? <p className="pd-remote-sidebar-message">{t('settings.remote.noDevices')}</p>
					: <ul className="pd-remote-sidebar-devices">{devices.map((session) => {
						const online = Boolean(state.running && session.connected);
						const label = session.label.trim() || t('remote.page.unnamedDevice');
						return <li key={session.sessionId} className={`pd-remote-sidebar-device${online ? ' is-online' : ''}`} data-remote-device-id={session.sessionId} data-connected={online}>
							<span className="pd-remote-sidebar-device-icon" aria-hidden="true"><Icon name="smartphone" width="20" height="20" /></span>
							<div className="pd-remote-sidebar-device-copy">
								<strong className="pd-remote-sidebar-device-name" title={label}>{label}</strong>
								<div className="pd-remote-sidebar-device-meta"><span className="pd-remote-sidebar-device-status">{t(online ? 'settings.remote.online' : 'remote.page.offline')}</span><span className="pd-remote-sidebar-device-role">{t(session.role === 'read-only' ? 'settings.remote.roleReadOnly' : 'settings.remote.roleFull')}</span></div>
							</div>
						</li>;
					})}</ul>}
		</div>
		<div className="pd-remote-sidebar-app"><RemoteAppDownload /></div>
	</aside>;
	return (
		<main className="pd-main pd-remote-page" data-view="remote">
			{peeking && peek?.host ? createPortal(sidebar, peek.host) : sidebar}
			<div className="pd-remote-page-scroll">
				<div className="pd-remote-page-content">
					<header className="pd-remote-page-intro">
						<span className="pd-remote-page-avatar" aria-hidden="true"><Icon name="smartphone" width="26" height="26" /></span>
						<div>
							<h1>{t('remote.page.title')}</h1>
							<p>{t('remote.page.description')}</p>
						</div>
					</header>
					<RemoteAccessPanel variant="page" onStateChange={receiveState} />
				</div>
			</div>
		</main>
	);
}
