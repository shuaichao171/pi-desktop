import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	encodeQrMatrix,
	mobileAppDownload,
	renderQrSvgPath,
	type RemoteAccessRole,
	type RemoteCloudflareMode,
	type RemotePairingCreated,
	type UiRemoteAccessConfig,
	type UiRemoteAccessState,
} from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { Icon } from './Icons';
import { SettingsGroup, SettingsRow, SettingsSwitch } from './SettingsRows';
import { formatDate } from '../dateFormat';
import './remoteAccessPanel.css';

function encodeQr(text: string): { size: number; path: string } | null {
	try {
		const matrix = encodeQrMatrix(text);
		return { size: matrix.size, path: renderQrSvgPath(matrix) };
	} catch {
		return null;
	}
}

function QrCodeSvg({ qr, label, compact = false }: { qr: { size: number; path: string }; label: string; compact?: boolean }) {
	const quiet = 4;
	const viewSize = qr.size + quiet * 2;
	return (
		<div className={`pd-remote-qr-frame${compact ? ' is-compact' : ''}`}>
			<svg
				role="img"
				aria-label={label}
				viewBox={`${-quiet} ${-quiet} ${viewSize} ${viewSize}`}
				xmlns="http://www.w3.org/2000/svg"
			>
				<rect x={-quiet} y={-quiet} width={viewSize} height={viewSize} fill="#ffffff" />
				<path d={qr.path} fill="#111111" />
			</svg>
		</div>
	);
}

/**
 * Remote-access controls. `settings` (default) is the Settings → 远程访问 page;
 * `page` is the activity-bar 手机远控 view, which leads with the service status,
 * then installing the phone app next to pairing, then devices, and keeps
 * network/tunnel settings below them.
 */
