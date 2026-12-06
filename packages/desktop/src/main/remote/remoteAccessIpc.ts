/**
 * Main-process IPC & lifecycle orchestration for Pi Desktop remote mobile access.
 *
 * Persists configuration in `userData/remote-access.json` and auth credentials
 * in `userData/remote-access-auth.json` (keeping secrets out of desktopSettings.json).
 * The Cloudflare tunnel token is stored encrypted with Electron safeStorage; only
 * the in-memory config holds it in clear.
 * Coordinates the HTTP/WS RemoteServer, LAN interface discovery, Tailscale Serve,
 * and managed `cloudflared` tunnel subprocess.
 */

import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import {
  DEFAULT_REMOTE_ACCESS_PORT,
  DEFAULT_TAILSCALE_SERVE_PORT,
  REMOTE_ACCESS_CHANNELS,
  REMOTE_PROTOCOL_VERSION,
  buildRemotePairingUrl,
  type CreateRemotePairingInput,
  type RemoteAdvertisedEndpoint,
  type RemoteCloudflareMode,
  type RemoteEnvironmentDescriptor,
  type RemoteExposureMode,
  type RemotePairingCreated,
  type UiRemoteAccessConfig,
  type UiRemoteAccessState,
  type UiRemoteTailscaleStatus,
} from '@pidesktop/shared/remoteAccess';
import type { AgentEventEnvelope, AgentSnapshot, UiExtensionDialogRequest } from '@pidesktop/shared';
import {
  normalizeWebRtcSignalingUrl, webRtcRemoteOrigin, WEBRTC_CHANNEL_LABEL, WEBRTC_JOIN_TOKEN_CONTEXT,
  type RemoteWebRtcRoute, type WebRtcHostConfig,
} from '@pidesktop/shared/remoteWebRtc';
import { broadcastToRenderers, handleRendererInvoke } from '../rendererIpc.ts';
import { decryptSecret, encryptSecret, isEncodedSecret } from '../secretStorage.ts';
import { readStateFile, writeStateFileAsync } from '../stateFiles.ts';
import { RemoteAuthStore } from './authStore.ts';
import { CloudflaredManager } from './cloudflaredService.ts';
import { buildAdvertisedEndpoints, discoverHostAddresses } from './networkDiscovery.ts';
import { createRemoteServer, type RemoteRpcHandlers, type RemoteServerHandle } from './remoteServer.ts';
import { disableTailscaleServe, enableTailscaleServe, probeTailscaleStatus } from './tailscaleService.ts';
import { WebRtcHost } from './webRtcHost.ts';
import { RelayHost, type RelayHostConfig } from './relayHost.ts';
import { normalizeRelayUrl, relayRemoteOrigin, RELAY_PROTOCOL, type RemoteRelayRoute } from '@pidesktop/shared/remoteRelay';
import { relayJoinToken } from '@pidesktop/shared/remoteRelayCrypto';
import { normalizeDirectoryRoute } from '@pidesktop/shared/remoteDirectory';
import { DirectoryPublisher, directoryRoute, createDirectoryIdentityProof } from './directoryPublisher.ts';

interface PersistedRemoteAccessConfig {
  readonly remoteMode?: 'directory' | 'legacy';
  readonly directoryUrl?: string;
  readonly directoryRegistrationToken?: string;
  readonly directorySigningKey?: string;
  readonly version: 1;
  readonly enabled: boolean;
  readonly port: number;
  readonly exposureMode: RemoteExposureMode;
  readonly machineLabel: string;
  readonly tailscaleServeEnabled: boolean;
  readonly tailscaleServePort: number;
  readonly cloudflareMode: RemoteCloudflareMode;
  readonly cloudflareTunnelToken: string;
  readonly cloudflarePublicHostname: string;
  readonly webRtcSignalingUrl?: string;
  readonly webRtcRegistrationToken?: string;
  /** Legacy shared key, discarded when loading an earlier WebRTC configuration. */
  readonly webRtcKey?: string;
  readonly webRtcSigningKey?: string;
  readonly relayUrl?: string;
  readonly relayRegistrationToken?: string;
  readonly relaySigningKey?: string;
}

