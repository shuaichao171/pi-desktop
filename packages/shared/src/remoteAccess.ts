/**
 * @pidesktop/shared — Remote mobile access contracts (wire protocol + desktop IPC).
 *
 * Inspired by T3 Code's decoupled Server–Client remote model:
 * - Desktop keeps all agent processes, files, git, and session state local.
 * - Clients connect over HTTP + WebSocket via LAN, Tailscale HTTPS, or Cloudflare Tunnel.
 * - Long-lived session tokens never appear in WebSocket URLs; clients mint short-lived
 *   single-use WebSocket tickets over authenticated HTTP first.
 * - Every RPC method declares and enforces a fine-grained scope on the server.
 */

import type {
  AgentEventEnvelope,
  AgentSnapshot,
  UiAttachment,
  UiExtensionDialogRequest,
  UiExtensionDialogResponse,
  UiFileDiff,
  UiFileDiffScope,
  UiHistoryPage,
  UiModelSummary,
  UiNewSessionReceipt,
  UiSessionListPage,
  UiSessionStats,
  UiSessionSummary,
  UiThinkingLevel,
  WorkspaceBranches,
  WorkspaceEntry,
  WorkspaceGitStatus,
} from './index.ts';
import { normalizeDirectoryRoute, type RemoteDirectoryRoute } from './remoteDirectoryRoute.ts';
import type { UiAgentDescriptor, UiAgentStatus } from './agentRuntimes.ts';
import type { UiInputQueue, UiInputQueueScope, UiInputReceipt, UiPdfInputRequest, UiPdfInputResult } from './inputFeatures.ts';
import { normalizeWebRtcSignalingUrl, WEBRTC_KEY_PATTERN, WEBRTC_ROOM_PATTERN, webRtcRemoteOrigin, type RemoteWebRtcRoute } from './remoteWebRtc.ts';
import { normalizeRelayUrl, relayRemoteOrigin, type RemoteRelayRoute } from './remoteRelay.ts';

export const REMOTE_PROTOCOL_VERSION = 1;
export const REMOTE_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

/** A pending hello or route handoff must either deliver the full event sequence
 * or start over. Bound the serialized UTF-16 length as well as the count so
 * large snapshots cannot accumulate behind a slow transfer. */
export class PendingRemoteEvents<T> {
  private events: T[] = [];
  private units = 0;

  tryPush(event: T, serializedLength: number): boolean {
    if (this.events.length >= 500 || this.units + serializedLength > 16 * 1024 * 1024) return false;
    this.events.push(event);
    this.units += serializedLength;
    return true;
  }

  drain(): T[] {
    const events = this.events;
    this.events = [];
    this.units = 0;
    return events;
  }
}

export const DEFAULT_REMOTE_ACCESS_PORT = 47910;
export const DEFAULT_TAILSCALE_SERVE_PORT = 443;
export const REMOTE_PAIRING_URL_SCHEME = 'pidesktop';
export const REMOTE_PAIRING_DEFAULT_TTL_MINUTES = 10;

export const REMOTE_ACCESS_CHANNELS = {
  getState: 'remote-access:get-state',
  setConfig: 'remote-access:set-config',
  createPairing: 'remote-access:create-pairing',
  revokePairing: 'remote-access:revoke-pairing',
  revokeSession: 'remote-access:revoke-session',
  revokeAllSessions: 'remote-access:revoke-all-sessions',
  installCloudflared: 'remote-access:install-cloudflared',
  refreshNetwork: 'remote-access:refresh-network',
  changed: 'remote-access:changed',
} as const;

/* ------------------------------------------------------------------ */
/* Permissions & Scopes                                               */
/* ------------------------------------------------------------------ */

export type RemoteAccessScope = 'chat:read' | 'chat:operate' | 'workspace:read';

export type RemoteAccessRole = 'full' | 'read-only';

export const REMOTE_ROLE_SCOPES: Record<RemoteAccessRole, readonly RemoteAccessScope[]> = {
  'read-only': ['chat:read', 'workspace:read'],
  full: ['chat:read', 'chat:operate', 'workspace:read'],
};

