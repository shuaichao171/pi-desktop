import { useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import type { UiUpdateState } from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { HoverTooltip } from './HoverTooltip';
import { Icon } from './Icons';
import './activityUpdate.css';

/** Release notes are read-only: no remote images or navigation inside a hover card. */
const noteComponents = {
	a: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
	img: () => null,
};

export function ActivityUpdate() {
	const { t, locale } = useT();
	const bridge = useChatStore(s => s.bridge);
	const [state, setState] = useState<UiUpdateState | null>(null);
	const [pending, setPending] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const requestRef = useRef<object | null>(null);

	useEffect(() => {
		setState(null);
		setPending(false);
		setActionError(null);
		requestRef.current = null;
		if (!bridge) return;
		let active = true;
		let receivedEvent = false;
		const unsubscribe = bridge.onUpdateStateChanged(next => {
			receivedEvent = true;
			if (active) { setState(next); setActionError(null); }
		});
		void bridge.getUpdateState().then(next => { if (active && !receivedEvent) setState(next); }).catch(() => {});
		return () => { active = false; requestRef.current = null; unsubscribe(); };
	}, [bridge]);

	const visible = state && (['available', 'downloading', 'ready', 'installing'].includes(state.phase)
		|| state.availableVersion && ['error', 'checking'].includes(state.phase));
	if (!bridge || !state || !visible) return null;

	const downloading = state.phase === 'downloading';
	const ready = state.phase === 'ready';
	const installing = state.phase === 'installing';
	const busy = pending || downloading || installing || state.phase === 'checking' || !!state.installRequested;
	const error = actionError || state.error;
	const percent = Math.round(Number.isFinite(state.progressPercent) ? Math.max(0, Math.min(100, state.progressPercent!)) : 0);
	const version = state.availableVersion ?? '';
	const label = t(downloading ? 'activity.updateDownloading' : installing ? 'activity.updateInstalling'
		: state.phase === 'checking' || pending ? 'activity.updatePreparing'
			: error ? 'activity.updateRetry' : ready ? 'activity.updateReady' : 'activity.updateAvailable', { version, percent });
	const releaseDate = state.releaseDate ? new Date(state.releaseDate) : null;
	const dateLabel = releaseDate && Number.isFinite(releaseDate.getTime())
		? releaseDate.toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' }) : null;
	const notes = state.releaseNotes?.trim();

	async function act() {
		if (!bridge || busy || requestRef.current) return;
		const request = {};
		requestRef.current = request;
		setPending(true);
		setActionError(null);
		try {
			if (ready) await bridge.installUpdate();
			else await bridge.downloadUpdate();
		} catch (cause) {
			if (requestRef.current === request) setActionError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (requestRef.current === request) { requestRef.current = null; setPending(false); }
		}
	}

	return <HoverTooltip className="pd-update-hover" side="right" align="end" interactive openDelayMs={180}
		title={<span className="pd-update-hover-header">
			<span className="pd-update-hover-mark"><Icon name={ready ? 'check' : 'update'} width="20" height="20" /></span>
			<span className="pd-update-hover-heading"><span className="pd-update-eyebrow">{t(ready ? 'activity.updateDownloaded' : 'activity.updateNewVersion')}</span><strong>v{version}</strong></span>
			{dateLabel && <span className="pd-update-date">{dateLabel}</span>}
		</span>}
		description={<>
			<div className="pd-update-version-path"><span>{t('activity.updateCurrent', { version: state.currentVersion })}</span><Icon name="arrowRight" width="12" height="12" /><span>v{version}</span></div>
			<div className="pd-update-notes-label">{t('activity.updateChangelog')}</div>
			<div className="pd-update-release-notes" tabIndex={0} role="region" aria-label={t('activity.updateChangelog')}>
				{notes ? <Markdown skipHtml components={noteComponents}>{notes}</Markdown> : <p className="pd-update-notes-empty">{t('activity.updateNoNotes')}</p>}
			</div>
			{error && <p className="pd-update-hover-error" role="alert">{error}</p>}
			<div className="pd-update-hover-footer">
				<div className="pd-update-hover-status"><Icon name={error ? 'alert' : ready ? 'refresh' : busy ? 'clock' : 'update'} width="14" height="14" /><span>{label}</span></div>
				{downloading && <progress max={100} value={percent} aria-label={t('settings.updateProgress')} />}
				{!busy && !ready && <span className="pd-update-hover-hint">{t('activity.updateDownloadHint')}</span>}
			</div>
		</>}>
		<button type="button" className={`pd-activity-item pd-activity-update${!busy && !ready ? ' has-notice' : ''}${ready ? ' is-ready' : ''}`}
			aria-label={label} aria-disabled={busy} onClick={() => void act()}>
			{downloading ? <span className="pd-update-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={t('settings.updateProgress')}>
				<svg width="36" height="36" viewBox="0 0 36 36" aria-hidden="true"><circle className="pd-update-ring-track" cx="18" cy="18" r="15" /><circle className="pd-update-ring-value" cx="18" cy="18" r="15" pathLength="100" strokeDasharray={`${percent} 100`} /></svg>
				<span className="pd-update-percent" aria-hidden="true">{percent}<small>%</small></span>
			</span> : <Icon name={busy ? 'loader' : ready ? 'check' : error ? 'alert' : 'update'} className={busy ? 'pd-update-spinner' : undefined} width="20" height="20" />}
		</button>
	</HoverTooltip>;
}