const DEFAULT_WEBRTC_SIGNALING_URL = process.env.PI_DESKTOP_DEFAULT_WEBRTC_URL ?? '';
const DEFAULT_RELAY_URL = process.env.PI_DESKTOP_DEFAULT_RELAY_URL ?? '';
const DEFAULT_DIRECTORY_URL = process.env.PI_DESKTOP_DEFAULT_DIRECTORY_URL ?? '';
const effectiveDirectoryUrl = (config: PersistedRemoteAccessConfig) => config.directoryUrl ?? DEFAULT_DIRECTORY_URL;
const isDirectoryMode = (config: PersistedRemoteAccessConfig) => config.remoteMode !== 'legacy';
function withDirectoryIdentity(config: PersistedRemoteAccessConfig): PersistedRemoteAccessConfig {
  if (!isDirectoryMode(config) || config.directorySigningKey) return config;
  return { ...config, directorySigningKey: generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') };
}
const effectiveRelayUrl = (config: PersistedRemoteAccessConfig) => config.relayUrl ?? DEFAULT_RELAY_URL;

function withRelayIdentity(config: PersistedRemoteAccessConfig): PersistedRemoteAccessConfig {
  if (!effectiveRelayUrl(config) || config.relaySigningKey) return config;
  const signingKey = config.webRtcSigningKey ?? generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  return { ...config, relaySigningKey: signingKey };
}

function buildRelayRegistration(config: PersistedRemoteAccessConfig): {
  route: Required<RemoteRelayRoute>; host: Omit<RelayHostConfig, 'localPort'>;
} | undefined {
  const url = effectiveRelayUrl(config);
  const signingKey = config.relaySigningKey;
  if (!url || !signingKey) return undefined;
  const identity = Buffer.from(signingKey, 'base64');
  const privateKey = createPrivateKey({ key: identity, format: 'der', type: 'pkcs8' });
  const { x } = createPublicKey(privateKey).export({ format: 'jwk' });
  if (privateKey.asymmetricKeyType !== 'ed25519' || !x) throw new Error('Invalid relay signing key');
  const hostPublicKey = Buffer.from(x, 'base64url').toString('hex');
  const derive = (context: string) => createHmac('sha256', identity).update(`${RELAY_PROTOCOL}:${context}`).digest('hex');
  const token = derive('host-ownership');
  const key = derive('client-access');
  const room = createHash('sha256').update(token).digest('hex').slice(0, 32);
  return {
    route: { url, room, key, hostPublicKey },
    host: { url, room, token, key, signingKey, joinToken: relayJoinToken(key),
      ...(config.relayRegistrationToken ? { registrationToken: config.relayRegistrationToken } : {}) },
  };
}

function effectiveWebRtcUrl(config: PersistedRemoteAccessConfig): string {
  return config.webRtcSignalingUrl ?? DEFAULT_WEBRTC_SIGNALING_URL;
}

function withWebRtcIdentity(config: PersistedRemoteAccessConfig): PersistedRemoteAccessConfig {
  if (!effectiveWebRtcUrl(config) || config.webRtcSigningKey) return config;
  const { privateKey } = generateKeyPairSync('ed25519');
  return { ...config, webRtcSigningKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') };
}

function buildWebRtcRegistration(config: PersistedRemoteAccessConfig): {
  route: Required<RemoteWebRtcRoute>;
  host: Omit<WebRtcHostConfig, 'localPort'>;
} | undefined {
  const signalingUrl = effectiveWebRtcUrl(config);
  const { webRtcSigningKey: signingKey, webRtcRegistrationToken: token } = config;
  if (!signalingUrl || !signingKey || (!token && signalingUrl !== DEFAULT_WEBRTC_SIGNALING_URL)) return undefined;
  const identity = Buffer.from(signingKey, 'base64');
  const privateKey = createPrivateKey({ key: identity, format: 'der', type: 'pkcs8' });
  const { x } = createPublicKey(privateKey).export({ format: 'jwk' });
  if (privateKey.asymmetricKeyType !== 'ed25519' || !x) throw new Error('Invalid WebRTC signing key');
  const hostPublicKey = Buffer.from(x, 'base64url').toString('hex');
  // The QR only receives the client key. Each HMAC context derives a separate capability.
  const derive = (context: string) => createHmac('sha256', identity).update(`${WEBRTC_CHANNEL_LABEL}:${context}`).digest();
  const ownershipToken = derive('host-registration');
  const key = derive('client-access');
  const room = createHash('sha256').update(ownershipToken).digest('hex').slice(0, 32);
  return {
    route: { signalingUrl, room, hostPublicKey, key: key.toString('hex') },
    host: {
      signalingUrl, room, signingKey, key: key.toString('hex'),
      registrationToken: token || ownershipToken.toString('hex'),
      joinToken: createHmac('sha256', key).update(WEBRTC_JOIN_TOKEN_CONTEXT).digest('hex'),
    },
  };
}

const DEFAULT_CONFIG = (): PersistedRemoteAccessConfig => ({
  version: 1,
  remoteMode: 'directory',
  enabled: false,
  port: DEFAULT_REMOTE_ACCESS_PORT,
  exposureMode: 'lan',
  machineLabel: hostname() || 'Pi Desktop',
  tailscaleServeEnabled: false,
  tailscaleServePort: DEFAULT_TAILSCALE_SERVE_PORT,
  cloudflareMode: 'off',
  cloudflareTunnelToken: '',
  cloudflarePublicHostname: '',
});

/**
 * A file written before directory mode existed names no mode. Keep whichever paid carriers it was
 * already running so existing WSS/WebRTC pairings survive the upgrade; the settings page offers
 * the switch once the updated phone app has paired again through the directory.
 */
function inferRemoteMode(config: PersistedRemoteAccessConfig): 'directory' | 'legacy' {
  const ready = withRelayIdentity(withWebRtcIdentity(config));
  try {
    return buildRelayRegistration(ready) || buildWebRtcRegistration(ready) ? 'legacy' : 'directory';
  } catch {
    return 'directory';
  }
}

function isPersistedConfig(value: unknown): value is PersistedRemoteAccessConfig {
  if (typeof value !== 'object' || value === null) return false;
  const c = value as Partial<PersistedRemoteAccessConfig>;
  return (
    c.version === 1 &&
    (c.remoteMode === undefined || c.remoteMode === 'directory' || c.remoteMode === 'legacy') &&
    (c.directoryUrl === undefined || typeof c.directoryUrl === 'string') &&
    (c.directoryRegistrationToken === undefined || typeof c.directoryRegistrationToken === 'string') &&
    (c.directorySigningKey === undefined || typeof c.directorySigningKey === 'string') &&
    typeof c.enabled === 'boolean' &&
    typeof c.port === 'number' &&
    Number.isInteger(c.port) &&
    c.port >= 1 &&
    c.port <= 65535 &&
    (c.exposureMode === 'local-only' || c.exposureMode === 'lan') &&
    typeof c.machineLabel === 'string' &&
    typeof c.tailscaleServeEnabled === 'boolean' &&
    typeof c.tailscaleServePort === 'number' &&
    (c.cloudflareMode === 'off' || c.cloudflareMode === 'quick' || c.cloudflareMode === 'named') &&
    typeof c.cloudflareTunnelToken === 'string' &&
    typeof c.cloudflarePublicHostname === 'string' &&
    (c.webRtcSignalingUrl === undefined || typeof c.webRtcSignalingUrl === 'string') &&
    (c.webRtcRegistrationToken === undefined || typeof c.webRtcRegistrationToken === 'string') &&
    (c.webRtcSigningKey === undefined || typeof c.webRtcSigningKey === 'string') &&
    (c.relayUrl === undefined || typeof c.relayUrl === 'string') &&
    (c.relayRegistrationToken === undefined || typeof c.relayRegistrationToken === 'string') &&
    (c.relaySigningKey === undefined || typeof c.relaySigningKey === 'string')
  );
}

/** On-disk form: the tunnel token is never written in clear. */
function toStoredConfig(config: PersistedRemoteAccessConfig): PersistedRemoteAccessConfig {
  return {
    ...config,
    cloudflareTunnelToken: encryptSecret(config.cloudflareTunnelToken),
    ...(config.directorySigningKey ? { directorySigningKey: encryptSecret(config.directorySigningKey) } : {}),
    ...(config.directoryRegistrationToken ? { directoryRegistrationToken: encryptSecret(config.directoryRegistrationToken) } : {}),
    ...(config.webRtcSigningKey ? { webRtcSigningKey: encryptSecret(config.webRtcSigningKey) } : {}),
    ...(config.webRtcRegistrationToken ? { webRtcRegistrationToken: encryptSecret(config.webRtcRegistrationToken) } : {}),
    ...(config.relaySigningKey ? { relaySigningKey: encryptSecret(config.relaySigningKey) } : {}),
    ...(config.relayRegistrationToken ? { relayRegistrationToken: encryptSecret(config.relayRegistrationToken) } : {}),
  };
}

function sanitizeMachineLabel(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  return cleaned || fallback;
}

function normalizeCloudflarePublicHostname(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f\s]/g, '').replace(/\/+$/, '').slice(0, 253);
  if (!cleaned) return '';
  const hasScheme = /^https?:\/\//i.test(cleaned);
  let parsed: URL;
  try {
    parsed = new URL(hasScheme ? cleaned : `https://${cleaned}`);
  } catch {
    throw new Error('Cloudflare 公网域名格式无效 / Invalid Cloudflare public hostname');
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    (parsed.pathname !== '/' && parsed.pathname !== '') ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error('Cloudflare 公网域名格式无效 / Invalid Cloudflare public hostname');
  }
  return hasScheme ? `${parsed.protocol}//${parsed.host}` : parsed.host;
}