export function scopesForRemoteRole(role: RemoteAccessRole): RemoteAccessScope[] {
  return [...REMOTE_ROLE_SCOPES[role]];
}

/* ------------------------------------------------------------------ */
/* Advertised Endpoints & Environment Descriptor                      */
/* ------------------------------------------------------------------ */

export type RemoteEndpointKind = 'loopback' | 'lan' | 'tailscale' | 'cloudflare' | 'custom' | 'webrtc' | 'relay';

export interface RemoteAdvertisedEndpoint {
  readonly id: string;
  readonly kind: RemoteEndpointKind;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly isHttps: boolean;
  readonly isDefault?: boolean;
}

export interface RemoteCapabilities {
  /** Opt-in authenticated standby sockets and make-before-break handoff. */
  readonly transportHandoff?: 'standby-v1';
  readonly bearer: true;
  readonly wsTickets: true;
  readonly scopes: true;
  readonly directEndpoints: true;
  readonly fileBrowse: true;
  readonly gitDiff: true;
  readonly backgroundTasks: true;
}

export interface RemoteEnvironmentDescriptor {
  readonly environmentId: string;
  readonly label: string;
  readonly appVersion: string;
  readonly platform: string;
  readonly protocolVersion: number;
  readonly capabilities: RemoteCapabilities;
  readonly directEndpoints: readonly RemoteAdvertisedEndpoint[];
}

/**
 * Unauthenticated probe answer (`GET /.well-known/pidesktop/environment`). It may be
 * reachable from the public internet through a tunnel, so it only proves "this is Pi
 * Desktop environment X speaking protocol N": machine label, app version, platform and
 * LAN/tailnet addresses are revealed only to authenticated sessions.
 */
export type RemotePublicEnvironmentDescriptor = Pick<RemoteEnvironmentDescriptor, 'environmentId' | 'protocolVersion' | 'capabilities'>;

export function toPublicEnvironmentDescriptor(descriptor: RemoteEnvironmentDescriptor): RemotePublicEnvironmentDescriptor {
  return {
    environmentId: descriptor.environmentId,
    protocolVersion: descriptor.protocolVersion,
    capabilities: descriptor.capabilities,
  };
}

/* ------------------------------------------------------------------ */
/* Pairing & Sessions                                                 */
/* ------------------------------------------------------------------ */

export interface RemotePairingGrant {
  readonly id: string;
  readonly label: string;
  readonly role: RemoteAccessRole;
  readonly scopes: readonly RemoteAccessScope[];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
}

export interface RemotePairingCreated {
  readonly grant: RemotePairingGrant;
  /** Raw one-time secret; returned ONLY in the creation response and never stored in plaintext. */
  readonly code: string;
  readonly endpointUrl: string;
  /** Deep-link URI for QR scanning: pidesktop://pair?url=...&code=...&env=...&label=... */
  readonly pairingUrl: string;
}

export interface RemoteClientSession {
  readonly sessionId: string;
  readonly label: string;
  readonly deviceType: 'mobile' | 'tablet' | 'desktop' | 'unknown';
  readonly os: 'ios' | 'android' | 'macos' | 'windows' | 'linux' | 'unknown';
  readonly role: RemoteAccessRole;
  readonly scopes: readonly RemoteAccessScope[];
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly expiresAt: string;
  readonly connected: boolean;
  readonly connectedAt: string | null;
  readonly remoteAddress: string | null;
}

export interface RemotePairExchangeRequest {
  readonly code: string;
  readonly clientLabel?: string;
  readonly deviceType?: RemoteClientSession['deviceType'];
  readonly os?: RemoteClientSession['os'];
}

export interface RemotePairExchangeResponse {
  readonly accessToken: string;
  readonly sessionId: string;
  readonly environmentId: string;
  readonly label: string;
  readonly role: RemoteAccessRole;
  readonly scopes: readonly RemoteAccessScope[];
  readonly expiresAt: string;
  readonly descriptor: RemoteEnvironmentDescriptor;
}