export function RemoteAccessPanel({ variant = 'settings' }: { variant?: 'settings' | 'page' } = {}) {
	const { t, locale } = useT();
	const bridge = useChatStore((s) => s.bridge);
	const appInfo = useChatStore((s) => s.appInfo);
	const isPage = variant === 'page';
	const [state, setState] = useState<UiRemoteAccessState | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [copiedKey, setCopiedKey] = useState<string | null>(null);

	// Editable drafts
	const [labelDraft, setLabelDraft] = useState('');
	const [portDraft, setPortDraft] = useState('47910');
	const [tailscalePortDraft, setTailscalePortDraft] = useState('443');
	const [cfTokenDraft, setCfTokenDraft] = useState('');
	const [cfHostnameDraft, setCfHostnameDraft] = useState('');
	const [rtcUrlDraft, setRtcUrlDraft] = useState('');
	const [rtcTokenDraft, setRtcTokenDraft] = useState('');
	const defaultRtcUrl = state?.config.defaultWebRtcSignalingUrl;
	const usesDefaultRtc = Boolean(defaultRtcUrl && rtcUrlDraft.trim() === defaultRtcUrl);
	const syncedDraftRef = useRef<{ label: string; port: string; tailscalePort: string; cfHostname: string; rtcUrl: string } | null>(null);

	// Pairing state (ephemeral: raw code stays only in memory while panel is open)
	const [pairRole, setPairRole] = useState<RemoteAccessRole>('full');
	const [selectedEndpoint, setSelectedEndpoint] = useState('');
	const endpoints = state?.endpoints;
	const pairEndpoint = (endpoints?.find((ep) => ep.httpBaseUrl === selectedEndpoint)
		?? endpoints?.find((ep) => ep.isDefault) ?? endpoints?.find((ep) => ep.kind !== 'loopback')
		?? endpoints?.[0])?.httpBaseUrl ?? '';
	const [pairDeviceLabel, setPairDeviceLabel] = useState('');
	const [createdPairing, setCreatedPairing] = useState<RemotePairingCreated | null>(null);
	const busyRef = useRef(false);
	const observedPairingGrantRef = useRef<string | null>(null);

	useEffect(() => {
		const active = bridge;
		if (!active?.getRemoteAccessState) return;
		let cancelled = false;
		void active.getRemoteAccessState().then((next) => {
			if (!cancelled) setState(next);
		}).catch((err: unknown) => {
			if (!cancelled) setError(err instanceof Error ? err.message : String(err));
		});
		const unsubscribe = active.onRemoteAccessChanged?.((next) => {
			setState(next);
		});
		return () => {
			cancelled = true;
			unsubscribe?.();
		};
	}, [bridge]);

	// Keep untouched drafts in sync when the other entry point (Settings vs 手机远控 page) saves a change.
	useEffect(() => {
		if (!state) return;
		const next = {
			label: state.config.machineLabel,
			port: String(state.config.port),
			tailscalePort: String(state.config.tailscaleServePort),
			cfHostname: state.config.cloudflarePublicHostname,
			rtcUrl: state.config.webRtcSignalingUrl ?? '',
		};
		const prev = syncedDraftRef.current;
		syncedDraftRef.current = next;
		setLabelDraft((current) => (!prev || current === prev.label ? next.label : current));
		setPortDraft((current) => (!prev || current === prev.port ? next.port : current));
		setTailscalePortDraft((current) => (!prev || current === prev.tailscalePort ? next.tailscalePort : current));
		setCfHostnameDraft((current) => (!prev || current === prev.cfHostname ? next.cfHostname : current));
		setRtcUrlDraft((current) => (!prev || current === prev.rtcUrl ? next.rtcUrl : current));
	}, [state]);

	// A stopped service cannot honor a QR shown earlier: drop it instead of leaving a stale code on screen.
	const serviceRunning = state?.running ?? null;
	useEffect(() => {
		if (serviceRunning === false) setCreatedPairing(null);
	}, [serviceRunning]);

	// Clear the displayed pairing QR once its grant has been observed in state and later consumed, revoked, or expired.
	useEffect(() => {
		if (!createdPairing) {
			observedPairingGrantRef.current = null;
			return;
		}
		const grantId = createdPairing.grant.id;
		const exists = state?.pairingGrants.some((grant) => grant.id === grantId) ?? false;
		if (exists) {
			observedPairingGrantRef.current = grantId;
		} else if (observedPairingGrantRef.current === grantId) {
			observedPairingGrantRef.current = null;
			setCreatedPairing(null);
		}
	}, [createdPairing, state?.pairingGrants]);

	const createdQr = useMemo(() => (createdPairing ? encodeQr(createdPairing.pairingUrl) : null), [createdPairing]);

	// The phone app built from the same release as this desktop (the latest release for dev builds).
	const appDownload = mobileAppDownload(appInfo?.appVersion, appInfo?.androidApkAvailable);
	const downloadUrl = appDownload.downloadUrl;
	const appDownloadQr = useMemo(() => (isPage && downloadUrl ? encodeQr(downloadUrl) : null), [isPage, downloadUrl]);

	useEffect(() => {
		if (createdPairing && createdPairing.endpointUrl !== pairEndpoint) setCreatedPairing(null);
	}, [createdPairing, pairEndpoint]);

	const copyText = useCallback(async (key: string, text: string) => {
		try {
			await navigator.clipboard.writeText(text);
			setCopiedKey(key);
			setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1800);
		} catch {
			// clipboard unavailable
		}
	}, []);

	const runAction = useCallback(async (action: () => Promise<void>) => {
		if (busyRef.current) return;
		busyRef.current = true;
		setBusy(true);
		setError(null);
		try {
			await action();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			busyRef.current = false;
			setBusy(false);
		}
	}, []);

	const saveConfig = useCallback(
		async (patch: Partial<UiRemoteAccessConfig>) => {
			const setConfig = bridge?.setRemoteAccessConfig;
			if (!bridge || !setConfig) return;
			await runAction(async () => {
				const next = await setConfig.call(bridge, patch);
				if (patch.exposureMode === 'lan' && next.config.exposureMode === 'lan') {
					setSelectedEndpoint((current) => (next.endpoints.find((ep) => ep.httpBaseUrl === current)?.kind === 'loopback' ? '' : current));
				}
				setState(next);
				if (patch.cloudflareTunnelToken !== undefined) setCfTokenDraft('');
				if (patch.webRtcRegistrationToken !== undefined) setRtcTokenDraft('');
			});
		},
		[bridge, runAction],
	);

	const applyBasicSettings = useCallback(() => {
		if (busyRef.current) return;
		const port = Number(portDraft);
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			setError(t('settings.remote.invalidPort'));
			return;
		}
		void saveConfig({ machineLabel: labelDraft.trim(), port });
	}, [portDraft, labelDraft, saveConfig, t]);

	const applyCloudflareNamed = useCallback(() => {
		void saveConfig({
			cloudflareMode: 'named',
			...(cfTokenDraft.trim() ? { cloudflareTunnelToken: cfTokenDraft.trim() } : {}),
			cloudflarePublicHostname: cfHostnameDraft.trim(),
		});
	}, [cfTokenDraft, cfHostnameDraft, saveConfig]);

	const installCloudflared = useCallback(async () => {
		const install = bridge?.installCloudflared;
		if (!bridge || !install) return;
		await runAction(async () => {
			const next = await install.call(bridge);
			setState(next);
		});
	}, [bridge, runAction]);

	const refreshNetwork = useCallback(async () => {
		const refresh = bridge?.refreshRemoteNetwork;
		if (!bridge || !refresh) return;
		await runAction(async () => {
			const next = await refresh.call(bridge);
			setState(next);
		});
	}, [bridge, runAction]);

	const createPairing = useCallback(async () => {
		const create = bridge?.createRemotePairing;
		if (!bridge || !create) return;
		await runAction(async () => {
			const created = await create.call(bridge, {
				role: pairRole,
				...(pairEndpoint ? { endpointUrl: pairEndpoint } : {}),
				...(pairDeviceLabel.trim() ? { label: pairDeviceLabel.trim() } : {}),
			});
			observedPairingGrantRef.current = null;
			setCreatedPairing(created);
			setPairDeviceLabel('');
		});
	}, [bridge, runAction, pairRole, pairEndpoint, pairDeviceLabel]);

	const revokeGrant = useCallback(
		async (grantId: string) => {
			const revoke = bridge?.revokeRemotePairing;
			if (!bridge || !revoke) return;
			await runAction(async () => {
				const next = await revoke.call(bridge, grantId);
				setState(next);
				setCreatedPairing((current) => (current?.grant.id === grantId ? null : current));
			});
		},
		[bridge, runAction],
	);

	const revokeSession = useCallback(
		async (sessionId: string) => {
			const revoke = bridge?.revokeRemoteSession;
			if (!bridge || !revoke) return;
			await runAction(async () => {
				const next = await revoke.call(bridge, sessionId);
				setState(next);
			});
		},
		[bridge, runAction],
	);

	const revokeAllSessions = useCallback(async () => {
		const revokeAll = bridge?.revokeAllRemoteSessions;
		if (!bridge || !revokeAll) return;
		await runAction(async () => {
			const next = await revokeAll.call(bridge);
			setState(next);
		});
	}, [bridge, runAction]);

	const onlineCount = state?.sessions.filter((s) => s.connected).length ?? 0;
	const cf = state?.cloudflare;
	const ts = state?.tailscale;

	const statusCard = (
		<div className="pd-remote-status-card">
			<div className="pd-remote-status-main">
				<span
					className={`pd-remote-dot${state?.running ? ' is-online' : state?.error ? ' is-error' : ''}`}
					aria-hidden="true"
				/>
				<div className="pd-remote-status-copy">
					<strong>
						{state?.running
							? t('settings.remote.statusRunning', { port: String(state.port ?? state.config.port) })
							: t('settings.remote.statusStopped')}
					</strong>
					<span>
						{state
							? t('settings.remote.statusMeta', {
									envId: state.environmentId.slice(0, 8),
									online: String(onlineCount),
									paired: String(state.sessions.length),
							  })
							: '…'}
					</span>
				</div>
			</div>
			<div className="pd-remote-inline-inputs">
				<button
					type="button"
					className="pd-btn"
					disabled={busy || !state}
					onClick={() => void refreshNetwork()}
				>
					<Icon name="refresh" width="14" height="14" />
					{t('settings.remote.refresh')}
				</button>
				<SettingsSwitch
					setting={isPage ? undefined : 'remote-access-enabled'}
					label={t('settings.remote.enable')}
					checked={state?.config.enabled ?? false}
					disabled={busy || !state}
					onChange={(enabled) => void saveConfig({ enabled })}
				/>
			</div>
		</div>
	);
	// Running but only reachable from this computer: say why a phone cannot connect and how to fix it.
	const localOnly = state?.config.exposureMode === 'local-only';
	const unreachableNote = state?.running && !state.endpoints.some((ep) => ep.kind !== 'loopback') ? (
		<div className="pd-remote-unreachable" role="note" data-role="unreachable-note">
			<p>{t(localOnly ? 'settings.remote.unreachableLocalOnly' : 'settings.remote.unreachableNoLan')}</p>
			{localOnly && (
				<button
					type="button"
					className="pd-btn"
					data-action="remote-use-lan"
					disabled={busy}
					onClick={() => void saveConfig({ exposureMode: 'lan' })}
				>
					{t('settings.remote.useLan')}
				</button>
			)}
		</div>
	) : null;
	const appGroup = (
		<SettingsGroup title={t('remote.page.groupApp')} description={t('remote.page.groupAppDesc')}>
			<div className="pd-remote-app-card" data-testid="remote-app-download">
				{appDownloadQr && <QrCodeSvg qr={appDownloadQr} label={t('remote.page.appQrAlt')} compact />}
				<div className="pd-remote-app-copy">
					<strong>Pi Desktop Remote</strong>
					<span className="pd-remote-app-meta">
						{appDownload.version
							? t('remote.page.appVersion', { version: appDownload.version })
							: t('remote.page.appLatest')}
					</span>
					<p>{t(downloadUrl ? 'remote.page.appScanHint' : 'remote.page.appUnavailable')}</p>
					<div className="pd-remote-qr-actions">
						{downloadUrl && <button
							type="button"
							className="pd-btn"
							data-action="copy-app-download"
							onClick={() => void copyText('app-download', downloadUrl)}
						>
							{copiedKey === 'app-download' ? t('settings.remote.copied') : t('remote.page.appCopyLink')}
						</button>}
						<button
							type="button"
							className="pd-btn"
							data-action="open-app-download"
							onClick={() => window.open(appDownload.pageUrl, '_blank', 'noopener')}
						>
							{t('remote.page.appOpenPage')}
						</button>
					</div>
				</div>
			</div>
		</SettingsGroup>
	);
	const networkRows = (
		<>
			<SettingsRow
				title={t('settings.remote.machineAndPort')}
				description={t('settings.remote.machineAndPortDesc')}
				stacked
			>
				<div className="pd-remote-inline-inputs">
					<input
						type="text"
						className="pd-remote-input is-wide"
						aria-label={t('settings.remote.machineLabel')}
						placeholder={t('settings.remote.machineLabelPlaceholder')}
						value={labelDraft}
						disabled={busy || !state}
						onChange={(e) => setLabelDraft(e.target.value)}
					/>
					<input
						type="number"
						min={1}
						max={65535}
						className="pd-remote-input is-port"
						aria-label={t('settings.remote.port')}
						value={portDraft}
						disabled={busy || !state}
						onChange={(e) => setPortDraft(e.target.value)}
					/>
					<button
						type="button"
						className="pd-btn"
						disabled={busy || !state}
						onClick={applyBasicSettings}
					>
						{t('settings.remote.apply')}
					</button>
				</div>
			</SettingsRow>

			<SettingsRow
				title={t('settings.remote.exposureMode')}
				description={t('settings.remote.exposureModeDesc')}
			>
				<div className="pd-remote-segment" role="group" aria-label={t('settings.remote.exposureMode')}>
					<button
						type="button"
						className={state?.config.exposureMode === 'lan' ? 'is-selected' : ''}
						disabled={busy || !state}
						onClick={() => void saveConfig({ exposureMode: 'lan' })}
					>
						{t('settings.remote.exposureLan')}
					</button>
					<button
						type="button"
						className={state?.config.exposureMode === 'local-only' ? 'is-selected' : ''}
						disabled={busy || !state}
						onClick={() => void saveConfig({ exposureMode: 'local-only' })}
					>
						{t('settings.remote.exposureLocal')}
					</button>
				</div>
			</SettingsRow>

			{state?.running && state.endpoints.length > 0 && (
				<SettingsRow title={t('settings.remote.endpoints')} stacked>
					<div className="pd-remote-endpoints-block">
						<div className="pd-remote-endpoints">
							{state.endpoints.filter((ep) => ep.kind !== 'webrtc').map((ep) => (
								<div key={ep.id} className="pd-remote-endpoint-item">
									<div className="pd-remote-endpoint-info">
										<div className="pd-remote-endpoint-title">
											<span>{ep.label}</span>
											{ep.isHttps && <span className="pd-remote-badge is-https">HTTPS</span>}
											{!ep.isHttps && ep.kind !== 'loopback' && <span className="pd-remote-badge is-plaintext">{t('settings.remote.plaintextBadge')}</span>}
										</div>
										<span className="pd-remote-endpoint-url">{ep.httpBaseUrl}</span>
									</div>
									<button
										type="button"
										className="pd-btn"
										onClick={() => void copyText(ep.id, ep.httpBaseUrl)}
									>
										{copiedKey === ep.id ? t('settings.remote.copied') : t('settings.remote.copy')}
									</button>
								</div>
							))}
						</div>
						{state.endpoints.some((ep) => !ep.isHttps && ep.kind !== 'loopback') && (
							<p className="pd-remote-plaintext-note" role="note" data-role="plaintext-note">{t('settings.remote.plaintextNote')}</p>
						)}
					</div>
				</SettingsRow>
			)}
		</>
	);
	const tunnelsGroup = (
		<SettingsGroup title={t('settings.remote.groupTunnels')} description={t('settings.remote.groupTunnelsDesc')}>
			<SettingsRow title={t('settings.remote.webRtcTitle')} description={t('settings.remote.webRtcDescription')} stacked>
				<div className="pd-remote-inline-inputs" data-setting="remote-webrtc">
					<input
						type="url"
						className="pd-remote-input is-wide"
						aria-label={t('settings.remote.webRtcUrl')}
						placeholder="wss://relay.example.com/webrtc"
						value={rtcUrlDraft}
						disabled={busy}
						onChange={(event) => setRtcUrlDraft(event.target.value)}
					/>
					{!usesDefaultRtc && <input
						type="password"
						autoComplete="new-password"
						className="pd-remote-input is-wide"
						aria-label={t('settings.remote.webRtcToken')}
						placeholder={t(state?.config.hasWebRtcRegistrationToken ? 'settings.remote.webRtcTokenSaved' : 'settings.remote.webRtcToken')}
						value={rtcTokenDraft}
						disabled={busy}
						onChange={(event) => setRtcTokenDraft(event.target.value)}
					/>}
					<button
						type="button"
						className="pd-btn is-primary"
						disabled={busy || !state}
						onClick={() => void saveConfig({ webRtcSignalingUrl: rtcUrlDraft, webRtcRegistrationToken: usesDefaultRtc ? '' : rtcTokenDraft })}
					>
						{t('settings.remote.apply')}
					</button>
					{defaultRtcUrl && !usesDefaultRtc && <button
						type="button"
						className="pd-btn"
						disabled={busy}
						onClick={() => {
							setRtcUrlDraft(defaultRtcUrl);
							void saveConfig({ webRtcSignalingUrl: defaultRtcUrl, webRtcRegistrationToken: '' });
						}}
					>{t('settings.remote.webRtcUseDefault')}</button>}
				</div>
				{usesDefaultRtc && <p className="pd-remote-hint">{t('settings.remote.webRtcDefaultHint')}</p>}
				{state?.webRtc?.status === 'connecting' && <p className="pd-remote-hint">{t('settings.remote.webRtcConnecting')}</p>}
				{state?.webRtc?.status === 'online' && <p className="pd-remote-hint">{t('settings.remote.webRtcOnline')}</p>}
				{state?.webRtc?.error && <p className="pd-remote-hint" role="alert">{state.webRtc.error}</p>}
			</SettingsRow>
			<SettingsRow
				title={t('settings.remote.tailscaleTitle')}
				description={
					ts?.active && ts.url
						? t('settings.remote.tailscaleActive', { url: ts.url })
						: ts?.error
							? ts.error
							: ts?.available
								? t('settings.remote.tailscaleReady', { host: ts.magicDnsName ?? ts.tailnetIpv4 ?? 'tailnet' })
								: t('settings.remote.tailscaleMissing')
				}
			>
				<div className="pd-remote-inline-inputs">
					<input
						type="number"
						min={1}
						max={65535}
						className="pd-remote-input is-port"
						aria-label={t('settings.remote.tailscalePort')}
						value={tailscalePortDraft}
						disabled={busy || !state}
						onChange={(e) => setTailscalePortDraft(e.target.value)}
						onBlur={() => {
							if (!state) return;
							const trimmed = tailscalePortDraft.trim();
							const nextPort = trimmed ? Number(trimmed) : Number.NaN;
							if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
								setTailscalePortDraft(String(state.config.tailscaleServePort));
								setError(t('settings.remote.invalidPort'));
								return;
							}
							if (nextPort !== state.config.tailscaleServePort) {
								void saveConfig({ tailscaleServePort: nextPort });
							} else if (tailscalePortDraft !== String(nextPort)) {
								setTailscalePortDraft(String(nextPort));
							}
						}}
					/>
					<SettingsSwitch
						setting={isPage ? undefined : 'remote-tailscale'}
						label={t('settings.remote.tailscaleTitle')}
						checked={state?.config.tailscaleServeEnabled ?? false}
						disabled={busy || !state}
						onChange={(tailscaleServeEnabled) => void saveConfig({ tailscaleServeEnabled })}
					/>
				</div>
			</SettingsRow>

			<SettingsRow
				title={t('settings.remote.cloudflareTitle')}
				description={
					cf?.status === 'running' && cf.url
						? t('settings.remote.cloudflareRunning', { url: cf.url, protocol: cf.protocol ?? 'auto' })
						: cf?.status === 'installing'
							? t('settings.remote.cloudflareInstalling')
							: cf?.status === 'starting'
								? t('settings.remote.cloudflareStarting')
								: cf?.error
									? cf.error
									: cf?.binaryPath
										? t('settings.remote.cloudflareInstalled', { version: cf.version ?? 'ok' })
										: t('settings.remote.cloudflareMissing')
				}
				stacked
			>
				<div className="pd-remote-inline-inputs">
					<div className="pd-remote-segment" role="group" aria-label={t('settings.remote.cloudflareTitle')}>
						{(['off', 'quick', 'named'] as RemoteCloudflareMode[]).map((mode) => (
							<button
								key={mode}
								type="button"
								className={state?.config.cloudflareMode === mode ? 'is-selected' : ''}
								disabled={busy || !state}
								onClick={() => void saveConfig({ cloudflareMode: mode })}
							>
								{t(
									mode === 'off'
										? 'settings.remote.cfOff'
										: mode === 'quick'
											? 'settings.remote.cfQuick'
											: 'settings.remote.cfNamed',
								)}
							</button>
						))}
					</div>
					{!cf?.binaryPath && (
						<button
							type="button"
							className="pd-btn"
							disabled={busy || cf?.status === 'installing'}
							onClick={() => void installCloudflared()}
						>
							{cf?.status === 'installing'
								? t('settings.remote.cloudflareInstalling')
								: t('settings.remote.cloudflareInstallBtn')}
						</button>
					)}
				</div>
			</SettingsRow>

			{state?.config.cloudflareMode === 'named' && (
				<SettingsRow
					title={t('settings.remote.cfNamedConfig')}
					description={t('settings.remote.cfNamedConfigDesc')}
					stacked
				>
					<div className="pd-remote-inline-inputs">
						<input
							type="password"
							autoComplete="new-password"
							className="pd-remote-input is-wide"
							placeholder={
								state.config.hasCloudflareTunnelToken
									? t('settings.remote.cfTokenSavedPlaceholder')
									: t('settings.remote.cfTokenPlaceholder')
							}
							value={cfTokenDraft}
							disabled={busy}
							onChange={(e) => setCfTokenDraft(e.target.value)}
						/>
						<input
							type="text"
							className="pd-remote-input is-wide"
							placeholder={t('settings.remote.cfHostnamePlaceholder')}
							value={cfHostnameDraft}
							disabled={busy}
							onChange={(e) => setCfHostnameDraft(e.target.value)}
						/>
						<button
							type="button"
							className="pd-btn is-primary"
							disabled={busy}
							onClick={applyCloudflareNamed}
						>
							{t('settings.remote.apply')}
						</button>
					</div>
				</SettingsRow>
			)}
		</SettingsGroup>
	);
	const pairingGroup = (
		<SettingsGroup title={t('settings.remote.groupPairing')} description={t('settings.remote.groupPairingDesc')}>
			{state && !state.running && <p className="pd-remote-hint" data-role="pairing-needs-server">{t('settings.remote.pairNeedsServer')}</p>}
			<SettingsRow title={t('settings.remote.createPairing')} stacked>
				<div className="pd-remote-inline-inputs">
					<select
						className="pd-settings-select"
						aria-label={t('settings.remote.pairRole')}
						value={pairRole}
						disabled={busy || !state?.running}
						onChange={(e) => setPairRole(e.target.value === 'read-only' ? 'read-only' : 'full')}
					>
						<option value="full">{t('settings.remote.roleFull')}</option>
						<option value="read-only">{t('settings.remote.roleReadOnly')}</option>
					</select>
					{state && state.endpoints.length > 0 && (
						<select
							className="pd-settings-select"
							aria-label={t('settings.remote.pairEndpoint')}
							value={pairEndpoint}
							disabled={busy || !state.running}
							onChange={(e) => setSelectedEndpoint(e.target.value)}
						>
							{state.endpoints.map((ep) => (
								<option key={ep.id} value={ep.httpBaseUrl}>
									{ep.kind === 'webrtc' ? ep.label : `${ep.label} · ${ep.httpBaseUrl}`}
								</option>
							))}
						</select>
					)}
					<input
						type="text"
						className="pd-remote-input is-wide"
						placeholder={t('settings.remote.pairLabelPlaceholder')}
						value={pairDeviceLabel}
						disabled={busy || !state?.running}
						onChange={(e) => setPairDeviceLabel(e.target.value)}
					/>
					<button
						type="button"
						data-action="create-remote-pairing"
						className="pd-btn is-primary"
						disabled={busy || !state?.running}
						onClick={() => void createPairing()}
					>
						{t('settings.remote.generateQr')}
					</button>
				</div>
			</SettingsRow>

			{createdPairing && (
				<div className="pd-settings-group-pad">
					<div className="pd-remote-qr-box" data-testid="remote-pairing-qr">
						{createdQr && <QrCodeSvg qr={createdQr} label={t('settings.remote.qrAlt')} />}
						<div className="pd-remote-qr-details">
							<strong>{t('settings.remote.scanPrompt')}</strong>
							<p>{t('settings.remote.oneTimeHint')}</p>
							{!createdQr && (
								<p className="pd-remote-plaintext-note" role="note" data-role="qr-unavailable">
									{t('settings.remote.qrUnavailable')}
								</p>
							)}
							<div className="pd-remote-code-box">{createdPairing.pairingUrl}</div>
							<div className="pd-remote-qr-actions">
								<button
									type="button"
									className="pd-btn is-primary"
									onClick={() => void copyText('pairing-url', createdPairing.pairingUrl)}
								>
									{copiedKey === 'pairing-url'
										? t('settings.remote.copied')
										: t('settings.remote.copyPairingUrl')}
								</button>
								<button
									type="button"
									className="pd-btn"
									onClick={() => void copyText('pairing-code', createdPairing.code)}
								>
									{copiedKey === 'pairing-code'
										? t('settings.remote.copied')
										: t('settings.remote.copyCode')}
								</button>
								<button
									type="button"
									className="pd-btn"
									onClick={() => setCreatedPairing(null)}
								>
									{t('settings.remote.hideQr')}
								</button>
							</div>
						</div>
					</div>
				</div>
			)}

			{state && state.pairingGrants.length > 0 && (
				<div className="pd-remote-list">
					{state.pairingGrants.map((grant) => (
						<div key={grant.id} className="pd-remote-list-row">
							<div className="pd-remote-list-copy">
								<div className="pd-remote-list-title">
									<span>{grant.label}</span>
									<span className={`pd-remote-badge${grant.role === 'read-only' ? ' is-readonly' : ''}`}>
										{t(grant.role === 'read-only' ? 'settings.remote.roleReadOnly' : 'settings.remote.roleFull')}
									</span>
								</div>
								<span className="pd-remote-list-meta">
									{t('settings.remote.expiresAt', {
										time: formatDate(grant.expiresAt, locale, { time: true }) || grant.expiresAt,
									})}
								</span>
							</div>
							<button
								type="button"
								className="pd-btn"
								disabled={busy}
								onClick={() => void revokeGrant(grant.id)}
							>
								{t('settings.remote.revoke')}
							</button>
						</div>
					))}
				</div>
			)}
		</SettingsGroup>
	);
	const devicesGroup = (
		<SettingsGroup title={t('settings.remote.groupDevices')} description={t('settings.remote.groupDevicesDesc')}>
			{state && state.sessions.length > 0 ? (
				<>
					<div className="pd-remote-list">
						{state.sessions.map((session) => (
							<div key={session.sessionId} className="pd-remote-list-row">
								<div className="pd-remote-list-copy">
									<div className="pd-remote-list-title">
										<span
											className={`pd-remote-dot${session.connected ? ' is-online' : ''}`}
											aria-hidden="true"
										/>
										<span>{session.label}</span>
										{session.connected && (
											<span className="pd-remote-badge is-online">{t('settings.remote.online')}</span>
										)}
										<span className={`pd-remote-badge${session.role === 'read-only' ? ' is-readonly' : ''}`}>
											{t(session.role === 'read-only' ? 'settings.remote.roleReadOnly' : 'settings.remote.roleFull')}
										</span>
									</div>
									<span className="pd-remote-list-meta">
										{session.os !== 'unknown' ? `${session.os} · ` : ''}
										{session.remoteAddress ? `${session.remoteAddress} · ` : ''}
										{t('settings.remote.lastSeen', {
											time: formatDate(session.lastSeenAt, locale, { time: true }) || session.lastSeenAt,
										})}
									</span>
								</div>
								<button
									type="button"
									className="pd-btn"
									disabled={busy}
									onClick={() => void revokeSession(session.sessionId)}
								>
									{t('settings.remote.revokeDisconnect')}
								</button>
							</div>
						))}
					</div>
					<div className="pd-settings-group-pad">
						<button
							type="button"
							className="pd-btn"
							disabled={busy}
							onClick={() => void revokeAllSessions()}
						>
							{t('settings.remote.revokeAll')}
						</button>
					</div>
				</>
			) : (
				<div className="pd-remote-empty">{t('settings.remote.noDevices')}</div>
			)}
		</SettingsGroup>
	);
	const feedback = (error || state?.error) ? (
		<p className="pd-remote-feedback is-error" role="alert">
			{error ?? state?.error}
		</p>
	) : null;

	return (
		<div className={`pd-remote-panel${isPage ? ' is-page' : ''}`} data-setting={isPage ? undefined : 'remote-access'} data-remote-variant={variant}>
			{isPage ? (
				// Remote-control page: status first, then installing the app beside pairing (the two steps of
				// connecting a phone), then devices; network and tunnel settings below.
				<>
					<SettingsGroup title={t('remote.page.groupStatus')}>
						{statusCard}
						{unreachableNote}
					</SettingsGroup>
					{feedback}
					<div className="pd-remote-connect">
						{appGroup}
						{pairingGroup}
					</div>
					{devicesGroup}
					<SettingsGroup title={t('remote.page.groupNetwork')} description={t('remote.page.groupNetworkDesc')}>{networkRows}</SettingsGroup>
					{tunnelsGroup}
				</>
			) : (
				<>
					<div className="pd-settings-section-head">
						<h2>{t('settings.remote.title')}</h2>
						<p>{t('settings.remote.description')}</p>
					</div>
					<SettingsGroup title={t('settings.remote.groupService')}>
						{statusCard}
						{unreachableNote}
						{networkRows}
					</SettingsGroup>
					{tunnelsGroup}
					{pairingGroup}
					{devicesGroup}
					{feedback}
				</>
			)}
		</div>
	);
}