const PAIRING_QR_TARGET_MAX_BYTES = 320;

/**
 * Builds a pairing URL whose UTF-8 byte length stays compact for QR scanning even
 * when `machineLabel` contains many non-ASCII characters (each percent-encodes to 9 bytes).
 * The full desktop label is still delivered in the pairing response descriptor.
 */
function buildCompactRemotePairingUrl(input: Parameters<typeof buildRemotePairingUrl>[0]): string {
  const full = buildRemotePairingUrl(input);
  if (Buffer.byteLength(full, 'utf8') <= PAIRING_QR_TARGET_MAX_BYTES || !input.label?.trim()) {
    return full;
  }
  const chars = [...input.label.trim()];
  let lo = 0;
  let hi = chars.length;
  let best = buildRemotePairingUrl({ ...input, label: undefined });
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidateLabel = mid > 0 ? chars.slice(0, mid).join('') : undefined;
    const candidate = buildRemotePairingUrl({
      ...input,
      label: candidateLabel,
    });
    if (Buffer.byteLength(candidate, 'utf8') <= PAIRING_QR_TARGET_MAX_BYTES) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function normalizeConfigPatch(
  current: PersistedRemoteAccessConfig,
  patch: unknown,
): PersistedRemoteAccessConfig {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    throw new Error('远程访问配置参数无效 / Invalid remote access configuration');
  }
  const input = patch as Partial<UiRemoteAccessConfig>;
  const remoteMode = input.remoteMode ?? current.remoteMode ?? 'directory';
  if (remoteMode !== 'directory' && remoteMode !== 'legacy') throw new Error('Invalid remote mode');
  const directoryUrl = typeof input.directoryUrl === 'string'
    ? input.directoryUrl.trim() && normalizeDirectoryRoute({ url: input.directoryUrl.trim(), publicKey: '0'.repeat(64), readToken: '0'.repeat(64) }).url
    : current.directoryUrl;
  const directoryTokenInput = typeof input.directoryRegistrationToken === 'string' ? input.directoryRegistrationToken.trim() : undefined;
  if (directoryTokenInput && !/^[A-Za-z0-9_.-]{32,256}$/.test(directoryTokenInput)) throw new Error('地址同步注册密钥需要 32–256 个字母、数字、下划线、点或连字符');
  const directoryRegistrationToken = directoryTokenInput ?? ((directoryUrl ?? DEFAULT_DIRECTORY_URL) === effectiveDirectoryUrl(current) ? current.directoryRegistrationToken : undefined);
  const port = input.port === undefined ? current.port : Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('端口无效（1-65535）/ Invalid port (1-65535)');
  }
  const tailscaleServePort =
    input.tailscaleServePort === undefined ? current.tailscaleServePort : Number(input.tailscaleServePort);
  if (!Number.isInteger(tailscaleServePort) || tailscaleServePort < 1 || tailscaleServePort > 65535) {
    throw new Error('Tailscale Serve 端口无效（1-65535）/ Invalid Tailscale Serve port');
  }
  const exposureMode: RemoteExposureMode =
    input.exposureMode === 'local-only' || input.exposureMode === 'lan'
      ? input.exposureMode
      : current.exposureMode;
  const cloudflareMode: RemoteCloudflareMode =
    input.cloudflareMode === 'off' || input.cloudflareMode === 'quick' || input.cloudflareMode === 'named'
      ? input.cloudflareMode
      : current.cloudflareMode;
  let cloudflareTunnelToken = current.cloudflareTunnelToken;
  if (typeof input.cloudflareTunnelToken === 'string') {
    if (/[\u0000-\u001f\u007f]/.test(input.cloudflareTunnelToken)) {
      throw new Error('Cloudflare Tunnel Token 包含非法控制字符 / Invalid control character in tunnel token');
    }
    cloudflareTunnelToken = input.cloudflareTunnelToken.trim();
  }
  const cloudflarePublicHostname =
    typeof input.cloudflarePublicHostname === 'string'
      ? normalizeCloudflarePublicHostname(input.cloudflarePublicHostname)
      : current.cloudflarePublicHostname;

  const webRtcSignalingUrl = typeof input.webRtcSignalingUrl === 'string'
    ? input.webRtcSignalingUrl.trim() && normalizeWebRtcSignalingUrl(input.webRtcSignalingUrl)
    : current.webRtcSignalingUrl;
  const effectiveUrl = webRtcSignalingUrl ?? DEFAULT_WEBRTC_SIGNALING_URL;
  const tokenInput = typeof input.webRtcRegistrationToken === 'string' ? input.webRtcRegistrationToken.trim() : '';
  if (tokenInput && !/^[A-Za-z0-9_.-]{32,256}$/.test(tokenInput)) {
    throw new Error('WebRTC 注册密钥需要 32–256 个字母、数字、下划线、点或连字符');
  }
  const savedToken = effectiveUrl === effectiveWebRtcUrl(current) ? current.webRtcRegistrationToken : undefined;
  const webRtcRegistrationToken = tokenInput || savedToken;
  if (remoteMode === 'legacy' && effectiveUrl && effectiveUrl !== DEFAULT_WEBRTC_SIGNALING_URL && !webRtcRegistrationToken) {
    throw new Error('请填写 VPS 的 WebRTC 注册密钥');
  }
  const relayUrl = typeof input.relayUrl === 'string'
    ? input.relayUrl.trim() && normalizeRelayUrl(input.relayUrl) : current.relayUrl;
  const effectiveRelay = relayUrl ?? DEFAULT_RELAY_URL;
  const relayTokenInput = typeof input.relayRegistrationToken === 'string' ? input.relayRegistrationToken.trim() : '';
  if (relayTokenInput && !/^[A-Za-z0-9_.-]{32,256}$/.test(relayTokenInput)) throw new Error('中继注册密钥需要 32–256 个字母、数字、下划线、点或连字符');
  const relayRegistrationToken = relayTokenInput || (effectiveRelay === effectiveRelayUrl(current) ? current.relayRegistrationToken : undefined);
  return withDirectoryIdentity(withRelayIdentity(withWebRtcIdentity({
    version: 1,
    remoteMode,
    ...(directoryUrl !== undefined ? { directoryUrl } : {}),
    ...(directoryRegistrationToken ? { directoryRegistrationToken } : {}),
    ...(current.directorySigningKey ? { directorySigningKey: current.directorySigningKey } : {}),
    enabled: typeof input.enabled === 'boolean' ? input.enabled : current.enabled,
    port,
    exposureMode,
    machineLabel: sanitizeMachineLabel(input.machineLabel, current.machineLabel),
    tailscaleServeEnabled:
      typeof input.tailscaleServeEnabled === 'boolean'
        ? input.tailscaleServeEnabled
        : current.tailscaleServeEnabled,
    tailscaleServePort,
    cloudflareMode,
    cloudflareTunnelToken,
    cloudflarePublicHostname,
    ...(webRtcSignalingUrl !== undefined && !(webRtcSignalingUrl && webRtcSignalingUrl === DEFAULT_WEBRTC_SIGNALING_URL && !webRtcRegistrationToken)
      ? { webRtcSignalingUrl } : {}),
    ...(webRtcRegistrationToken ? { webRtcRegistrationToken } : {}),
    ...(current.webRtcSigningKey ? { webRtcSigningKey: current.webRtcSigningKey } : {}),
    ...(relayUrl !== undefined ? { relayUrl } : {}),
    ...(relayRegistrationToken ? { relayRegistrationToken } : {}),
    ...(current.relaySigningKey ? { relaySigningKey: current.relaySigningKey } : {}),
  })));
}