export interface RemoteSessionInfoResponse {
  readonly authenticated: true;
  readonly sessionId: string;
  readonly role: RemoteAccessRole;
  readonly scopes: readonly RemoteAccessScope[];
  readonly expiresAt: string;
  readonly descriptor: RemoteEnvironmentDescriptor;
}

export interface RemoteWsTicketResponse {
  readonly ticket: string;
  readonly expiresAt: string;
}

/** Per-connection opt-in; old clients continue receiving inline attachments. */
export type RemoteAttachmentMode = 'on-demand-v1';
export type RemoteHistoryMode = 'recent-v1';
export interface RemoteWsTicketRequest {
  readonly deliveryMode?: 'standby-v1';
  readonly attachmentMode?: RemoteAttachmentMode;
  readonly historyMode?: RemoteHistoryMode;
}

/* ------------------------------------------------------------------ */
/* Desktop Configuration & Status                                     */
/* ------------------------------------------------------------------ */

export type RemoteExposureMode = 'local-only' | 'lan';
export type RemoteCloudflareMode = 'off' | 'quick' | 'named';

export interface UiRemoteAccessConfig {
  /** Directory is the default. Legacy carriers remain available only by explicit configuration. */
  readonly remoteMode?: 'directory' | 'legacy';
  readonly directoryUrl?: string;
  readonly defaultDirectoryUrl?: string;
  readonly directoryRegistrationToken?: string;
  readonly hasDirectoryRegistrationToken?: boolean;
  readonly enabled: boolean;
  readonly port: number;
  readonly exposureMode: RemoteExposureMode;
  readonly machineLabel: string;
  readonly tailscaleServeEnabled: boolean;
  readonly tailscaleServePort: number;
  readonly cloudflareMode: RemoteCloudflareMode;
  /** Write-only when saving; always omitted in state snapshots. */
  readonly cloudflareTunnelToken?: string;
  readonly hasCloudflareTunnelToken?: boolean;
  readonly cloudflarePublicHostname: string;
  readonly webRtcSignalingUrl?: string;
  readonly defaultWebRtcSignalingUrl?: string;
  /** Write-only host registration token for the self-hosted signaling service. */
  readonly webRtcRegistrationToken?: string;
  readonly hasWebRtcRegistrationToken?: boolean;
  readonly relayUrl?: string;
  readonly defaultRelayUrl?: string;
  /** Write-only admission credential; never included in QR codes or state snapshots. */
  readonly relayRegistrationToken?: string;
  readonly hasRelayRegistrationToken?: boolean;
}

export interface UiRemoteTailscaleStatus {
  readonly available: boolean;
  readonly running: boolean;
  readonly active: boolean;
  readonly magicDnsName: string | null;
  readonly tailnetIpv4: string | null;
  readonly httpsEnabled: boolean | null;
  readonly url: string | null;
  readonly error: string | null;
}

export interface UiRemoteCloudflareStatus {
  readonly mode: RemoteCloudflareMode;
  readonly status: 'off' | 'installing' | 'starting' | 'running' | 'error';
  readonly binaryPath: string | null;
  readonly binarySource: 'path' | 'managed' | null;
  readonly version: string | null;
  readonly protocol: string | null;
  readonly url: string | null;
  readonly error: string | null;
}

export interface UiRemoteAccessState {
  readonly directory?: {
    readonly status: 'off' | 'publishing' | 'online' | 'error';
    readonly error: string | null;
    readonly expiresAt: number | null;
  };
  readonly config: UiRemoteAccessConfig;
  readonly environmentId: string;
  readonly running: boolean;
  readonly bindHost: string | null;
  readonly port: number | null;
  readonly endpoints: readonly RemoteAdvertisedEndpoint[];
  readonly tailscale: UiRemoteTailscaleStatus;
  readonly cloudflare: UiRemoteCloudflareStatus;
  readonly webRtc?: {
    readonly status: 'off' | 'connecting' | 'online' | 'error';
    readonly error: string | null;
  };
  readonly relay?: {
    readonly status: 'off' | 'connecting' | 'online' | 'error';
    readonly error: string | null;
  };
  readonly pairingGrants: readonly RemotePairingGrant[];
  readonly sessions: readonly RemoteClientSession[];
  readonly error: string | null;
}

export interface CreateRemotePairingInput {
  readonly label?: string;
  readonly role: RemoteAccessRole;
  readonly endpointUrl?: string;
  readonly expiresInMinutes?: number;
}

export interface RemoteAccessFeaturesBridge {
  getRemoteAccessState?(): Promise<UiRemoteAccessState>;
  setRemoteAccessConfig?(patch: Partial<UiRemoteAccessConfig>): Promise<UiRemoteAccessState>;
  createRemotePairing?(input: CreateRemotePairingInput): Promise<RemotePairingCreated>;
  revokeRemotePairing?(grantId: string): Promise<UiRemoteAccessState>;
  revokeRemoteSession?(sessionId: string): Promise<UiRemoteAccessState>;
  revokeAllRemoteSessions?(): Promise<UiRemoteAccessState>;
  installCloudflared?(): Promise<UiRemoteAccessState>;
  refreshRemoteNetwork?(): Promise<UiRemoteAccessState>;
  onRemoteAccessChanged?(listener: (state: UiRemoteAccessState) => void): () => void;
}

/* ------------------------------------------------------------------ */
/* WebSocket RPC Protocol                                             */
/* ------------------------------------------------------------------ */

// Retain the top-level id for older desktops. A moved transcript may share it with its original.
type RemoteSessionTarget = { sessionId?: string; scope?: UiInputQueueScope };

export interface RemoteRpcMethodMap {
  'environment.getDescriptor': { params: void; result: RemoteEnvironmentDescriptor };
  'agent.getSnapshot': { params: void; result: AgentSnapshot };
  'agent.getHistoryPage': { params: RemoteSessionTarget & { offset: number; limit: number }; result: UiHistoryPage };
  'agent.listWorkspaces': { params: void; result: string[] };
  'agent.listConversationWorkspaces': { params: void; result: string[] };
  'agent.listSessions': { params: { cwd?: string } | void; result: UiSessionSummary[] };
  'agent.listSessionsPage': { params: { cwd: string; offset: number; limit: number }; result: UiSessionListPage };
  'agent.listModels': { params: void; result: UiModelSummary[] };
  'agent.listAgents': { params: void; result: UiAgentStatus[] };
  'agent.getInputQueue': { params: { scope: UiInputQueueScope }; result: UiInputQueue };
  'agent.getPendingExtensionDialogs': { params: void; result: UiExtensionDialogRequest[] };
  'agent.getFileChangeDiffs': { params: { scope: UiFileDiffScope; sessionId?: string; target?: UiInputQueueScope }; result: UiFileDiff[] };
  'agent.getSessionStats': { params: void; result: UiSessionStats };
  'agent.getMessageAttachment': { params: { sessionPath: string; messageId: string; index: number }; result: UiAttachment };
  'agent.getToolResultImage': { params: { sessionPath: string; toolCallId: string; index: number }; result: UiAttachment };
  'agent.getToolResultThumbnail': { params: { sessionPath: string; toolCallId: string; index: number }; result: UiAttachment };

  /** One mobile- prefixed ID per submission, stable across RPC retries in the same scope. Older peers omit the ID or receipt. */
  'agent.prompt': {
    params: RemoteSessionTarget & { inputId?: string; text: string; behavior?: 'steer' | 'followUp'; attachments?: UiAttachment[] };
    result: { ok: true; receipt?: UiInputReceipt };
  };
  'agent.processPdfInput': { params: UiPdfInputRequest; result: UiPdfInputResult };
  'agent.abort': { params: RemoteSessionTarget | void; result: { ok: true } };
  'agent.newSession': { params: { cwd?: string } | void; result: UiNewSessionReceipt | null };
  'agent.switchWorkspace': { params: { cwd: string; fresh?: boolean }; result: { ok: true } };
  'agent.switchSession': { params: { path: string; cwd?: string }; result: { ok: true } };
  'agent.setModel': { params: RemoteSessionTarget & { provider: string; id: string }; result: { ok: true } };
  'agent.setThinkingLevel': { params: RemoteSessionTarget & { level: UiThinkingLevel }; result: { ok: true } };
  'agent.setSessionAgent': { params: RemoteSessionTarget & { agentId: string }; result: { ok: true; agent?: UiAgentDescriptor } };
  'agent.setAgentOption': { params: RemoteSessionTarget & { optionId: string; value: string }; result: { ok: true } };
  'agent.updateQueuedMessage': { params: RemoteSessionTarget & { id: string; action: 'edit' | 'remove' | 'steer'; text?: string }; result: { ok: true } };
  'agent.interruptShellTools': { params: RemoteSessionTarget & { toolCallId?: string } | void; result: { interrupted: number } };
  'agent.stopBackgroundTask': { params: RemoteSessionTarget & { taskId: string }; result: { stopped: boolean } };
  'agent.respondExtensionDialog': { params: { id: string; value: UiExtensionDialogResponse }; result: { ok: true } };