export interface RemoteAccessController {
  getState(): UiRemoteAccessState;
  isRunning(): boolean;
  hasOperatingClients(): boolean;
  broadcastAgentEvent(envelope: AgentEventEnvelope): void;
  broadcastExtensionDialog(request: UiExtensionDialogRequest): void;
  broadcastExtensionDialogClosed(id: string): void;
  dispose(): Promise<void>;
}

export function registerRemoteAccessIpc(options: {
  readonly userDataDir: string;
  readonly appVersion: () => string;
  readonly getInitialSnapshot: () => Promise<AgentSnapshot>;
  readonly getPendingDialogs: () => UiExtensionDialogRequest[];
  readonly handlers: RemoteRpcHandlers;
  readonly requireTrustedSender: (event: IpcMainInvokeEvent) => void;
  readonly isMainWindow?: (win: Electron.BrowserWindow) => boolean;
  readonly onServerStopped?: () => void | Promise<void>;
}): RemoteAccessController {
  const configPath = join(options.userDataDir, 'remote-access.json');
  const authPath = join(options.userDataDir, 'remote-access-auth.json');
  const managedBinDir = join(options.userDataDir, 'bin');

  let config: PersistedRemoteAccessConfig;
  let legacyPlainToken = false;
  let unnamedRemoteMode = false;
  try {
    const { webRtcKey: _legacyWebRtcKey, ...stored } = readStateFile(configPath, DEFAULT_CONFIG, isPersistedConfig);
    // Files written before encryption hold the raw token; read it once, then rewrite it encrypted.
    legacyPlainToken = stored.cloudflareTunnelToken.length > 0 && !isEncodedSecret(stored.cloudflareTunnelToken);
    config = {
      ...stored,
      cloudflareTunnelToken: legacyPlainToken ? stored.cloudflareTunnelToken : decryptSecret(stored.cloudflareTunnelToken),
      ...(stored.directoryRegistrationToken ? { directoryRegistrationToken: decryptSecret(stored.directoryRegistrationToken) } : {}),
      ...(stored.directorySigningKey ? { directorySigningKey: decryptSecret(stored.directorySigningKey) } : {}),
      ...(stored.webRtcRegistrationToken ? { webRtcRegistrationToken: decryptSecret(stored.webRtcRegistrationToken) } : {}),
      ...(stored.webRtcSigningKey ? { webRtcSigningKey: decryptSecret(stored.webRtcSigningKey) } : {}),
      ...(stored.relayRegistrationToken ? { relayRegistrationToken: decryptSecret(stored.relayRegistrationToken) } : {}),
      ...(stored.relaySigningKey ? { relaySigningKey: decryptSecret(stored.relaySigningKey) } : {}),
    };
  } catch {
    config = DEFAULT_CONFIG();
  }
  if (config.remoteMode === undefined) {
    config = { ...config, remoteMode: inferRemoteMode(config) };
    unnamedRemoteMode = true;
  }
  if (config.enabled) config = withDirectoryIdentity(withRelayIdentity(withWebRtcIdentity(config)));

  const authStore = new RemoteAuthStore(authPath);
  let server: RemoteServerHandle | null = null;
  let webRtcRegistration: ReturnType<typeof buildWebRtcRegistration>;
  let relayRegistration: ReturnType<typeof buildRelayRegistration>;
  let lastError: string | null = null;
  let lastEndpointsKey = '';
  let tailscaleStatus: UiRemoteTailscaleStatus = {
    available: false,
    running: false,
    active: false,
    magicDnsName: null,
    tailnetIpv4: null,
    httpsEnabled: null,
    url: null,
    error: null,
  };
  let disposed = false;
  let opQueue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const next = opQueue.catch(() => {}).then(work);
    opQueue = next;
    return next;
  };
  if (legacyPlainToken || unnamedRemoteMode) {
    // Queued with config writes so a later settings change can never be overwritten by the migration.
    void serialize(() => writeStateFileAsync(configPath, toStoredConfig(config))).catch((error: unknown) => {
      console.error('远程访问配置迁移失败 / failed to migrate the stored remote access configuration:', error);
    });
  }

  const emitState = () => {
    if (disposed) return;
    const current = buildState();
    broadcastToRenderers(REMOTE_ACCESS_CHANNELS.changed, current, options.isMainWindow);
    const directEndpoints = current.endpoints.filter((endpoint) => endpoint.kind !== 'webrtc' && endpoint.kind !== 'relay');
    const endpointsKey = directEndpoints.map((e) => e.httpBaseUrl).join('|');
    if (endpointsKey !== lastEndpointsKey) {
      lastEndpointsKey = endpointsKey;
      server?.broadcastEvent({
        channel: 'endpoints-changed',
        payload: { directEndpoints },
      });
    }
  };

  const cloudflared = new CloudflaredManager(managedBinDir, () => {
    syncDirectory();
    emitState();
  });
  const webRtc = new WebRtcHost(emitState);
  const relay = new RelayHost(emitState);
  const directory = new DirectoryPublisher(emitState);
  const syncDirectory = () => {
    const url = effectiveDirectoryUrl(config);
    if (disposed || !config.enabled || !server || !isDirectoryMode(config) || !url || !config.directorySigningKey) {
      void directory.stop();
      return;
    }
    const cf = cloudflared.getStatus();
    directory.setConfig({ url, signingKey: config.directorySigningKey, environmentId: authStore.environmentId,
      registrationToken: config.directoryRegistrationToken,
      origin: cf.status === 'running' && cf.url?.startsWith('https://') ? cf.url : null });
  };

  const unsubscribeAuth = authStore.onChanged(() => {
    emitState();
  });

  const computeEndpoints = (): RemoteAdvertisedEndpoint[] => {
    if (!server) return [];
    return buildAdvertisedEndpoints({
      port: server.port,
      exposureMode: config.exposureMode,
      addresses: discoverHostAddresses(),
      tailscaleHttpsUrl: tailscaleStatus.active ? tailscaleStatus.url : null,
      cloudflareUrl: cloudflared.getStatus().status === 'running' ? cloudflared.getStatus().url : null,
    });
  };

  const pairingEndpoints = (): RemoteAdvertisedEndpoint[] => {
    let endpoints = computeEndpoints();
    if (isDirectoryMode(config)) {
      const preferred = endpoints.find((endpoint) => endpoint.kind === 'cloudflare') ?? endpoints.find((endpoint) => endpoint.isDefault);
      return endpoints.map((endpoint) => ({ ...endpoint, isDefault: endpoint === preferred }));
    }
    const route = webRtcRegistration?.route;
    if (server && route && webRtc.getStatus().status === 'online') {
      const origin = webRtcRemoteOrigin(route.room);
      const hasNetwork = endpoints.some((endpoint) => endpoint.kind !== 'loopback');
      const preferWebRtc = route.signalingUrl === DEFAULT_WEBRTC_SIGNALING_URL;
      if (preferWebRtc) endpoints = endpoints.map((endpoint) => ({ ...endpoint, isDefault: false }));
      endpoints.unshift({
        id: `webrtc:${route.room}`,
        kind: 'webrtc',
        label: 'WebRTC',
        httpBaseUrl: origin,
        wsBaseUrl: origin.replace(/^https:/, 'wss:'),
        isHttps: true,
        isDefault: preferWebRtc || !hasNetwork,
      });
    }
    const relayRoute = relayRegistration?.route;
    if (server && relayRoute && relay.getStatus().status === 'online') {
      const origin = relayRemoteOrigin(relayRoute.room);
      endpoints = endpoints.map((endpoint) => ({ ...endpoint, isDefault: false }));
      endpoints.unshift({ id: `relay:${relayRoute.room}`, kind: 'relay', label: 'WSS Relay',
        httpBaseUrl: origin, wsBaseUrl: origin.replace(/^https:/, 'wss:'), isHttps: true, isDefault: true });
    }
    return endpoints;
  };

  const getDescriptor = (): RemoteEnvironmentDescriptor => ({
    environmentId: authStore.environmentId,
    label: config.machineLabel,
    appVersion: options.appVersion(),
    platform: process.platform,
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    capabilities: {
      bearer: true,
      wsTickets: true,
      scopes: true,
      directEndpoints: true,
      fileBrowse: true,
      gitDiff: true,
      backgroundTasks: true,
      transportHandoff: 'standby-v1',
    },
    directEndpoints: computeEndpoints(),
  });

  const redactedConfig = (): UiRemoteAccessConfig => ({
    remoteMode: config.remoteMode ?? 'directory',
    directoryUrl: effectiveDirectoryUrl(config),
    defaultDirectoryUrl: DEFAULT_DIRECTORY_URL,
    hasDirectoryRegistrationToken: Boolean(config.directoryRegistrationToken),
    enabled: config.enabled,
    port: config.port,
    exposureMode: config.exposureMode,
    machineLabel: config.machineLabel,
    tailscaleServeEnabled: config.tailscaleServeEnabled,
    tailscaleServePort: config.tailscaleServePort,
    cloudflareMode: config.cloudflareMode,
    hasCloudflareTunnelToken: config.cloudflareTunnelToken.length > 0,
    cloudflarePublicHostname: config.cloudflarePublicHostname,
    webRtcSignalingUrl: effectiveWebRtcUrl(config),
    defaultWebRtcSignalingUrl: DEFAULT_WEBRTC_SIGNALING_URL,
    hasWebRtcRegistrationToken: Boolean(config.webRtcRegistrationToken),
    relayUrl: effectiveRelayUrl(config),
    defaultRelayUrl: DEFAULT_RELAY_URL,
    hasRelayRegistrationToken: Boolean(config.relayRegistrationToken),
  });

  const buildState = (): UiRemoteAccessState => ({
    config: redactedConfig(),
    environmentId: authStore.environmentId,
    running: server !== null,
    bindHost: server?.bindHost ?? null,
    port: server?.port ?? null,
    endpoints: pairingEndpoints(),
    tailscale: tailscaleStatus,
    cloudflare: cloudflared.getStatus(),
    webRtc: webRtc.getStatus(),
    relay: relay.getStatus(),
    directory: directory.getStatus(),
    pairingGrants: authStore.listPairingGrants(),
    sessions: authStore.listSessions(),
    error: lastError,
  });

  async function applyConfigInternal(next: PersistedRemoteAccessConfig): Promise<UiRemoteAccessState> {
    if (disposed) return buildState();
    const previous = config;
    await writeStateFileAsync(configPath, toStoredConfig(next));
    // A failed write must not change the base for the next settings patch or
    // hide which ports/tunnels are still running under the previous config.
    config = next;
    if (disposed) return buildState();
    lastError = null;

    const bindHost = next.exposureMode === 'lan' ? '0.0.0.0' : '127.0.0.1';
    const needServerRestart =
      !next.enabled ||
      server === null ||
      server.port !== next.port ||
      server.bindHost !== bindHost;

    if (needServerRestart && server) {
      await directory.stop();
      webRtc.stop();
      relay.stop();
      const stopping = server;
      server = null;
      try { await stopping.stop(); }
      finally { await options.onServerStopped?.(); }
    }

    if (!next.enabled) {
      await directory.stop();
      webRtcRegistration = undefined;
      relayRegistration = undefined;
      webRtc.stop();
      relay.stop();
      await cloudflared.stop();
      if (tailscaleStatus.active || previous.tailscaleServeEnabled) {
        await disableTailscaleServe({ servePort: previous.tailscaleServePort });
        tailscaleStatus = await probeTailscaleStatus();
      }
      emitState();
      return buildState();
    }

    let serverStartedNow = false;
    if (!server) {
      try {
        server = await createRemoteServer(
          { bindHost, port: next.port },
          {
            authStore,
            getDescriptor,
            getInitialSnapshot: options.getInitialSnapshot,
            getPendingDialogs: options.getPendingDialogs,
            handlers: options.handlers,
            getIdentityProof: (origin, nonce) => {
              if (!isDirectoryMode(config) || !config.directorySigningKey ||
                  !computeEndpoints().some((endpoint) => endpoint.httpBaseUrl === origin)) return null;
              return createDirectoryIdentityProof({ signingKey: config.directorySigningKey, environmentId: authStore.environmentId }, origin, nonce);
            },
          },
        );
        serverStartedNow = true;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        await cloudflared.stop();
        if (tailscaleStatus.active || previous.tailscaleServeEnabled) {
          await disableTailscaleServe({ servePort: previous.tailscaleServePort }).catch(() => {});
          tailscaleStatus = await probeTailscaleStatus().catch(() => ({ ...tailscaleStatus, active: false, url: null }));
        }
        emitState();
        return buildState();
      }
    }

    if (disposed) return buildState();
    // Directory mode never opens either billable carrier, even for old saved settings.
    relayRegistration = isDirectoryMode(next) ? undefined : buildRelayRegistration(next);
    if (relayRegistration) relay.setConfig({ ...relayRegistration.host, localPort: server.port });
    else relay.stop();
    webRtcRegistration = isDirectoryMode(next) ? undefined : buildWebRtcRegistration(next);
    if (webRtcRegistration) {
      webRtc.setConfig({ ...webRtcRegistration.host, localPort: server.port });
    } else {
      webRtc.stop();
    }

    // Reconcile Tailscale Serve (only when settings changed, server restarted, or active state drifted)
    const tailscaleChanged =
      serverStartedNow ||
      previous.enabled !== next.enabled ||
      previous.port !== next.port ||
      previous.tailscaleServeEnabled !== next.tailscaleServeEnabled ||
      previous.tailscaleServePort !== next.tailscaleServePort;

    if (next.tailscaleServeEnabled) {
      if (tailscaleChanged || !tailscaleStatus.active) {
        if (previous.tailscaleServeEnabled && previous.tailscaleServePort !== next.tailscaleServePort) {
          await disableTailscaleServe({ servePort: previous.tailscaleServePort });
        }
        tailscaleStatus = await enableTailscaleServe({
          localPort: server.port,
          servePort: next.tailscaleServePort,
        });
      }
    } else if (tailscaleChanged || tailscaleStatus.active) {
      if (tailscaleStatus.active || previous.tailscaleServeEnabled) {
        await disableTailscaleServe({ servePort: previous.tailscaleServePort });
      }
      tailscaleStatus = await probeTailscaleStatus();
    }

    if (disposed) return buildState();

    // Reconcile Cloudflare Tunnel only when tunnel config or local server port changed,
    // so unrelated edits (like machineLabel or Tailscale toggles) do not tear down a live Quick Tunnel.
    const cfStatus = cloudflared.getStatus();
    const cfConfigChanged =
      serverStartedNow ||
      previous.enabled !== next.enabled ||
      previous.port !== next.port ||
      previous.cloudflareMode !== next.cloudflareMode ||
      previous.cloudflareTunnelToken !== next.cloudflareTunnelToken ||
      previous.cloudflarePublicHostname !== next.cloudflarePublicHostname ||
      cfStatus.mode !== next.cloudflareMode ||
      (next.cloudflareMode !== 'off' && cfStatus.status === 'off');

    if (cfConfigChanged) {
      await cloudflared.applyConfig({
        mode: next.cloudflareMode,
        localPort: server.port,
        tunnelToken: next.cloudflareTunnelToken,
        publicHostname: next.cloudflarePublicHostname,
      });
    }

    syncDirectory();
    emitState();
    return buildState();
  }

  handleRendererInvoke(REMOTE_ACCESS_CHANNELS.getState, async (event) => {
    options.requireTrustedSender(event);
    await Promise.all([
      cloudflared.refreshBinaryInfo().catch(() => {}),
      tailscaleStatus.active || config.tailscaleServeEnabled
        ? Promise.resolve()
        : probeTailscaleStatus().then((status) => {
            // Re-check after awaiting so an overlapping enableTailscaleServe cannot be clobbered.
            if (!disposed && !tailscaleStatus.active && !config.tailscaleServeEnabled) {
              tailscaleStatus = status;
            }
          }).catch(() => {}),
    ]);
    return buildState();
  });

  handleRendererInvoke(REMOTE_ACCESS_CHANNELS.setConfig, (event, patch: unknown) => {
    options.requireTrustedSender(event);
    return serialize(() => {
      if (disposed) return Promise.resolve(buildState());
      const next = normalizeConfigPatch(config, patch);
      return applyConfigInternal(next);
    });
  });

  handleRendererInvoke(REMOTE_ACCESS_CHANNELS.createPairing, (event, input: unknown) => {
    options.requireTrustedSender(event);
    return serialize(async (): Promise<RemotePairingCreated> => {
      if (disposed || !server) {
        throw new Error('请先启动远程访问服务 / Enable Remote Access before creating a pairing code');
      }
      const req = (typeof input === 'object' && input !== null ? input : {}) as Partial<CreateRemotePairingInput>;
      const role = req.role === 'read-only' ? 'read-only' : 'full';
      const endpoints = pairingEndpoints();
      const requestedUrl = typeof req.endpointUrl === 'string' ? req.endpointUrl.trim().replace(/\/+$/, '') : '';
      const requested = endpoints.find((e) => e.httpBaseUrl === requestedUrl);
      if (!requested && requestedUrl.endsWith('.webrtc.invalid')) throw new Error('WebRTC 信令尚未连通');
      if (!requested && requestedUrl.endsWith('.relay.invalid')) throw new Error('WSS 中继尚未连通');
      const endpoint = requested ??
        endpoints.find((e) => e.isDefault) ?? endpoints.find((e) => e.kind !== 'loopback') ?? endpoints[0];
      const chosenEndpoint = endpoint?.httpBaseUrl;
      if (!chosenEndpoint) {
        throw new Error('没有可用的访问地址 / No reachable endpoint is available');
      }
      if (isDirectoryMode(config) && endpoint?.kind === 'cloudflare' && !effectiveDirectoryUrl(config)) {
        throw new Error('请先配置地址同步服务器 / Configure the address directory before pairing over Cloudflare');
      }
      if (isDirectoryMode(config) && effectiveDirectoryUrl(config) && !chosenEndpoint.startsWith('https://')) {
        throw new Error('请先启用 Cloudflare，或选择 HTTPS 地址配对 / Enable Cloudflare or select an HTTPS pairing address');
      }
      const { grant, code } = await authStore.createPairingGrant({
        label: typeof req.label === 'string' ? req.label : undefined,
        role,
        expiresInMinutes: typeof req.expiresInMinutes === 'number' ? req.expiresInMinutes : undefined,
      });
      return {
        grant,
        code,
        endpointUrl: chosenEndpoint,
        pairingUrl: buildCompactRemotePairingUrl({
          endpointUrl: chosenEndpoint,
          code,
          environmentId: authStore.environmentId,
          label: config.machineLabel,
          ...(isDirectoryMode(config) && effectiveDirectoryUrl(config) && config.directorySigningKey
            ? { directory: directoryRoute(effectiveDirectoryUrl(config), config.directorySigningKey) } : {}),
          ...(endpoint?.kind === 'webrtc' ? { webRtc: webRtcRegistration?.route } : {}),
          ...(endpoint?.kind === 'relay' ? { relay: relayRegistration?.route } : {}),
          ...(endpoint?.kind === 'relay' && webRtc.getStatus().status === 'online' && webRtcRegistration
            ? { webRtcUpgrade: webRtcRegistration.route } : {}),
        }),
      };
    });
  });

  // Auth revocations run immediately outside the tunnel opQueue so a slow tunnel
  // operation or cloudflared download can never delay kicking out a revoked device.
  handleRendererInvoke(REMOTE_ACCESS_CHANNELS.revokePairing, async (event, grantId: unknown) => {
    options.requireTrustedSender(event);
    if (typeof grantId !== 'string' || !grantId) throw new Error('配对码 ID 无效');
    await authStore.revokePairingGrant(grantId);
    return buildState();
  });

  handleRendererInvoke(REMOTE_ACCESS_CHANNELS.revokeSession, async (event, sessionId: unknown) => {
    options.requireTrustedSender(event);
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效');
    await authStore.revokeSession(sessionId);
    return buildState();
  });

  handleRendererInvoke(REMOTE_ACCESS_CHANNELS.revokeAllSessions, async (event) => {
    options.requireTrustedSender(event);
    await authStore.revokeAllSessions();
    return buildState();
  });

  // Downloads run outside opQueue with their own single-flight + AbortController so
  // they cannot deadlock config edits, revocations, or app quit.
  handleRendererInvoke(REMOTE_ACCESS_CHANNELS.installCloudflared, async (event) => {
    options.requireTrustedSender(event);
    if (disposed) return buildState();
    await cloudflared.install();
    return buildState();
  });

  handleRendererInvoke(REMOTE_ACCESS_CHANNELS.refreshNetwork, (event) => {
    options.requireTrustedSender(event);
    return serialize(async () => {
      if (disposed) return buildState();
      await cloudflared.refreshBinaryInfo();
      if (!disposed && !tailscaleStatus.active && !config.tailscaleServeEnabled) {
        tailscaleStatus = await probeTailscaleStatus();
      }
      emitState();
      return buildState();
    });
  });

  // Auto-start at boot only when explicitly enabled (zero startup overhead when off)
  if (config.enabled) {
    void serialize(() => applyConfigInternal(config)).catch((error: unknown) => {
      console.error('远程访问服务启动失败 / remote access failed to start:', error);
    });
  }

  return {
    getState: buildState,
    isRunning: () => server !== null,
    hasOperatingClients() {
      return (server?.activeSocketCount('chat:operate') ?? 0) > 0;
    },
    broadcastAgentEvent(envelope) {
      server?.broadcastEvent({ channel: 'agent-event', payload: envelope });
    },
    broadcastExtensionDialog(request) {
      server?.broadcastEvent({ channel: 'extension-dialog', payload: request });
    },
    broadcastExtensionDialogClosed(id) {
      server?.broadcastEvent({ channel: 'extension-dialog-closed', payload: { id } });
    },
    async dispose() {
      disposed = true;
      unsubscribeAuth();
      webRtc.stop();
      relay.stop();
      await directory.stop();
      cloudflared.abortInstall();
      await serialize(async () => {
        await cloudflared.stop();
        if (tailscaleStatus.active) {
          await disableTailscaleServe({ servePort: config.tailscaleServePort }).catch(() => {});
        }
        if (server) {
          await server.stop();
          server = null;
        }
        await authStore.flush();
      });
    },
  };
}