  'workspace.listEntries': { params: { relativePath?: string; cwd?: string } | void; result: WorkspaceEntry[] };
  'workspace.readFile': { params: { relativePath: string; cwd?: string }; result: { path: string; content: string } };
  'workspace.gitStatus': { params: { cwd?: string } | void; result: WorkspaceGitStatus };
  'workspace.gitDiff': { params: { relativePath: string; source?: 'staged' | 'unstaged' | 'all'; cwd?: string }; result: { path: string; diff: string } };
  'workspace.branches': { params: void; result: WorkspaceBranches };
}

export type RemoteRpcMethod = keyof RemoteRpcMethodMap;

export function isRemoteMessageAttachmentRequest(value: unknown): value is RemoteRpcMethodMap['agent.getMessageAttachment']['params'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  return typeof input.sessionPath === 'string' && input.sessionPath.length > 0 && input.sessionPath.length <= 32_768 && !input.sessionPath.includes('\0') &&
    typeof input.messageId === 'string' && input.messageId.length > 0 && input.messageId.length <= 512 && !input.messageId.includes('\0') &&
    typeof input.index === 'number' && Number.isInteger(input.index) && input.index >= 0 && input.index <= 999;
}

/** Static per-RPC scope table — authoritative on the server. */
export const REMOTE_RPC_REQUIRED_SCOPE: Record<RemoteRpcMethod, RemoteAccessScope> = {
  'environment.getDescriptor': 'chat:read',
  'agent.getSnapshot': 'chat:read',
  'agent.getHistoryPage': 'chat:read',
  'agent.listWorkspaces': 'chat:read',
  'agent.listConversationWorkspaces': 'chat:read',
  'agent.listSessions': 'chat:read',
  'agent.listSessionsPage': 'chat:read',
  'agent.listModels': 'chat:read',
  'agent.listAgents': 'chat:read',
  'agent.getInputQueue': 'chat:read',
  'agent.getPendingExtensionDialogs': 'chat:read',
  'agent.getFileChangeDiffs': 'chat:read',
  'agent.getSessionStats': 'chat:read',
  'agent.getMessageAttachment': 'chat:read',
  'agent.getToolResultImage': 'chat:read',
  'agent.getToolResultThumbnail': 'chat:read',

  'agent.prompt': 'chat:operate',
  'agent.processPdfInput': 'chat:operate',
  'agent.abort': 'chat:operate',
  'agent.newSession': 'chat:operate',
  'agent.switchWorkspace': 'chat:operate',
  'agent.switchSession': 'chat:operate',
  'agent.setModel': 'chat:operate',
  'agent.setThinkingLevel': 'chat:operate',
  'agent.setSessionAgent': 'chat:operate',
  'agent.setAgentOption': 'chat:operate',
  'agent.updateQueuedMessage': 'chat:operate',
  'agent.interruptShellTools': 'chat:operate',
  'agent.stopBackgroundTask': 'chat:operate',
  'agent.respondExtensionDialog': 'chat:operate',

  'workspace.listEntries': 'workspace:read',
  'workspace.readFile': 'workspace:read',
  'workspace.gitStatus': 'workspace:read',
  'workspace.gitDiff': 'workspace:read',
  'workspace.branches': 'workspace:read',
};

export type RemoteRpcErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'unknown_method'
  | 'invalid_params'
  | 'internal';

export interface RemoteRpcErrorPayload {
  readonly code: RemoteRpcErrorCode;
  readonly message: string;
  readonly requiredScope?: RemoteAccessScope;
}

export type RemoteWsClientMessage =
  | { readonly type: 'delivery'; readonly id: string; readonly mode: 'active' | 'standby' }
  | { readonly type: 'rpc'; readonly id: string; readonly method: RemoteRpcMethod; readonly params?: unknown }
  | { readonly type: 'ping'; readonly ts: number };

export type RemoteWsPushEvent =
  | { readonly channel: 'agent-event'; readonly payload: AgentEventEnvelope }
  | { readonly channel: 'extension-dialog'; readonly payload: UiExtensionDialogRequest }
  | { readonly channel: 'extension-dialog-closed'; readonly payload: { readonly id: string } }
  | { readonly channel: 'endpoints-changed'; readonly payload: { readonly directEndpoints: readonly RemoteAdvertisedEndpoint[] } };

export type RemoteWsServerMessage =
  | {
      readonly type: 'hello';
      readonly handoffId?: string;
      readonly protocolVersion: number;
      readonly environmentId: string;
      readonly label: string;
      readonly sessionId: string;
      readonly role: RemoteAccessRole;
      readonly scopes: readonly RemoteAccessScope[];
      readonly descriptor: RemoteEnvironmentDescriptor;
      readonly snapshot: AgentSnapshot;
      readonly pendingDialogs: readonly UiExtensionDialogRequest[];
    }
  | { readonly type: 'standby'; readonly id?: string; readonly environmentId: string; readonly sessionId: string }
  | { readonly type: 'rpc-result'; readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly type: 'rpc-result'; readonly id: string; readonly ok: false; readonly error: RemoteRpcErrorPayload }
  | ({ readonly type: 'event' } & RemoteWsPushEvent)
  | { readonly type: 'pong'; readonly ts: number };

/* ------------------------------------------------------------------ */
/* Pairing URL helpers                                                */
/* ------------------------------------------------------------------ */

export interface ParsedRemotePairingUrl {
  readonly endpointUrl: string;
  readonly code: string;
  readonly environmentId?: string;
  readonly label?: string;
  readonly webRtc?: RemoteWebRtcRoute;
  readonly relay?: RemoteRelayRoute;
  /** QR-pinned optional P2P route; the initial pairing still uses the relay. */
  readonly webRtcUpgrade?: RemoteWebRtcRoute;
  /** Identity and lookup secret pinned by the desktop QR, never learned from the directory. */
  readonly directory?: RemoteDirectoryRoute;
}

function normalizePairingWebRtcUpgrade(value: unknown): Required<RemoteWebRtcRoute> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid P2P pairing route');
  const route = value as Record<string, unknown>;
  if (typeof route.signalingUrl !== 'string' || route.signalingUrl.length > 2_048 || /\s/.test(route.signalingUrl) ||
      typeof route.room !== 'string' || !WEBRTC_ROOM_PATTERN.test(route.room) ||
      typeof route.key !== 'string' || !WEBRTC_KEY_PATTERN.test(route.key) ||
      typeof route.hostPublicKey !== 'string' || !WEBRTC_KEY_PATTERN.test(route.hostPublicKey)) {
    throw new Error('Invalid P2P pairing route');
  }
  return { signalingUrl: normalizeWebRtcSignalingUrl(route.signalingUrl), room: route.room,
    key: route.key, hostPublicKey: route.hostPublicKey };
}

function validUpgradeEnvironmentId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
}

const PAIRING_BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Fixed 80-byte room/key/public-key tuple, independent of Buffer or browser base64 globals. */
function encodeUpgradeIdentity(route: Required<RemoteWebRtcRoute>): string {
  const hex = route.room + route.key + route.hostPublicKey;
  let encoded = '';
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < hex.length; i += 2) {
    buffer = (buffer << 8) | Number.parseInt(hex.slice(i, i + 2), 16);
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      encoded += PAIRING_BASE64URL[(buffer >>> bits) & 63];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits) encoded += PAIRING_BASE64URL[(buffer << (6 - bits)) & 63];
  return encoded;
}

function decodeUpgradeIdentity(encoded: string): { room: string; key: string; hostPublicKey: string } {
  if (!/^[A-Za-z0-9_-]{107}$/.test(encoded)) throw new Error('Invalid P2P pairing identity');
  let hex = '';
  let buffer = 0;
  let bits = 0;
  for (const char of encoded) {
    buffer = (buffer << 6) | PAIRING_BASE64URL.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      hex += ((buffer >>> bits) & 255).toString(16).padStart(2, '0');
    }
    buffer &= (1 << bits) - 1;
  }
  if (buffer !== 0) throw new Error('Invalid P2P pairing identity');
  return { room: hex.slice(0, 32), key: hex.slice(32, 96), hostPublicKey: hex.slice(96) };
}

export function buildRemotePairingUrl(input: {
  readonly endpointUrl: string;
  readonly code: string;
  readonly environmentId: string;
  readonly label?: string;
  readonly webRtc?: RemoteWebRtcRoute;
  readonly relay?: RemoteRelayRoute;
  readonly webRtcUpgrade?: RemoteWebRtcRoute;
  readonly directory?: RemoteDirectoryRoute;
}): string {
  if (input.webRtc && input.relay) throw new Error('Choose one pairing transport');
  if (input.directory && (input.webRtc || input.relay || input.webRtcUpgrade || !validUpgradeEnvironmentId(input.environmentId))) {
    throw new Error('Directory pairing requires a direct endpoint and an environment ID');
  }
  if (input.webRtcUpgrade !== undefined && (!input.relay || !validUpgradeEnvironmentId(input.environmentId))) {
    throw new Error('P2P upgrade requires relay pairing and an environment ID');
  }
  const params = new URLSearchParams();
  params.set('url', input.endpointUrl.replace(/\/+$/, ''));
  params.set('code', input.code);
  params.set('env', input.environmentId);
  if (input.directory) params.set('dir', JSON.stringify(normalizeDirectoryRoute(input.directory)));
  if (input.webRtc?.key) {
    params.set('rtc', input.webRtc.signalingUrl);
    params.set('key', input.webRtc.key);
    params.set('pub', input.webRtc.hostPublicKey);
  }
  if (input.relay?.key) {
    params.set('relay', normalizeRelayUrl(input.relay.url));
    params.set('key', input.relay.key);
    params.set('pub', input.relay.hostPublicKey);
  }
  if (input.webRtcUpgrade !== undefined) {
    const route = normalizePairingWebRtcUpgrade(input.webRtcUpgrade);
    // Older clients ignore this optional parameter and still pair over the relay.
    params.set('p2p', `1.${encodeUpgradeIdentity(route)}.${route.signalingUrl}`);
  }
  if (input.label && input.label.trim()) {
    params.set('label', input.label.trim());
  }
  const result = `${REMOTE_PAIRING_URL_SCHEME}://pair?${params.toString()}`;
  if ((input.webRtcUpgrade !== undefined || input.directory !== undefined) && !parseRemotePairingUrl(result)) throw new Error('Invalid remote pairing URL');
  return result;
}

export function parseRemotePairingUrl(raw: string): ParsedRemotePairingUrl | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol === `${REMOTE_PAIRING_URL_SCHEME}:`) {
    const endpointUrl = parsed.searchParams.get('url')?.trim() ?? '';
    const code = parsed.searchParams.get('code')?.trim() ?? '';
    if (!endpointUrl || !code) return null;
    let webRtc: RemoteWebRtcRoute | undefined;
    let relayRoute: RemoteRelayRoute | undefined;
    let webRtcUpgrade: RemoteWebRtcRoute | undefined;
    let directory: RemoteDirectoryRoute | undefined;
    const environmentId = parsed.searchParams.get('env')?.trim() || undefined;
    try {
      const target = new URL(endpointUrl);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
      const discovery = parsed.searchParams.get('dir');
      if (discovery !== null) {
        if (discovery.length > 4_096 || !validUpgradeEnvironmentId(environmentId) ||
            ['dir', 'env', 'url', 'code'].some(name => parsed.searchParams.getAll(name).length !== 1) ||
            ['rtc', 'relay', 'key', 'pub', 'p2p'].some(name => parsed.searchParams.has(name)) ||
            target.protocol !== 'https:' || target.username || target.password || target.search || target.hash ||
            target.pathname !== '/' || target.hostname.endsWith('.invalid')) return null;
        directory = normalizeDirectoryRoute(JSON.parse(discovery));
      }
      const relay = parsed.searchParams.get('rtc');
      const key = parsed.searchParams.get('key');
      const hostPublicKey = parsed.searchParams.get('pub');
      const relayUrl = parsed.searchParams.get('relay');
      if (relayUrl !== null || target.hostname.endsWith('.relay.invalid')) {
        const room = target.hostname.split('.')[0] ?? '';
        if (relay !== null || !relayUrl || !key || !WEBRTC_KEY_PATTERN.test(key) ||
            !hostPublicKey || !WEBRTC_KEY_PATTERN.test(hostPublicKey) || !WEBRTC_ROOM_PATTERN.test(room) ||
            target.href !== `${relayRemoteOrigin(room)}/`) return null;
        relayRoute = { url: normalizeRelayUrl(relayUrl), room, key, hostPublicKey };
      } else if (relay !== null || key !== null || hostPublicKey !== null || target.hostname.endsWith('.webrtc.invalid')) {
        const room = target.hostname.split('.')[0] ?? '';
        if (
          !relay || !key || !WEBRTC_KEY_PATTERN.test(key) ||
          !hostPublicKey || !WEBRTC_KEY_PATTERN.test(hostPublicKey) || !WEBRTC_ROOM_PATTERN.test(room) ||
          target.href !== `${webRtcRemoteOrigin(room)}/`
        ) return null;
        webRtc = { signalingUrl: normalizeWebRtcSignalingUrl(relay), room, key, hostPublicKey };
      }
      const upgrade = parsed.searchParams.get('p2p');
      if (upgrade !== null) {
        if (!relayRoute || !validUpgradeEnvironmentId(parsed.searchParams.get('env')) || upgrade.length > 4_096 ||
            parsed.searchParams.getAll('p2p').length !== 1 || parsed.searchParams.getAll('env').length !== 1) return null;
        if (!upgrade.startsWith('1.') || upgrade[109] !== '.') return null;
        webRtcUpgrade = normalizePairingWebRtcUpgrade({ ...decodeUpgradeIdentity(upgrade.slice(2, 109)), signalingUrl: upgrade.slice(110) });
      }
    } catch {
      return null;
    }
    const label = parsed.searchParams.get('label')?.trim() || undefined;
    return {
      endpointUrl: endpointUrl.replace(/\/+$/, ''),
      code,
      ...(environmentId ? { environmentId } : {}),
      ...(label ? { label } : {}),
      ...(webRtc ? { webRtc } : {}),
      ...(relayRoute ? { relay: relayRoute } : {}),
      ...(webRtcUpgrade ? { webRtcUpgrade } : {}),
      ...(directory ? { directory } : {}),
    };
  }
  // Also accept direct http(s)://host:port/#code=<code>, #pair=<code>, or ?code=<code>
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ''));
    if (['p2p', 'dir'].some(name => parsed.searchParams.has(name) || hashParams.has(name))) return null;
    const code =
      hashParams.get('code')?.trim() ||
      hashParams.get('pair')?.trim() ||
      parsed.searchParams.get('code')?.trim() ||
      '';
    if (!code) return null;
    const environmentId = hashParams.get('env')?.trim() || parsed.searchParams.get('env')?.trim() || undefined;
    const label = hashParams.get('label')?.trim() || parsed.searchParams.get('label')?.trim() || undefined;
    return {
      endpointUrl: parsed.origin,
      code,
      ...(environmentId ? { environmentId } : {}),
      ...(label ? { label } : {}),
    };
  }
  return null;
}

export function httpToWsUrl(httpUrl: string): string {
  const url = new URL(httpUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported HTTP endpoint protocol: ${url.protocol}`);
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.origin;
}
