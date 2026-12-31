/**
 * @pidesktop/shared — Platform-agnostic remote client runtime (used by apps/mobile
 * and E2E tests).
 *
 * Implements T3 Code's key mobile connection invariants:
 * - Multi-route ordering (LAN > Tailscale HTTPS > Cloudflare Tunnel > custom)
 * - Automatic route learning from server descriptor.directEndpoints
 * - Environment ID verification before sending credentials to any direct route
 * - Never downgrades an HTTPS-paired credential to a plain HTTP route
 * - Short-lived single-use WebSocket ticket exchange before /ws upgrade
 * - Single reconnect supervisor with jittered exponential backoff + periodic
 *   higher-priority route promotion (automatically switches back to LAN at home)
 */

import {
  PendingRemoteEvents,
  REMOTE_PROTOCOL_VERSION,
  httpToWsUrl,
  parseRemotePairingUrl,
  type RemoteAccessRole,
  type RemoteAccessScope,
  type RemoteAdvertisedEndpoint,
  type RemoteClientSession,
  type RemoteEndpointKind,
  type RemoteEnvironmentDescriptor,
  type RemotePublicEnvironmentDescriptor,
  type RemotePairExchangeResponse,
  type RemoteRpcErrorPayload,
  type RemoteRpcMethod,
  type RemoteRpcMethodMap,
  type RemoteWsClientMessage,
  type RemoteWsPushEvent,
  type RemoteWsServerMessage,
  type RemoteWsTicketResponse,
} from './remoteAccess.ts';
import type {
  AgentSnapshot,
  UiExtensionDialogRequest,
  UiSessionRuntimeState,
  UiSessionRuntimeSummary,
  UiSessionSummary,
} from './index.ts';
import { WEBRTC_CONNECT_TIMEOUT_MS, webRtcRemoteOrigin, type RemoteWebRtcRoute } from './remoteWebRtc.ts';
import { RELAY_CONNECT_TIMEOUT_MS, type RemoteRelayRoute } from './remoteRelay.ts';
import { RemoteStandbyConnection, type RemoteHello } from './remoteStandby.ts';
import {
  directoryDeviceId, directoryReadTokenHash, normalizeDirectoryRoute,
  DIRECTORY_QUERY_TIMEOUT_MS,
  verifyDirectoryIdentity, verifyDirectoryRecord,
  type RemoteDirectoryRoute, type SignedDirectoryRecord,
} from './remoteDirectory.ts';

export interface SavedRemoteRoute {
  readonly id: string;
  readonly kind: RemoteEndpointKind;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly learned: boolean;
  readonly webRtc?: RemoteWebRtcRoute;
  readonly relay?: RemoteRelayRoute;
}

export interface SavedRemoteEnvironment {
  readonly environmentId: string;
  readonly label: string;
  readonly accessToken: string;
  readonly sessionId: string;
  readonly role: RemoteAccessRole;
  readonly scopes: readonly RemoteAccessScope[];
  readonly pairedOverHttps: boolean;
  readonly expiresAt: string;
  readonly routes: readonly SavedRemoteRoute[];
  readonly addedAt: string;
  readonly lastConnectedAt: string | null;
  readonly directory?: RemoteDirectoryRoute;
  /** Last verified lease also retains the highest revision after its expiry. */
  readonly directoryRecord?: SignedDirectoryRecord;
}

export type RemoteConnectionPhase =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'auth-error';

export interface RemoteConnectionState {
  readonly phase: RemoteConnectionPhase;
  readonly environmentId: string | null;
  readonly activeRoute: SavedRemoteRoute | null;
  readonly descriptor: RemoteEnvironmentDescriptor | null;
  readonly role: RemoteAccessRole | null;
  readonly scopes: readonly RemoteAccessScope[];
  readonly error: string | null;
  readonly attempt: number;
}

export interface WebSocketLike {
  readonly readyState: number;
  readonly webRtcPath?: 'direct' | 'relay';
  /** Time of the latest validated data channel chunk, even before a complete message arrives. */
  readonly lastReceiveProgressAt?: number;
  /** Fixed deadline for an in-place ICE restart; not evidence of received data. */
  readonly recoveryUntil?: number;
  readonly recoveryGeneration?: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface RemoteFetchRequestInit {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly signal?: AbortSignal;
  readonly redirect?: 'error';
  /** Native secure HTTP enforces this limit while reading, before JSON allocation. */
  readonly maxResponseBytes?: number;
}

export interface RemoteFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

export type WebSocketFactory = (url: string) => WebSocketLike;
export type FetchLike = (input: string, init?: RemoteFetchRequestInit) => Promise<RemoteFetchResponse>;

export interface RemoteClientTransport {
  readonly fetch: FetchLike;
  readonly createWebSocket: WebSocketFactory;
  forRoute?(route: SavedRemoteRoute): RemoteClientTransport;
  dispose?(): void;
  /** Mobile supplies native cryptographic randomness; no Math.random fallback. */
  randomBytes?(length: number): Uint8Array;
}

export class RemoteRpcCallError extends Error {
  readonly code: RemoteRpcErrorPayload['code'];
  readonly requiredScope?: RemoteAccessScope;

  constructor(payload: RemoteRpcErrorPayload) {
    super(payload.message);
    this.name = 'RemoteRpcCallError';
    this.code = payload.code;
    this.requiredScope = payload.requiredScope;
  }
}

export class RemoteAuthRevokedError extends Error {
  constructor(message = 'Session expired or revoked. Pair this device again.') {
    super(message);
    this.name = 'RemoteAuthRevokedError';
  }
}

const ROUTE_PRIORITY: Record<RemoteEndpointKind, number> = {
  loopback: 0,
  lan: 1,
  tailscale: 2,
  webrtc: 3,
  relay: 2,
  custom: 3,
  cloudflare: 4,
};

const WS_HELLO_IDLE_TIMEOUT_MS = 10_000;
const WEBRTC_HELLO_MAX_TRANSFER_MS = 120_000;
const CONNECTION_PROBE_TIMEOUT_MS = 4_000;

export function classifyEndpointKind(httpBaseUrl: string): RemoteEndpointKind {
  try {
    const url = new URL(httpBaseUrl);
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return 'loopback';
    if (host.endsWith('.ts.net')) return 'tailscale';
    if (host.endsWith('.trycloudflare.com')) return 'cloudflare';
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(host)) return 'tailscale';
    if (
      /^10\.\d+\.\d+\.\d+$/.test(host) ||
      /^192\.168\.\d+\.\d+$/.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)
    ) {
      return 'lan';
    }
    return 'custom';
  } catch {
    return 'custom';
  }
}

export function sortRemoteRoutes(routes: readonly SavedRemoteRoute[]): SavedRemoteRoute[] {
  return [...routes].sort((a, b) => {
    const diff = ROUTE_PRIORITY[a.kind] - ROUTE_PRIORITY[b.kind];
    if (diff !== 0) return diff;
    if (a.learned !== b.learned) return a.learned ? 1 : -1;
    return a.httpBaseUrl.localeCompare(b.httpBaseUrl);
  });
}

function normalizeOrigin(url: string): string {
  return new URL(url).origin;
}

/**
 * Merges server-advertised direct endpoints into a saved environment's route list:
 * - Never adopts loopback endpoints (loopback names the phone itself).
 * - Never sends an HTTPS-paired token over plain HTTP LAN (only Tailscale/HTTPS).
 * - Updates existing learned routes when the desktop's LAN IP changes.
 */
export function mergeLearnedRemoteRoutes(
  env: SavedRemoteEnvironment,
  reported: readonly RemoteAdvertisedEndpoint[],
): SavedRemoteRoute[] {
  const manualRoutes = env.routes.filter((route) => !route.learned);
  const manualOrigins = new Set(manualRoutes.map((route) => normalizeOrigin(route.httpBaseUrl)));
  const learned: SavedRemoteRoute[] = [];

  for (const endpoint of reported) {
    if (endpoint.kind === 'loopback' || endpoint.kind === 'webrtc' || endpoint.kind === 'relay') continue;
    let origin: string;
    try {
      origin = normalizeOrigin(endpoint.httpBaseUrl);
    } catch {
      continue;
    }
    if (manualOrigins.has(origin)) continue;
    // Security invariant (matches T3 Code): never downgrade an HTTPS-paired token to plain HTTP
    if (env.pairedOverHttps && (!endpoint.isHttps || !origin.startsWith('https://'))) continue;
    learned.push({
      id: `learned:${endpoint.kind}:${origin}`,
      kind: endpoint.kind,
      label: endpoint.label,
      httpBaseUrl: origin,
      wsBaseUrl: httpToWsUrl(origin),
      learned: true,
    });
  }

  return sortRemoteRoutes([...manualRoutes, ...learned]);
}

async function fetchWithTimeout<T>(
  fetchImpl: FetchLike,
  url: string,
  init: RemoteFetchRequestInit | undefined,
  timeoutMs: number,
  consume: (response: RemoteFetchResponse) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const cancel = () => controller.abort();
  init?.signal?.addEventListener('abort', cancel, { once: true });
  if (init?.signal?.aborted) controller.abort();
  let rejectAbort: (() => void) | undefined;
  try {
    // Fetch resolves at the response headers; the body must share the deadline.
    return await Promise.race([
      new Promise<never>((_, reject) => {
        rejectAbort = () => reject(new Error('Remote request cancelled or timed out'));
        controller.signal.addEventListener('abort', rejectAbort, { once: true });
        if (controller.signal.aborted) rejectAbort();
      }),
      Promise.resolve().then(async () => {
        if (controller.signal.aborted) throw new Error('Remote request cancelled or timed out');
        return consume(await fetchImpl(url, { ...init, signal: controller.signal }));
      }),
    ]);
  } catch (error) {
    // A rejected HTTP status may leave a streaming body unread. Release it
    // before clearing the deadline, preserving the original failure for callers.
    controller.abort();
    throw error;
  } finally {
    clearTimeout(timer);
    init?.signal?.removeEventListener('abort', cancel);
    if (rejectAbort) controller.signal.removeEventListener('abort', rejectAbort);
  }
}

function verifiedDirectoryCache(env: SavedRemoteEnvironment): SignedDirectoryRecord | undefined {
  if (!env.directory || !env.directoryRecord) return undefined;
  try {
    const record = verifyDirectoryRecord(env.directoryRecord, {
      publicKey: env.directory.publicKey, environmentId: env.environmentId,
    });
    return record.readTokenHash === directoryReadTokenHash(env.directory.readToken) ? record : undefined;
  } catch { return undefined; }
}

const DIRECTORY_QUERY_INTERVAL_MS = 10_000;
const DIRECTORY_QUERY_CACHE_SIZE = 128;
type DirectoryLookupResult = { value: unknown; error?: never } | { error: Error; value?: never };
// Survives connect/disconnect and client replacement. Contains no plaintext lookup secrets.
const directoryLookups = new Map<string, { at: number; promise: Promise<DirectoryLookupResult> }>();

async function lookupRemoteDirectory(
  transport: Pick<RemoteClientTransport, 'fetch'>, directory: RemoteDirectoryRoute, signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) throw new Error('Directory lookup cancelled');
  const id = directoryDeviceId(directory.publicKey);
  const key = `${directory.url}/${id}/${directoryReadTokenHash(directory.readToken)}`;
  let lookup = directoryLookups.get(key);
  const now = Date.now();
  if (!lookup || now < lookup.at || now - lookup.at >= DIRECTORY_QUERY_INTERVAL_MS) {
    // A caller cancelling must not cancel another caller's shared lookup. The
    // request has its own short deadline; each waiter has an independent abort.
    const promise = fetchWithTimeout(transport.fetch, `${directory.url}/v1/devices/${id}`,
      { method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${directory.readToken}` }, redirect: 'error', maxResponseBytes: 8_192 },
      DIRECTORY_QUERY_TIMEOUT_MS, async response => {
        if (response.status === 401 || response.status === 403) throw new RemoteAuthRevokedError('Directory access expired or revoked. Pair this device again.');
        if (!response.ok) throw new Error('Directory is unavailable');
        const value = await response.json();
        if (JSON.stringify(value).length > 8_192) throw new Error('Directory response is too large');
        return value;
      }).then(value => ({ value }), error => ({ error: error instanceof Error ? error : new Error('Directory is unavailable') }));
    lookup = { at: now, promise };
    directoryLookups.delete(key);
    directoryLookups.set(key, lookup);
    if (directoryLookups.size > DIRECTORY_QUERY_CACHE_SIZE) directoryLookups.delete(directoryLookups.keys().next().value!);
  }
  let cancelled: (() => void) | undefined;
  try {
    const result = await Promise.race([lookup.promise, new Promise<never>((_, reject) => {
      cancelled = () => reject(new Error('Directory lookup cancelled'));
      signal?.addEventListener('abort', cancelled, { once: true });
      if (signal?.aborted) cancelled();
    })]);
    if (result.error) throw result.error;
    return result.value;
  } finally {
    if (cancelled) signal?.removeEventListener('abort', cancelled);
  }
}

/** Discovery never adds a relay fallback or sends credentials to an unsigned public address. */
export function directoryRemoteRoutes(env: SavedRemoteEnvironment): SavedRemoteRoute[] {
  const origins = new Map<string, SavedRemoteRoute>();
  for (const route of env.routes) {
    try {
      const url = new URL(route.httpBaseUrl);
      const kind = classifyEndpointKind(url.origin);
      if (url.protocol === 'https:' && !url.username && !url.password &&
          (kind === 'lan' || kind === 'tailscale') && route.kind !== 'relay' && route.kind !== 'webrtc') {
        origins.set(url.origin, { ...route, kind, httpBaseUrl: url.origin, wsBaseUrl: httpToWsUrl(url.origin) });
      }
    } catch { /* Discard corrupt saved routes. */ }
  }
  const local = sortRemoteRoutes([...origins.values()]);
  const record = verifiedDirectoryCache(env);
  const origin = record?.origin;
  if (origin && !local.some(route => route.httpBaseUrl === origin)) local.push({
    id: `directory:${record.deviceId}`, kind: 'cloudflare', label: 'Cloudflare Tunnel',
    httpBaseUrl: origin, wsBaseUrl: httpToWsUrl(origin), learned: true,
  });
  return local;
}

/** One bounded lookup per connection attempt, with only a still-valid signed lease as fallback. */
export async function refreshRemoteDirectory(
  transport: Pick<RemoteClientTransport, 'fetch'>,
  env: SavedRemoteEnvironment,
  signal?: AbortSignal,
): Promise<SavedRemoteEnvironment> {
  if (!env.directory) return env;
  const directory = normalizeDirectoryRoute(env.directory);
  let record: SignedDirectoryRecord | undefined;
  try {
    const payload = await lookupRemoteDirectory(transport, directory, signal);
    record = verifyDirectoryRecord(payload, { publicKey: directory.publicKey,
      environmentId: env.environmentId, minRevision: env.directoryRecord?.revision });
    if (record.readTokenHash !== directoryReadTokenHash(directory.readToken)) throw new Error('Directory lookup identity mismatch');
    const previous = env.directoryRecord;
    if (previous?.revision === record.revision && (previous.origin !== record.origin || previous.issuedAt !== record.issuedAt ||
        previous.expiresAt !== record.expiresAt || previous.readTokenHash !== record.readTokenHash)) {
      throw new Error('Directory revision was reused');
    }
  } catch (error) {
    if (signal?.aborted || error instanceof RemoteAuthRevokedError) throw error;
    record = verifiedDirectoryCache(env);
  }
  if (signal?.aborted) throw new Error('Directory lookup cancelled');
  const next = { ...env, directory, ...(record ? { directoryRecord: record } : {}) };
  return { ...next, routes: directoryRemoteRoutes(next) };
}

export async function verifyRemoteDirectoryHost(
  transport: Pick<RemoteClientTransport, 'fetch' | 'randomBytes'>,
  directory: RemoteDirectoryRoute,
  environmentId: string,
  origin: string,
  signal?: AbortSignal,
): Promise<void> {
  const random = transport.randomBytes?.(32) ?? globalThis.crypto?.getRandomValues(new Uint8Array(32));
  if (!random || random.length !== 32) throw new Error('Secure device identity randomness is unavailable');
  const nonce = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('');
  const proof = await fetchWithTimeout(transport.fetch,
    `${origin}/.well-known/pidesktop/identity?${new URLSearchParams({ nonce, origin })}`,
    { method: 'GET', headers: { accept: 'application/json' }, redirect: 'error', maxResponseBytes: 4_096, signal },
    ['lan', 'tailscale'].includes(classifyEndpointKind(origin)) ? 800 : 3_000,
    async response => {
      if (!response.ok) throw new Error('Desktop identity is unavailable');
      const value = await response.json();
      if (JSON.stringify(value).length > 4_096) throw new Error('Desktop identity response is too large');
      return value;
    });
  if (signal?.aborted) throw new Error('Desktop identity check cancelled');
  verifyDirectoryIdentity(proof, { publicKey: directory.publicKey, environmentId, origin, nonce });
}

/** Timeouts, cancellations and socket failures describe the network; any other answer describes the desktop. */
function isUnreachable(error: Error): boolean {
  return error.name === 'TypeError' || /timed out|cancelled/i.test(error.message);
}

export async function fetchEnvironmentDescriptor(
  transport: Pick<RemoteClientTransport, 'fetch'>,
  httpBaseUrl: string,
  timeoutMs = 3_000,
  strict = false,
  signal?: AbortSignal,
): Promise<RemotePublicEnvironmentDescriptor> {
  const origin = normalizeOrigin(httpBaseUrl);
  const payload = await fetchWithTimeout(
    transport.fetch,
    `${origin}/.well-known/pidesktop/environment`,
    {
      method: 'GET',
      headers: { accept: 'application/json' },
      ...(signal ? { signal } : {}),
      ...(strict ? { redirect: 'error' as const, maxResponseBytes: 8_192 } : {}),
    },
    timeoutMs,
    async (response) => {
      if (!response.ok) throw new Error(`Environment probe failed (${response.status})`);
      return (await response.json()) as RemotePublicEnvironmentDescriptor;
    },
  );
  if (!payload || typeof payload.environmentId !== 'string' || !payload.environmentId) {
    throw new Error('Invalid environment descriptor');
  }
  return payload;
}

/** Pairing only fetches; a route-specific transport (if any) is released after the exchange. */
type PairingTransport = Pick<RemoteClientTransport, 'fetch'> & { dispose?(): void };

export async function pairWithDesktop(input: {
  readonly transport: Pick<RemoteClientTransport, 'fetch' | 'forRoute' | 'randomBytes'>;
  readonly pairingUrlOrAddress: string;
  readonly code?: string;
  readonly clientLabel: string;
  readonly deviceType: RemoteClientSession['deviceType'];
  readonly os: RemoteClientSession['os'];
}): Promise<SavedRemoteEnvironment> {
  const trimmedInput = input.pairingUrlOrAddress.trim();
  const parsed = parseRemotePairingUrl(trimmedInput);
  if (!parsed && /^pidesktop:/i.test(trimmedInput)) {
    throw new Error('Invalid pairing URL or code');
  }
  const endpointUrl = parsed?.endpointUrl ?? trimmedInput.replace(/\/+$/, '');
  const code = parsed?.code ?? input.code?.trim() ?? '';
  if (!endpointUrl || !code) {
    throw new Error('Invalid pairing URL or code');
  }
  const normalizedUrl = /^https?:\/\//i.test(endpointUrl) ? endpointUrl : `http://${endpointUrl}`;
  let origin = normalizeOrigin(normalizedUrl);
  const kind = parsed?.relay ? 'relay' : parsed?.webRtc ? 'webrtc' : classifyEndpointKind(origin);
  let primaryRoute: SavedRemoteRoute = {
    id: `manual:${kind}:${origin}`,
    kind,
    label: kind === 'relay' ? 'WSS Relay' : kind === 'webrtc' ? 'WebRTC' : kind === 'lan' ? 'LAN' : kind === 'tailscale' ? 'Tailscale HTTPS' : kind === 'cloudflare' ? 'Cloudflare Tunnel' : new URL(origin).host,
    httpBaseUrl: origin,
    wsBaseUrl: httpToWsUrl(origin),
    learned: false,
    ...(parsed?.webRtc ? { webRtc: parsed.webRtc } : {}),
    ...(parsed?.relay ? { relay: parsed.relay } : {}),
  };
  let directoryRecord: SignedDirectoryRecord | undefined;
  // Directory pairing proves every candidate in turn; direct pairing knows only its one address.
  let candidates: readonly SavedRemoteRoute[] = [primaryRoute];
  if (parsed?.directory) {
    const discovered = await refreshRemoteDirectory(input.transport, {
      environmentId: parsed.environmentId!, label: '', accessToken: '', sessionId: '', role: 'full', scopes: [],
      pairedOverHttps: true, expiresAt: '', routes: [primaryRoute], addedAt: '', lastConnectedAt: null,
      directory: parsed.directory,
    });
    directoryRecord = discovered.directoryRecord;
    if (discovered.routes.length === 0) throw new Error('No verified desktop address is currently available');
    candidates = discovered.routes;
  }
  if (parsed?.webRtc && !input.transport.forRoute) throw new Error('This client does not support WebRTC pairing');
  if (parsed?.relay && !input.transport.forRoute) throw new Error('This client does not support relay pairing');
  const probeTimeoutMs = parsed?.relay ? RELAY_CONNECT_TIMEOUT_MS : parsed?.webRtc ? WEBRTC_CONNECT_TIMEOUT_MS : 8_000;
  // Verify the host answers as Pi Desktop and matches any environment ID encoded in the QR.
  const probe = async (route: SavedRemoteRoute, transport: PairingTransport): Promise<RemotePublicEnvironmentDescriptor> => {
    if (parsed?.directory) await verifyRemoteDirectoryHost({ fetch: (url, init) => transport.fetch(url, init),
      randomBytes: input.transport.randomBytes }, parsed.directory, parsed.environmentId!, route.httpBaseUrl);
    const descriptor = await fetchEnvironmentDescriptor(transport, route.httpBaseUrl, probeTimeoutMs, Boolean(parsed?.directory));
    if (parsed?.environmentId && descriptor.environmentId !== parsed.environmentId) {
      throw new Error('Environment ID mismatch — the server at this address does not match the pairing code');
    }
    if (descriptor.protocolVersion > REMOTE_PROTOCOL_VERSION) {
      throw new Error(`Unsupported desktop protocol version ${descriptor.protocolVersion}`);
    }
    return descriptor;
  };
  let selectedTransport: PairingTransport | undefined;
  let descriptor: RemotePublicEnvironmentDescriptor | undefined;
  const failures: Error[] = [];
  for (const candidate of candidates) {
    const candidateTransport: PairingTransport = input.transport.forRoute?.(candidate) ?? input.transport;
    try {
      descriptor = await probe(candidate, candidateTransport);
    } catch (error) {
      if (candidateTransport !== input.transport) candidateTransport.dispose?.();
      if (!parsed?.directory) throw error;
      failures.push(error instanceof Error ? error : new Error(String(error)));
      continue;
    }
    // The QR address is only the desktop's first choice: a phone outside that network still
    // pairs through any other signed address. The single-use code goes to the first candidate
    // that proved the pinned identity, never to an address that has not answered for it.
    primaryRoute = candidate;
    origin = candidate.httpBaseUrl;
    selectedTransport = candidateTransport;
    break;
  }
  if (!descriptor) {
    // A definitive answer (wrong identity, HTTP error) explains the failure better than the last timeout.
    throw failures.find((error) => !isUnreachable(error)) ?? failures.at(-1) ?? new Error('No verified desktop address is currently available');
  }
  const transport: PairingTransport = selectedTransport ?? input.transport;
  try {
    const exchanged = await fetchWithTimeout(
      transport.fetch,
      `${origin}/api/auth/pair`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        ...(parsed?.directory ? { redirect: 'error' as const, maxResponseBytes: 65_536 } : {}),
        body: JSON.stringify({
          code,
          clientLabel: input.clientLabel,
          deviceType: input.deviceType,
          os: input.os,
        }),
      },
      10_000,
      async (response) => {
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error || `Pairing failed (${response.status})`);
        }
        return (await response.json()) as RemotePairExchangeResponse;
      },
    );
    if (exchanged.environmentId !== descriptor.environmentId || exchanged.descriptor?.environmentId !== descriptor.environmentId) {
      throw new Error('Pairing response environment mismatch');
    }
    // Both identities come from the same trusted QR, never an unauthenticated descriptor.
    const upgrade = parsed?.relay ? parsed.webRtcUpgrade : undefined;
    const upgradeOrigin = upgrade ? webRtcRemoteOrigin(upgrade.room) : undefined;
    const baseEnv: SavedRemoteEnvironment = {
      environmentId: exchanged.environmentId,
      label: exchanged.label || exchanged.descriptor.label,
      accessToken: exchanged.accessToken,
      sessionId: exchanged.sessionId,
      role: exchanged.role,
      scopes: exchanged.scopes,
      pairedOverHttps: origin.startsWith('https://'),
      expiresAt: exchanged.expiresAt,
      routes: [primaryRoute, ...(upgrade && upgradeOrigin ? [{
        id: `manual:webrtc:${upgradeOrigin}`, kind: 'webrtc' as const, label: 'WebRTC',
        httpBaseUrl: upgradeOrigin, wsBaseUrl: httpToWsUrl(upgradeOrigin), learned: false, webRtc: upgrade,
      }] : [])],
      addedAt: new Date().toISOString(),
      lastConnectedAt: new Date().toISOString(),
      ...(parsed?.directory ? { directory: parsed.directory, directoryRecord } : {}),
    };
    const saved = {
      ...baseEnv,
      routes: mergeLearnedRemoteRoutes(baseEnv, exchanged.descriptor.directEndpoints),
    };
    return parsed?.directory ? { ...saved, routes: directoryRemoteRoutes(saved) } : saved;
  } finally {
    if (selectedTransport !== input.transport) selectedTransport?.dispose?.();
  }
}

export interface RemoteConnectionCallbacks {
  onStateChange?: (state: RemoteConnectionState) => void;
  onHello?: (hello: Extract<RemoteWsServerMessage, { type: 'hello' }>) => void;
  /** Same-sequence route change: reconcile dialogs without replacing loaded history. */
  onHandoff?: (hello: RemoteHello) => void;
  onEvent?: (event: RemoteWsPushEvent) => void;
  onEnvironmentUpdated?: (env: SavedRemoteEnvironment) => void;
}

/**
 * Single connection supervisor for one desktop environment:
 * - Resolves the best reachable route (verifying environmentId before sending tokens)
 * - Exchanges Bearer token for a single-use short-lived wsTicket
 * - Maintains JSON-RPC request/response correlation and heartbeat ping/pong
 * - Automatically probes higher-priority routes (e.g. LAN) while connected via Tunnel
 * - Reconnects with jittered exponential backoff unless explicitly disconnected or revoked
 */
export class RemoteConnectionClient {
  private readonly transport: RemoteClientTransport;
  private readonly callbacks: RemoteConnectionCallbacks;
  private env: SavedRemoteEnvironment | null = null;
  private socket: WebSocketLike | null = null;
  private routeTransport: RemoteClientTransport | null = null;
  private state: RemoteConnectionState = {
    phase: 'disconnected',
    environmentId: null,
    activeRoute: null,
    descriptor: null,
    role: null,
    scopes: [],
    error: null,
    attempt: 0,
  };
  private desired = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private betterRouteTimer: ReturnType<typeof setInterval> | null = null;
  private connectGeneration = 0;
  private connectAbort: AbortController | null = null;
  private checkingBetterRoute = false;
  private rpcSeq = 0;
  private readonly pendingRpcs = new Map<string, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private lastPongAt = 0;
  private recoveryDeadline = 0;
  private recoveryGeneration: number | undefined;
  private recoveryNeedsProbe = false;
  private lastProbeTimestamp = 0;
  private connectionProbe: {
    readonly socket: WebSocketLike;
    readonly generation: number;
    readonly timestamp: number;
    readonly promise: Promise<boolean>;
    readonly resolve: (alive: boolean) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private readonly heartbeatIntervalMs: number;
  private readonly betterRouteCheckIntervalMs: number;
  private readonly onDemandAttachments: boolean;
  private readonly recentHistory: boolean;
  private auxiliary: RemoteStandbyConnection | null = null;
  private primaryPeer: RemoteStandbyConnection | null = null;
  private handoffTimer: ReturnType<typeof setInterval> | null = null;
  private handoffRunning = false;
  private handoffEpoch = 0;
  private nextHandoffAt = 0;
  private lastEventSequence = -1;
  private activityVersion = 0;
  private streamBusy = false;
  private lastActivityAt = 0;
  private readonly handoffDelayMs: number;
  private readonly handoffStabilityMs: number;
  private auxiliaryReadyAt = 0;
  private auxiliaryRtt = 0;
  private recoveringRelay = false;

  constructor(
    transport: RemoteClientTransport,
    callbacks: RemoteConnectionCallbacks = {},
    options?: { readonly heartbeatIntervalMs?: number; readonly betterRouteCheckIntervalMs?: number; readonly onDemandAttachments?: boolean; readonly recentHistory?: boolean; readonly handoffDelayMs?: number; readonly handoffStabilityMs?: number },
  ) {
    this.transport = transport;
    this.callbacks = callbacks;
    this.heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 25_000;
    this.betterRouteCheckIntervalMs = options?.betterRouteCheckIntervalMs ?? 60_000;
    this.onDemandAttachments = options?.onDemandAttachments === true;
    this.recentHistory = options?.recentHistory === true;
    this.handoffDelayMs = options?.handoffDelayMs ?? 1_500;
    this.handoffStabilityMs = options?.handoffStabilityMs ?? 1_500;
  }

  getState(): RemoteConnectionState {
    return this.state;
  }

  getEnvironment(): SavedRemoteEnvironment | null {
    return this.env;
  }

  connect(env: SavedRemoteEnvironment): void {
    this.disconnect();
    this.env = env;
    this.desired = true;
    const generation = ++this.connectGeneration;
    this.setState({
      phase: 'connecting',
      environmentId: env.environmentId,
      activeRoute: null,
      descriptor: null,
      role: env.role,
      scopes: env.scopes,
      error: null,
      attempt: 1,
    });
    void this.runConnectAttempt(generation);
  }

  disconnect(): void {
    this.desired = false;
    this.connectGeneration += 1;
    this.connectAbort?.abort();
    this.connectAbort = null;
    this.clearTimers();
    this.teardownSocket(1000, 'client disconnect');
    this.rejectAllPending(new Error('Disconnected'));
    this.setState({
      phase: 'disconnected',
      environmentId: this.env?.environmentId ?? null,
      activeRoute: null,
      descriptor: null,
      role: null,
      scopes: [],
      error: null,
      attempt: 0,
    });
  }

  /** Called on app foreground or network change to probe or promote to a faster route. */
  async probeOrReconnect(): Promise<void> {
    if (!this.desired || !this.env) return;
    if (this.state.phase === 'reconnecting') {
      // A missing timer means an attempt is already running. Foreground and
      // network notifications must not repeatedly cancel that same handshake.
      if (!this.reconnectTimer) return;
      this.clearTimers();
      this.teardownSocket(1000, 'reconnect triggered');
      void this.runConnectAttempt(++this.connectGeneration);
      return;
    }
    const socket = this.socket;
    const generation = this.connectGeneration;
    if (this.state.phase !== 'connected' || !socket) return;
    if (this.isWebRtcRecovering()) {
      if (this.auxiliary?.route.kind === 'relay' && this.auxiliary.canActivate) {
        await this.recoverViaRelay(4000, 'Network changed');
      }
      return;
    }
    this.recoveryNeedsProbe = false;
    const alive = await this.probeConnection(socket, generation);
    if (!this.desired || generation !== this.connectGeneration || this.socket !== socket || this.state.phase !== 'connected') return;
    if (this.isWebRtcRecovering()) {
      if (this.auxiliary?.route.kind === 'relay' && this.auxiliary.canActivate) {
        await this.recoverViaRelay(4000, 'Network changed');
      }
      return;
    }
    if (alive) {
      this.lastPongAt = Date.now();
      await this.checkForBetterRoute();
      return;
    }
    if (this.auxiliary?.route.kind === 'relay' && this.auxiliary.canActivate) {
      await this.recoverViaRelay(4000, 'Connection probe timed out');
      return;
    }
    this.clearTimers();
    this.teardownSocket(4000, 'connection probe timeout');
    this.rejectAllPending(new Error('Connection lost; reconnecting'));
    const retry = ++this.connectGeneration;
    this.setState({ ...this.state, phase: 'reconnecting', activeRoute: null, error: 'Connection probe timed out', attempt: 1 });
    void this.runConnectAttempt(retry);
  }

  private probeConnection(socket: WebSocketLike, generation: number): Promise<boolean> {
    const existing = this.connectionProbe;
    if (existing?.socket === socket && existing.generation === generation) return existing.promise;
    this.finishConnectionProbe(false);
    const timestamp = Math.max(Date.now(), this.lastProbeTimestamp + 1);
    this.lastProbeTimestamp = timestamp;
    const initialProgress = socket.lastReceiveProgressAt ?? 0;
    let resolve!: (alive: boolean) => void;
    const promise = new Promise<boolean>((done) => { resolve = done; });
    const timer = setTimeout(() => {
      // An ordered WebRTC pong can sit behind a large message. New validated
      // chunks show that the connection is alive even before that pong arrives.
      const progress = socket.lastReceiveProgressAt;
      this.finishConnectionProbe(typeof progress === 'number' && progress > initialProgress && Date.now() - progress < CONNECTION_PROBE_TIMEOUT_MS);
    }, CONNECTION_PROBE_TIMEOUT_MS);
    this.connectionProbe = { socket, generation, timestamp, promise, resolve, timer };
    try {
      const ping: RemoteWsClientMessage = { type: 'ping', ts: timestamp };
      socket.send(JSON.stringify(ping));
    } catch {
      this.finishConnectionProbe(false);
    }
    return promise;
  }

  private finishConnectionProbe(alive: boolean): void {
    const probe = this.connectionProbe;
    if (!probe) return;
    this.connectionProbe = null;
    clearTimeout(probe.timer);
    probe.resolve(alive);
  }

  async call<M extends RemoteRpcMethod>(
    method: M,
    ...args: RemoteRpcMethodMap[M]['params'] extends void ? [] : [RemoteRpcMethodMap[M]['params']]
  ): Promise<RemoteRpcMethodMap[M]['result']> {
    return this.callWithOptions(method, args[0] as RemoteRpcMethodMap[M]['params']);
  }

  async callWithOptions<M extends RemoteRpcMethod>(
    method: M,
    params: RemoteRpcMethodMap[M]['params'],
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<RemoteRpcMethodMap[M]['result']> {
    const socket = this.socket;
    if (!socket || this.state.phase !== 'connected') {
      throw new Error('Not connected to desktop');
    }
    if (options.signal?.aborted) throw new Error('RPC cancelled');
    this.activityVersion++;
    this.lastActivityAt = Date.now();
    const id = `rpc-${++this.rpcSeq}`;
    const payload: RemoteWsClientMessage = {
      type: 'rpc',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        options.signal?.removeEventListener('abort', abort);
      };
      const fail = (error: Error) => { cleanup(); reject(error); };
      const abort = () => fail(new Error('RPC cancelled'));
      const timer = setTimeout(() => {
        fail(new Error(`RPC ${method} timed out`));
      }, options.timeoutMs ?? 30_000);
      this.pendingRpcs.set(id, {
        resolve: (value) => { cleanup(); resolve(value as RemoteRpcMethodMap[M]['result']); },
        reject: fail,
        timer,
      });
      options.signal?.addEventListener('abort', abort, { once: true });
      try {
        socket.send(JSON.stringify(payload));
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private setState(next: RemoteConnectionState): void {
    this.state = next;
    this.callbacks.onStateChange?.(next);
  }

  private clearTimers(): void {
    this.finishConnectionProbe(false);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.betterRouteTimer) {
      clearInterval(this.betterRouteTimer);
      this.betterRouteTimer = null;
    }
    if (this.handoffTimer) {
      clearInterval(this.handoffTimer);
      this.handoffTimer = null;
    }
  }

  private teardownSocket(code?: number, reason?: string): void {
    this.closeHandoff();
    this.releasePrimary(code, reason);
    this.recoveryDeadline = 0;
    this.recoveryGeneration = undefined;
    this.recoveryNeedsProbe = false;
  }

  private releasePrimary(code?: number, reason?: string): void {
    const active = this.socket;
    const transport = this.routeTransport;
    this.socket = null;
    this.routeTransport = null;
    // A promoted peer owns both its socket and its route-specific transport.
    if (this.primaryPeer) {
      this.primaryPeer.close();
      this.primaryPeer = null;
      return;
    }
    if (active) {
      active.onopen = null;
      active.onmessage = null;
      active.onerror = null;
      active.onclose = null;
      try {
        active.close(code, reason);
      } catch {
        // ignore close errors
      }
    }
    if (transport !== this.transport) transport?.dispose?.();
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pendingRpcs.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pendingRpcs.delete(id);
    }
  }

  private async mintWsTicket(transport: RemoteClientTransport, route: SavedRemoteRoute, accessToken: string, standby = false): Promise<RemoteWsTicketResponse> {
    const preferences = {
      ...(standby ? { deliveryMode: 'standby-v1' } : {}),
      ...(this.onDemandAttachments ? { attachmentMode: 'on-demand-v1' } : {}),
      ...(this.recentHistory ? { historyMode: 'recent-v1' } : {}),
    };
    const hasPreferences = Object.keys(preferences).length > 0;
    return fetchWithTimeout(
      transport.fetch,
      `${normalizeOrigin(route.httpBaseUrl)}/api/auth/websocket-ticket`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: 'application/json',
          ...(hasPreferences ? { 'content-type': 'application/json' } : {}),
        },
        ...(hasPreferences ? { body: JSON.stringify(preferences) } : {}),
        signal: this.connectAbort?.signal,
        ...(this.env?.directory ? { redirect: 'error' as const, maxResponseBytes: 4_096 } : {}),
      },
      8_000,
      async (response) => {
        if (response.status === 401 || response.status === 403) throw new RemoteAuthRevokedError();
        if (!response.ok) throw new Error(`Failed to mint WebSocket ticket (${response.status})`);
        return (await response.json()) as RemoteWsTicketResponse;
      },
    );
  }

  private async connectViaRoute(
    env: SavedRemoteEnvironment,
    route: SavedRemoteRoute,
    generation: number,
  ): Promise<void> {
    const transport = this.transport.forRoute?.(route) ?? this.transport;
    this.routeTransport = transport;
    const timeoutMs = route.kind === 'relay' ? RELAY_CONNECT_TIMEOUT_MS : route.kind === 'webrtc' ? WEBRTC_CONNECT_TIMEOUT_MS
      : route.kind === 'lan' || route.kind === 'loopback' ? 2_500 : 8_000;
    if (env.directory) await verifyRemoteDirectoryHost({ fetch: (url, init) => transport.fetch(url, init),
      randomBytes: this.transport.randomBytes }, env.directory, env.environmentId, route.httpBaseUrl, this.connectAbort?.signal);
    if (!this.desired || generation !== this.connectGeneration) return;
    const descriptor = await fetchEnvironmentDescriptor(transport, route.httpBaseUrl, timeoutMs, Boolean(env.directory), this.connectAbort?.signal);
    if (!this.desired || generation !== this.connectGeneration) return;
    if (descriptor.environmentId !== env.environmentId) {
      throw new Error(`Different desktop answered at ${route.httpBaseUrl}`);
    }
    const ticketRes = await this.mintWsTicket(transport, route, env.accessToken);
    if (!this.desired || generation !== this.connectGeneration) return;

    const wsUrl = new URL('/ws', route.wsBaseUrl);
    wsUrl.searchParams.set('ticket', ticketRes.ticket);
    const socket = transport.createWebSocket(wsUrl.toString());
    this.socket = socket;

    await new Promise<void>((resolve, reject) => {
      const signal = this.connectAbort?.signal;
      let phase: 'waiting' | 'failed' | 'active' = 'waiting';
      const preHelloEvents = new PendingRemoteEvents<Extract<RemoteWsServerMessage, { type: 'event' }>>();
      const helloStartedAt = Date.now();
      const current = () => generation === this.connectGeneration && this.socket === socket;
      const cancel = () => finish(new Error('WebSocket handshake cancelled'));
      const finish = (error?: Error) => {
        if (phase !== 'waiting') return;
        clearTimeout(openTimeout);
        signal?.removeEventListener('abort', cancel);
        if (error) {
          phase = 'failed';
          preHelloEvents.drain();
          reject(error);
        } else {
          phase = 'active';
          resolve();
        }
      };
      const checkHelloTimeout = () => {
        if (phase !== 'waiting') return;
        const lastProgress = socket.lastReceiveProgressAt;
        if ((route.kind === 'webrtc' || route.kind === 'relay') && generation === this.connectGeneration && lastProgress !== undefined) {
          const deadline = Math.min(
            lastProgress + WS_HELLO_IDLE_TIMEOUT_MS,
            helloStartedAt + WEBRTC_HELLO_MAX_TRANSFER_MS,
          );
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            openTimeout = setTimeout(checkHelloTimeout, remaining);
            return;
          }
        }
        const transferLimit = (route.kind === 'webrtc' || route.kind === 'relay') && Date.now() - helloStartedAt >= WEBRTC_HELLO_MAX_TRANSFER_MS;
        finish(new Error(transferLimit ? 'WebSocket handshake timed out: initial transfer exceeded 120 seconds'
          : 'WebSocket handshake timed out: no initial data progress for 10 seconds'));
      };
      let openTimeout = setTimeout(checkHelloTimeout, WS_HELLO_IDLE_TIMEOUT_MS);
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) return cancel();

      socket.onmessage = (event) => {
        if (!current() || phase === 'failed') return;
        const raw = typeof event.data === 'string' ? event.data : String(event.data ?? '');
        let msg: RemoteWsServerMessage;
        try {
          msg = JSON.parse(raw) as RemoteWsServerMessage;
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'hello') {
          if (phase === 'waiting') {
            if (msg.environmentId !== env.environmentId || msg.descriptor?.environmentId !== env.environmentId ||
                (env.sessionId && msg.sessionId !== env.sessionId)) {
              finish(new Error('Desktop session identity mismatch'));
              return;
            }
            finish();
            const path = socket.webRtcPath;
            this.onHelloReceived(env, path ? { ...route, label: path === 'relay' ? 'WebRTC · TURN' : 'WebRTC · P2P' } : route, msg);
            for (const buffered of preHelloEvents.drain()) {
              if (!current()) break;
              if (
                buffered.channel === 'agent-event' &&
                buffered.payload.sequence <= msg.snapshot.sequence
              ) {
                continue;
              }
              this.handleSocketMessage(buffered);
            }
          }
          return;
        }
        if (phase === 'waiting') {
          if (msg.type === 'event' && !preHelloEvents.tryPush(msg, raw.length)) {
            finish(new Error('Initial snapshot event queue overflow'));
          }
          return;
        }
        this.handleSocketMessage(msg);
      };

      socket.onerror = () => {
        if (phase === 'waiting') finish(new Error('WebSocket connection error'));
      };

      socket.onclose = (closeEvent) => {
        if (!current()) return;
        const code = closeEvent?.code ?? 1006;
        if (phase === 'waiting') {
          finish(code === 4401 ? new RemoteAuthRevokedError('Session revoked by desktop')
            : new Error(closeEvent?.reason || `WebSocket closed before hello (${code})`));
          return;
        }
        // Some transports report error and close back-to-back. The failed
        // handshake already owns route fallback, unless access was revoked.
        if (phase === 'failed' && code !== 4401) return;
        this.handleLiveSocketClose(code, closeEvent?.reason);
      };
    });
  }

  private async runConnectAttempt(generation: number): Promise<void> {
    const initial = this.env;
    if (!this.desired || !initial || generation !== this.connectGeneration) return;
    let env: SavedRemoteEnvironment = initial;
    this.connectAbort?.abort();
    const abort = new AbortController();
    this.connectAbort = abort;
    let lastError: Error | null = null;

    try {
      if (env.directory) {
        env = await refreshRemoteDirectory(this.transport, env, abort.signal);
        if (!this.desired || generation !== this.connectGeneration) return;
        this.env = env;
        this.callbacks.onEnvironmentUpdated?.(env);
      }
      const routes = (env.directory ? directoryRemoteRoutes(env) : sortRemoteRoutes(env.routes)).filter(
        (route) => !env.pairedOverHttps || route.httpBaseUrl.startsWith('https://'),
      );
      for (const route of routes) {
        if (!this.desired || generation !== this.connectGeneration) return;
        try {
          await this.connectViaRoute(env, route, generation);
          return;
        } catch (error) {
          if (error instanceof RemoteAuthRevokedError) {
            throw error;
          }
          if (!this.desired || generation !== this.connectGeneration) return;
          this.teardownSocket();
          lastError = error instanceof Error ? error : new Error(String(error));
        }
      }
      throw lastError ?? new Error('No reachable route to desktop');
    } catch (error) {
      if (!this.desired || generation !== this.connectGeneration) return;
      this.teardownSocket();
      if (error instanceof RemoteAuthRevokedError) {
        this.desired = false;
        this.clearTimers();
        this.setState({
          ...this.state,
          phase: 'auth-error',
          activeRoute: null,
          error: error.message,
        });
        return;
      }
      this.scheduleReconnect(error instanceof Error ? error.message : String(error));
    }
  }

  private onHelloReceived(
    env: SavedRemoteEnvironment,
    route: SavedRemoteRoute,
    hello: Extract<RemoteWsServerMessage, { type: 'hello' }>,
    notifySnapshot = true,
  ): void {
    const socket = this.socket;
    this.lastPongAt = Date.now();
    this.lastEventSequence = hello.snapshot.sequence;
    this.streamBusy = hello.snapshot.status === 'busy';
    this.lastActivityAt = Date.now();
    this.activityVersion++;
    const learnedRoutes = mergeLearnedRemoteRoutes(env, hello.descriptor.directEndpoints);
    const mergedRoutes = env.directory ? directoryRemoteRoutes({ ...env, routes: learnedRoutes }) : learnedRoutes;
    const updatedEnv: SavedRemoteEnvironment = {
      ...env,
      label: hello.label || env.label,
      role: hello.role,
      scopes: hello.scopes,
      routes: mergedRoutes,
      lastConnectedAt: new Date().toISOString(),
    };
    this.env = updatedEnv;
    this.callbacks.onEnvironmentUpdated?.(updatedEnv);
    if (this.socket !== socket) return;
    this.setState({
      phase: 'connected',
      environmentId: hello.environmentId,
      activeRoute: route,
      descriptor: hello.descriptor,
      role: hello.role,
      scopes: hello.scopes,
      error: null,
      attempt: 0,
    });
    if (this.socket !== socket) return;
    this.startLiveTimers();
    if (notifySnapshot) this.callbacks.onHello?.(hello);
  }

  private handleSocketMessage(msg: RemoteWsServerMessage): void {
    const socket = this.socket;
    const path = socket?.webRtcPath;
    const active = this.state.activeRoute;
    if (active?.kind === 'webrtc' && path) {
      const label = path === 'relay' ? 'WebRTC · TURN' : 'WebRTC · P2P';
      if (label !== active.label) this.setState({ ...this.state, activeRoute: { ...active, label } });
      if (socket !== this.socket) return;
    }
    if (msg.type === 'pong') {
      this.lastPongAt = Date.now();
      const probe = this.connectionProbe;
      if (probe && probe.socket === this.socket && probe.generation === this.connectGeneration && msg.ts === probe.timestamp) {
        this.finishConnectionProbe(true);
      }
      return;
    }
    if (msg.type === 'rpc-result') {
      const pending = this.pendingRpcs.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(msg.id);
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(new RemoteRpcCallError(msg.error));
      return;
    }
    if (msg.type === 'event') {
      if (msg.channel === 'agent-event') {
        if (msg.payload.sequence <= this.lastEventSequence) return;
        this.lastEventSequence = msg.payload.sequence;
        const event = msg.payload.event;
        if (event.type === 'status') this.streamBusy = event.status === 'busy';
        if (event.type === 'reset') this.streamBusy = false;
        if (event.type === 'assistant-start' || event.type === 'assistant-delta' || event.type === 'assistant-thinking') this.streamBusy = true;
      }
      this.activityVersion++;
      this.lastActivityAt = Date.now();
      if (msg.channel === 'endpoints-changed' && this.env) {
        const merged = mergeLearnedRemoteRoutes(this.env, msg.payload.directEndpoints);
        this.env = { ...this.env, routes: this.env.directory ? directoryRemoteRoutes({ ...this.env, routes: merged }) : merged };
        this.callbacks.onEnvironmentUpdated?.(this.env);
        if (socket !== this.socket) return;
      }
      this.callbacks.onEvent?.(msg);
    }
  }

  private handleLiveSocketClose(code: number, reason?: string): void {
    if (code !== 4401 && this.desired && this.auxiliary?.route.kind === 'relay' && this.auxiliary.canActivate) {
      void this.recoverViaRelay(code, reason);
      return;
    }
    this.clearTimers();
    this.connectAbort?.abort();
    this.teardownSocket();
    this.rejectAllPending(new Error(`Connection closed (${code})`));
    if (!this.desired) return;
    if (code === 4401) {
      this.desired = false;
      this.setState({
        ...this.state,
        phase: 'auth-error',
        activeRoute: null,
        error: 'This device was revoked on the desktop.',
      });
      return;
    }
    this.scheduleReconnect(reason || `Connection closed (${code})`);
  }

  private scheduleReconnect(reason: string): void {
    const nextAttempt = this.state.attempt + 1;
    const baseDelay = Math.min(30_000, 1_000 * 2 ** Math.min(nextAttempt, 5));
    const jittered = Math.round(baseDelay * (0.65 + Math.random() * 0.35));
    // Native timers may overflow an invalid runtime result into an immediate retry.
    const delay = Number.isSafeInteger(jittered) && jittered >= baseDelay * 0.65 && jittered <= baseDelay
      ? jittered : baseDelay;
    const generation = ++this.connectGeneration;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.runConnectAttempt(generation);
    }, delay);
    this.setState({
      ...this.state,
      phase: 'reconnecting',
      activeRoute: null,
      error: reason,
      attempt: nextAttempt,
    });
  }

  private isWebRtcRecovering(): boolean {
    const until = this.state.activeRoute?.kind === 'webrtc' ? this.socket?.recoveryUntil : undefined;
    if (typeof until !== 'number' || !Number.isFinite(until) || until <= 0) {
      this.recoveryDeadline = 0;
      this.recoveryGeneration = undefined;
      return false;
    }
    const now = Date.now();
    const generation = this.socket?.recoveryGeneration;
    const window = typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0
      ? generation : undefined;
    // A buggy transport cannot extend the same recovery window indefinitely.
    // Separate native recoveries can finish and restart between heartbeat ticks.
    if (!this.recoveryDeadline || window !== this.recoveryGeneration) {
      this.recoveryDeadline = Math.min(until, now + WEBRTC_CONNECT_TIMEOUT_MS);
      this.recoveryGeneration = window;
    }
    if (now >= Math.min(until, this.recoveryDeadline)) return false;
    this.recoveryNeedsProbe = true;
    return true;
  }

  private startLiveTimers(): void {
    this.clearTimers();
    this.heartbeatTimer = setInterval(() => {
      if (!this.socket || this.state.phase !== 'connected') return;
      if (this.isWebRtcRecovering()) return;
      if (this.recoveryNeedsProbe) {
        void this.probeOrReconnect();
        return;
      }
      if (this.connectionProbe) return;
      const now = Date.now();
      const progress = this.state.activeRoute?.kind === 'webrtc' || this.state.activeRoute?.kind === 'relay' ? this.socket.lastReceiveProgressAt : undefined;
      const lastActivity = typeof progress === 'number' && Number.isFinite(progress) && progress <= now
        ? Math.max(this.lastPongAt, progress) : this.lastPongAt;
      if (now - lastActivity > this.heartbeatIntervalMs * 2.5) {
        this.handleLiveSocketClose(4000, 'Heartbeat timeout');
        return;
      }
      try {
        const ping: RemoteWsClientMessage = { type: 'ping', ts: Date.now() };
        this.socket.send(JSON.stringify(ping));
      } catch {
        this.handleLiveSocketClose(4000, 'Ping write failed');
      }
    }, this.heartbeatIntervalMs);

    this.betterRouteTimer = setInterval(() => {
      void this.checkForBetterRoute();
    }, this.betterRouteCheckIntervalMs);
    this.nextHandoffAt = Date.now() + this.handoffDelayMs;
    if (!this.env?.directory) {
      this.handoffTimer = setInterval(() => { void this.maintainHandoff(); }, Math.max(10, Math.min(1_000, this.handoffDelayMs)));
    }
  }

  private closeHandoff(): void {
    this.handoffEpoch++;
    this.auxiliary?.close();
    this.auxiliary = null;
    this.auxiliaryReadyAt = 0;
    this.handoffRunning = false;
    this.recoveringRelay = false;
  }

  private createHandoffPeer(route: SavedRemoteRoute, transport: RemoteClientTransport): RemoteStandbyConnection {
    const env = this.env!;
    const peer = new RemoteStandbyConnection({
      route, transport, environmentId: env.environmentId, sessionId: env.sessionId,
      disposeTransport: transport !== this.transport,
      onMessage: (message) => {
        if (this.desired && this.socket === peer.socket) this.handleSocketMessage(message);
      },
      onClose: (code, reason) => {
        if (!this.desired || (this.primaryPeer !== peer && this.auxiliary !== peer)) return;
        if (code === 4401 || this.socket === peer.socket) {
          this.handleLiveSocketClose(code, reason);
        } else if (this.auxiliary === peer) {
          this.auxiliary = null;
          this.nextHandoffAt = Date.now() + 60_000;
        }
      },
    });
    return peer;
  }

  private handoffIsIdle(): boolean {
    return this.pendingRpcs.size === 0 && !this.streamBusy &&
      Date.now() - this.lastActivityAt >= this.handoffStabilityMs;
  }

  /** Speculative work never mutates the live transport or submits business RPCs. */
  private async maintainHandoff(): Promise<void> {
    const env = this.env;
    if (env?.directory) return;
    const active = this.state.activeRoute;
    if (!this.desired || !env?.sessionId || !active || this.state.phase !== 'connected' ||
        this.handoffRunning || this.checkingBetterRoute || this.recoveringRelay || Date.now() < this.nextHandoffAt ||
        this.state.descriptor?.capabilities?.transportHandoff !== 'standby-v1') return;
    if (active.kind !== 'relay' && active.kind !== 'webrtc') return;
    const epoch = this.handoffEpoch;
    const generation = this.connectGeneration;
    this.handoffRunning = true;
    let peer = this.auxiliary;
    try {
      if (!peer) {
        const route = env.routes.find((item) => active.kind === 'relay'
          ? item.kind === 'webrtc' && item.webRtc?.key && item.webRtc.hostPublicKey
          : item.kind === 'relay' && item.relay?.key && item.relay.hostPublicKey);
        if (!route || !this.transport.forRoute) { this.nextHandoffAt = Date.now() + 60_000; return; }
        peer = this.createHandoffPeer(route, this.transport.forRoute(route));
        this.auxiliary = peer;
        const descriptor = await fetchEnvironmentDescriptor(peer.transport, route.httpBaseUrl,
          route.kind === 'webrtc' ? WEBRTC_CONNECT_TIMEOUT_MS : RELAY_CONNECT_TIMEOUT_MS, false, this.connectAbort?.signal);
        if (epoch !== this.handoffEpoch || peer.closed) return;
        if (descriptor.environmentId !== env.environmentId || descriptor.capabilities?.transportHandoff !== 'standby-v1') {
          throw new Error('Desktop does not support authenticated handoff');
        }
        const ticket = await this.mintWsTicket(peer.transport, route, env.accessToken, true);
        if (epoch !== this.handoffEpoch || peer.closed) return;
        const url = new URL('/ws', route.wsBaseUrl);
        url.searchParams.set('ticket', ticket.ticket);
        peer.attach(peer.transport.createWebSocket(url.toString()));
        await peer.waitForStandby();
        if (epoch !== this.handoffEpoch || peer.closed || this.recoveringRelay || this.auxiliary !== peer) return;
        const rtt = await peer.probe();
        if (epoch !== this.handoffEpoch || peer.closed || this.recoveringRelay || this.auxiliary !== peer) return;
        this.auxiliaryRtt = rtt;
        this.auxiliaryReadyAt = Date.now();
        this.nextHandoffAt = Date.now() + this.handoffStabilityMs;
        return;
      }
      if (peer.closed) throw new Error('Standby route closed');
      if (peer.route.kind === 'relay') {
        // A backup carries no snapshots/events until activated. Keep its health fresh.
        await peer.probe();
        if (epoch !== this.handoffEpoch || this.recoveringRelay || this.auxiliary !== peer) return;
        this.nextHandoffAt = Date.now() + this.heartbeatIntervalMs;
        if (this.socket?.webRtcPath === 'relay' && this.handoffIsIdle()) await this.promotePreparedPeer(peer);
        return;
      }
      if (Date.now() - this.auxiliaryReadyAt > 30_000) throw new Error('No idle handoff window');
      // ICE may have selected TURN, or statistics may not yet have established a direct path.
      if (peer.socket?.webRtcPath !== 'direct') throw new Error('No verified P2P path');
      if (!this.handoffIsIdle()) { this.nextHandoffAt = Date.now() + 1_000; return; }
      const p2pRtt = await peer.probe();
      const started = Date.now();
      const source = this.socket;
      if (!source || !await this.probeConnection(source, generation)) return;
      const relayRtt = Date.now() - started;
      if (Math.max(p2pRtt, this.auxiliaryRtt) > Math.max(100, relayRtt * 1.25)) {
        throw new Error('P2P latency is worse than the live relay');
      }
      if (epoch === this.handoffEpoch && this.handoffIsIdle()) await this.promotePreparedPeer(peer);
    } catch (error) {
      if (epoch !== this.handoffEpoch || this.recoveringRelay || this.auxiliary !== peer) return;
      if (error instanceof RemoteAuthRevokedError) { this.handleLiveSocketClose(4401); return; }
      this.auxiliary?.close();
      this.auxiliary = null;
      this.nextHandoffAt = Date.now() + 60_000;
    } finally {
      if (epoch === this.handoffEpoch) this.handoffRunning = false;
    }
  }

  private async promotePreparedPeer(peer: RemoteStandbyConnection): Promise<void> {
    const source = this.socket;
    const sourceRoute = this.state.activeRoute;
    const sourceTransport = this.routeTransport;
    const epoch = this.handoffEpoch;
    const activity = this.activityVersion;
    if (!source || !sourceRoute || !sourceTransport || !this.handoffIsIdle()) return;
    const hello = await peer.activate();
    if (!this.desired || epoch !== this.handoffEpoch || this.auxiliary !== peer) return;
    // Failure recovery may take ownership of the same in-flight relay activation.
    // It must receive this snapshot without the abandoned promotion demoting it.
    if (this.recoveringRelay || this.socket !== source) return;
    // New work can arrive while the replacement snapshot is being prepared. Keep the
    // original connection and try later rather than cancelling or replaying that work.
    if (!this.handoffIsIdle() || activity !== this.activityVersion ||
        hello.snapshot.sequence !== this.lastEventSequence || hello.snapshot.status === 'busy' ||
        (peer.route.kind === 'webrtc' && peer.socket?.webRtcPath !== 'direct')) {
      await peer.standby();
      this.nextHandoffAt = Date.now() + 1_000;
      return;
    }
    const previous = this.primaryPeer ?? this.createHandoffPeer(sourceRoute, sourceTransport);
    previous.attach(source, true);
    this.finishConnectionProbe(false);
    this.primaryPeer = peer;
    this.socket = peer.socket;
    this.routeTransport = peer.transport;
    this.auxiliary = sourceRoute.kind === 'relay' ? previous : null;
    if (this.auxiliary) {
      void previous.standby().catch(() => {
        previous.close();
        if (this.auxiliary === previous) this.auxiliary = null;
      });
    } else previous.close();
    // At an identical sequence, the UI already has this state (and may have loaded
    // older history). Do not replace it with another recent-history hello.
    this.acceptHandoffHello(peer, hello, false);
    this.nextHandoffAt = Date.now() + (peer.route.kind === 'relay' ? 60_000 : this.heartbeatIntervalMs);
  }

  private acceptHandoffHello(peer: RemoteStandbyConnection, hello: RemoteHello, notifySnapshot = true): void {
    const path = peer.socket?.webRtcPath;
    const route = path ? { ...peer.route, label: path === 'direct' ? 'WebRTC · P2P' : 'WebRTC · TURN' } : peer.route;
    this.onHelloReceived(this.env!, route, hello, notifySnapshot);
    if (peer.closed || this.primaryPeer !== peer) return;
    if (!notifySnapshot) this.callbacks.onHandoff?.(hello);
    peer.commit(hello.snapshot.sequence);
  }

  private async recoverViaRelay(code: number, reason?: string): Promise<void> {
    if (this.recoveringRelay) return;
    const peer = this.auxiliary;
    if (!peer?.canActivate) return;
    this.recoveringRelay = true;
    const epoch = this.handoffEpoch;
    this.clearTimers();
    this.releasePrimary();
    // Never resend a command with an unknown outcome after a failed transport.
    this.rejectAllPending(new Error('Connection lost; command outcome may be unknown. Not retried.'));
    this.setState({ ...this.state, phase: 'reconnecting', activeRoute: null, error: null });
    try {
      const hello = await peer.activate();
      if (!this.desired || epoch !== this.handoffEpoch) return;
      // The backup can close after resolving its hello but before we own it.
      // No live socket or timers remain here, so restart normal reconnection.
      if (peer.closed) throw new Error('Backup closed during activation');
      this.auxiliary = null;
      this.primaryPeer = peer;
      this.socket = peer.socket;
      this.routeTransport = peer.transport;
      // The backup is authenticated to the same session. At the live sequence,
      // preserve loaded history; only a changed sequence needs a new snapshot.
      this.acceptHandoffHello(peer, hello, hello.snapshot.sequence !== this.lastEventSequence);
      this.nextHandoffAt = Date.now() + 60_000;
    } catch {
      if (!this.desired || epoch !== this.handoffEpoch) return;
      this.teardownSocket();
      this.scheduleReconnect(reason || `Connection closed (${code})`);
    } finally {
      if (epoch === this.handoffEpoch) this.recoveringRelay = false;
    }
  }

  private async checkForBetterRoute(): Promise<void> {
    // Hybrid routes are prepared and authenticated separately, without tearing down the live socket.
    if (this.handoffRunning || this.recoveringRelay) return;
    if (this.checkingBetterRoute) return;
    const env = this.env;
    const active = this.state.activeRoute;
    const gen = this.connectGeneration;
    const source = this.socket;
    const activity = this.activityVersion;
    // Unlike a standby promotion, switching to a direct route tears down the
    // current socket. Never interrupt an RPC or a stream to optimize a healthy route.
    const canSwitch = () => this.desired && gen === this.connectGeneration && source === this.socket
      && this.state.phase === 'connected' && activity === this.activityVersion
      && !this.isWebRtcRecovering() && this.handoffIsIdle();
    if (!env || !active || !source || !canSwitch()) return;
    const signal = this.connectAbort?.signal;
    this.checkingBetterRoute = true;
    try {
      const sorted = env.directory ? directoryRemoteRoutes(env) : sortRemoteRoutes(env.routes);
      const activeRank = ROUTE_PRIORITY[active.kind];
      for (const candidate of sorted) {
        if (!canSwitch()) return;
        if (candidate.kind === 'webrtc' || candidate.kind === 'relay') continue;
        if (ROUTE_PRIORITY[candidate.kind] >= activeRank) break;
        if (env.pairedOverHttps && !candidate.httpBaseUrl.startsWith('https://')) continue;
        try {
          const transport = this.transport.forRoute?.(candidate) ?? this.transport;
          const descriptor = await (async () => {
            if (env.directory) await verifyRemoteDirectoryHost({ fetch: (url, init) => transport.fetch(url, init),
              randomBytes: this.transport.randomBytes }, env.directory, env.environmentId, candidate.httpBaseUrl, signal);
            return fetchEnvironmentDescriptor(transport, candidate.httpBaseUrl, 2_000, Boolean(env.directory), signal);
          })().finally(() => {
            if (transport !== this.transport) transport.dispose?.();
          });
          if (!canSwitch()) return;
          if (descriptor.environmentId === env.environmentId) {
            // Faster route is reachable (e.g. phone returned to home Wi-Fi) — switch over!
            this.clearTimers();
            this.teardownSocket(1000, 'switching to faster route');
            const retry = ++this.connectGeneration;
            this.setState({
              ...this.state,
              phase: 'reconnecting',
              activeRoute: null,
              error: null,
            });
            void this.runConnectAttempt(retry);
            return;
          }
        } catch {
          // Not reachable yet; keep current route
        }
      }
    } finally {
      this.checkingBetterRoute = false;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Live Conversation Snapshot Reducer (shared by mobile UI & tests)   */
/* ------------------------------------------------------------------ */

/** A pinned activity can be visible even though its old position precedes the contiguous suffix. */
export function historyOffsetAfterToolReplacement(offset: number, position?: number): number {
  return position !== undefined && Number.isSafeInteger(position) && position >= 0 && position < offset ? offset - 1 : offset;
}

export function applyRemoteAgentEvent(snapshot: AgentSnapshot | null, envelope: { sequence: number; event: import('./index.ts').AgentUiEvent }): AgentSnapshot | null {
  const { event, sequence } = envelope;
  if (snapshot && sequence <= snapshot.sequence) {
    return snapshot;
  }
  if (event.type === 'ready') {
    const sameSession = Boolean(
      snapshot &&
      snapshot.cwd === event.cwd &&
      snapshot.sessionId === event.sessionId &&
      snapshot.sessionPath === event.sessionPath,
    );
    return {
      sequence,
      ...(snapshot?.sessionRuntimes ? { sessionRuntimes: snapshot.sessionRuntimes } : {}),
      subagentFleet: sameSession ? (snapshot?.subagentFleet ?? null) : null,
      extensionWidgets: sameSession ? (snapshot?.extensionWidgets ?? []) : [],
      backgroundTasks: sameSession ? (snapshot?.backgroundTasks ?? []) : [],
      ...(event.agent ? { agent: event.agent } : {}),
      ...(event.defaultAgentId ? { defaultAgentId: event.defaultAgentId } : snapshot?.defaultAgentId ? { defaultAgentId: snapshot.defaultAgentId } : {}),
      status: sameSession && snapshot?.status === 'busy' ? 'busy' : 'idle',
      statusMessage: undefined,
      retryAttempt: undefined,
      retryMaxAttempts: undefined,
      model: event.model,
      modelName: event.modelName ?? null,
      modelProvider: event.modelProvider,
      thinkingLevel: event.thinkingLevel,
      availableThinkingLevels: event.availableThinkingLevels,
      contextUsage: event.contextUsage,
      cwd: event.cwd,
      sessionId: event.sessionId,
      sessionPath: event.sessionPath,
      messages: event.messages,
      activities: event.activities,
      runs: event.runs ?? [],
      queuedCount: 0,
      queuedMessages: [],
      fileChanges: event.fileChanges,
      fileChangeTurns: event.fileChangeTurns ?? [],
      fileChangeActiveRunId: event.fileChangeActiveRunId ?? null,
      ...(event.historyTotal !== undefined ? { historyTotal: event.historyTotal } : {}),
      historyOffset: event.historyOffset,
      error: null,
      errorInfo: null,
    };
  }
  if (!snapshot) return null;

  switch (event.type) {
    case 'reset':
      return {
        ...snapshot,
        sequence,
        status: 'uninitialized',
        statusMessage: undefined,
        retryAttempt: undefined,
        retryMaxAttempts: undefined,
        model: '',
        modelName: null,
        modelProvider: '',
        agent: undefined,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        contextUsage: null,
        cwd: event.cwd,
        sessionId: null,
        sessionPath: null,
        messages: [],
        activities: [],
        runs: [],
        queuedCount: 0,
        queuedMessages: [],
        fileChanges: [],
        fileChangeTurns: [],
        fileChangeActiveRunId: null,
        subagentFleet: null,
        extensionWidgets: [],
        backgroundTasks: [],
        historyTotal: 0,
        historyOffset: 0,
        error: null,
        errorInfo: null,
      };
    case 'status':
      return {
        ...snapshot,
        sequence,
        status: event.status,
        statusMessage: event.message,
        retryAttempt: event.attempt,
        retryMaxAttempts: event.maxAttempts,
        ...(event.status === 'busy' ? { error: null, errorInfo: null } : {}),
        ...(event.status === 'error'
          ? {
              runs: (snapshot.runs ?? []).map((run) =>
                run.status === 'running' ? { ...run, status: 'interrupted' as const, finishedAt: null } : run,
              ),
              messages: snapshot.messages.map((message) =>
                message.status === 'streaming'
                  ? {
                      ...message,
                      status: 'error' as const,
                      errorMessage: event.message ?? message.errorMessage,
                      thinkingStatus: message.thinkingStatus === 'streaming' ? ('error' as const) : message.thinkingStatus,
                    }
                  : message,
              ),
              activities: snapshot.activities.map((activity) =>
                activity.status === 'running' ? { ...activity, status: 'interrupted' as const } : activity,
              ),
            }
          : {}),
      };
    case 'model':
      return {
        ...snapshot,
        sequence,
        ...(event.agent ? { agent: event.agent } : {}),
        model: event.model,
        modelName: event.modelName ?? null,
        modelProvider: event.modelProvider,
        thinkingLevel: event.thinkingLevel,
        availableThinkingLevels: event.availableThinkingLevels,
        contextUsage: event.contextUsage,
      };
    case 'thinking-level':
      return { ...snapshot, sequence, thinkingLevel: event.level };
    case 'context-usage':
      return { ...snapshot, sequence, contextUsage: event.contextUsage };
    case 'run': {
      const existing = snapshot.runs ?? [];
      const idx = existing.findIndex((r) => r.id === event.run.id);
      const runs = idx >= 0
        ? existing.map((r, i) => (i === idx ? event.run : r))
        : [...existing, event.run];
      return { ...snapshot, sequence, runs };
    }
    case 'user-message':
      return {
        ...snapshot,
        sequence,
        messages: [
          ...snapshot.messages.filter((m) => m.id !== event.id),
          {
            id: event.id,
            order: event.order,
            role: 'user',
            ...(event.timestamp !== undefined ? { timestamp: event.timestamp } : {}),
            text: event.text,
            status: 'done',
            ...(event.runId ? { runId: event.runId } : {}),
            ...(event.attachments ? { attachments: event.attachments } : {}),
            ...(event.attachmentsOmitted !== undefined ? { attachmentsOmitted: event.attachmentsOmitted } : {}),
            ...(event.attachmentReferences ? { attachmentReferences: event.attachmentReferences } : {}),
          },
        ],
      };
    case 'system-message':
      return {
        ...snapshot,
        sequence,
        messages: [
          ...snapshot.messages.filter((m) => m.id !== event.id),
          {
            id: event.id,
            order: event.order,
            role: 'system',
            text: event.text,
            status: 'done',
            ...(event.systemKind ? { systemKind: event.systemKind } : {}),
            ...(event.runId ? { runId: event.runId } : {}),
          },
        ],
      };
    case 'assistant-start':
      return {
        ...snapshot,
        sequence,
        error: null,
        errorInfo: null,
        messages: [
          ...snapshot.messages.filter((m) => m.id !== event.id),
          {
            id: event.id,
            order: event.order,
            role: 'assistant',
            ...(event.timestamp !== undefined ? { timestamp: event.timestamp } : {}),
            text: '',
            status: 'streaming',
            ...(event.runId ? { runId: event.runId } : {}),
          },
        ],
      };
    case 'assistant-delta':
    case 'assistant-thinking': {
      // A notice may follow the active reply. Ignore late tokens after completion
      // or a host error, but still acknowledge their sequence during replay.
      let index = snapshot.messages.length - 1;
      while (index >= 0 && snapshot.messages[index]!.id !== event.id) index--;
      const message = snapshot.messages[index];
      if (message?.role !== 'assistant' || message.status !== 'streaming') return { ...snapshot, sequence };
      const messages = snapshot.messages.slice();
      messages[index] = event.type === 'assistant-delta'
        ? { ...message, text: message.text + event.delta }
        : { ...message, thinking: event.thinking, thinkingStatus: event.thinkingStatus, thinkingTruncated: event.thinkingTruncated };
      return { ...snapshot, sequence, messages };
    }
    case 'assistant-end':
      return {
        ...snapshot,
        sequence,
        messages: snapshot.messages.map((m) =>
          m.id === event.id
            ? {
                ...m,
                text: event.text || m.text,
                thinking: event.thinking ?? m.thinking,
                thinkingTruncated: event.thinkingTruncated ?? m.thinkingTruncated,
                thinkingStatus:
                  event.thinkingStatus ??
                  (m.thinkingStatus
                    ? event.errorMessage
                      ? 'error'
                      : event.aborted
                        ? 'interrupted'
                        : 'done'
                    : undefined),
                ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
                ...(event.error ? { error: event.error } : {}),
                status: event.aborted || event.errorMessage ? 'error' : 'done',
              }
            : m,
        ),
        ...(event.errorMessage ? { error: event.errorMessage, errorInfo: event.error ?? null } : {}),
      };
    case 'tool': {
      if (event.replacedPosition !== undefined) {
        return {
          ...snapshot,
          sequence,
          ...(snapshot.historyOffset !== undefined
            ? { historyOffset: historyOffsetAfterToolReplacement(snapshot.historyOffset, event.replacedPosition) } : {}),
          activities: [...snapshot.activities.filter(a => a.id !== event.activity.id), event.activity],
        };
      }
      const exists = snapshot.activities.some((a) => a.id === event.activity.id);
      return {
        ...snapshot,
        sequence,
        activities: exists
          ? snapshot.activities.map((a) => (a.id === event.activity.id ? event.activity : a))
          : [...snapshot.activities, event.activity],
      };
    }
    case 'queue':
      return { ...snapshot, sequence, queuedCount: event.count, queuedMessages: event.items };
    case 'file-changes':
      return {
        ...snapshot,
        sequence,
        fileChanges: event.items,
        fileChangeTurns: event.turns,
        fileChangeActiveRunId: event.activeRunId,
      };
    case 'subagent-fleet':
      if (event.sessionPath !== undefined && event.sessionPath !== snapshot.sessionPath) {
        return { ...snapshot, sequence };
      }
      return { ...snapshot, sequence, subagentFleet: event.fleet };
    case 'extension-widgets':
      if (event.sessionId !== snapshot.sessionId || event.sessionPath !== snapshot.sessionPath) return { ...snapshot, sequence };
      return { ...snapshot, sequence, extensionWidgets: event.widgets };
    case 'background-tasks':
      if (event.sessionPath !== undefined && event.sessionPath !== snapshot.sessionPath) {
        return { ...snapshot, sequence };
      }
      if (event.sessionId !== undefined && event.sessionId !== snapshot.sessionId) {
        return { ...snapshot, sequence };
      }
      return { ...snapshot, sequence, backgroundTasks: event.tasks };
    case 'session-runtime': {
      const existing = snapshot.sessionRuntimes ?? [];
      const eventCwdKey = remoteWorkspaceKey(event.cwd);
      const filtered = existing.filter(
        (item) => !(remoteWorkspaceKey(item.cwd) === eventCwdKey && item.path === event.path),
      );
      return {
        ...snapshot,
        sequence,
        sessionRuntimes: [...filtered, { cwd: event.cwd, path: event.path, runtime: event.runtime }],
      };
    }
    case 'error':
      return { ...snapshot, sequence, error: event.message, errorInfo: event.error ?? null };
    default:
      return { ...snapshot, sequence };
  }
}

export function mergeRemotePendingDialog(
  current: readonly UiExtensionDialogRequest[],
  incoming: UiExtensionDialogRequest,
): UiExtensionDialogRequest[] {
  if (incoming.kind === 'notify') return [...current];
  return [...current.filter((item) => item.id !== incoming.id), incoming];
}

export function removeRemotePendingDialog(
  current: readonly UiExtensionDialogRequest[],
  id: string,
): UiExtensionDialogRequest[] {
  return current.filter((item) => item.id !== id);
}

/** Same folder identity as the desktop sidebar: Windows drive and UNC paths compare case-insensitively. */
export function remoteWorkspaceKey(path: string): string {
  const portable = path.replace(/\\/g, '/');
  const normalized = portable.replace(/\/+$/, '') || (portable.startsWith('/') ? '/' : '');
  return /^[a-z]:(?:\/|$)/i.test(normalized) || normalized.startsWith('//')
    ? normalized.toLowerCase()
    : normalized;
}

/** Folders the desktop creates for conversations started without a project. */
export function isRemoteConversationWorkspace(path: string, conversationWorkspaces: readonly string[]): boolean {
  const key = remoteWorkspaceKey(path);
  return conversationWorkspaces.some((item) => remoteWorkspaceKey(item) === key);
}

/** Matches an extension approval/input request against the conversation currently displayed on mobile. */
export function remoteDialogMatchesSnapshot(
  request: UiExtensionDialogRequest,
  snapshot: Pick<AgentSnapshot, 'cwd' | 'sessionId' | 'sessionPath'> | null,
): boolean {
  if (!snapshot) return false;
  if (!request.scope) return true;
  if (remoteWorkspaceKey(request.scope.cwd) !== remoteWorkspaceKey(snapshot.cwd)) return false;
  if (request.scope.sessionPath && snapshot.sessionPath) {
    return remoteWorkspaceKey(request.scope.sessionPath) === remoteWorkspaceKey(snapshot.sessionPath);
  }
  return request.scope.sessionId == null || request.scope.sessionId === snapshot.sessionId;
}

export interface RemoteWorkspaceGroups {
  /** One tab per project, in the desktop's order. */
  readonly projects: string[];
  /** Conversation folders; the desktop lists their sessions together as "Unassigned sessions". */
  readonly conversations: string[];
}

/** Splits `agent.listWorkspaces` like the desktop sidebar; paths keep the host's spelling for later RPCs. */
export function groupRemoteWorkspaces(
  workspaces: readonly string[],
  conversationWorkspaces: readonly string[],
): RemoteWorkspaceGroups {
  const conversationKeys = new Set(conversationWorkspaces.map(remoteWorkspaceKey));
  const seen = new Set<string>();
  const projects: string[] = [];
  const conversations: string[] = [];
  for (const workspace of workspaces) {
    const key = remoteWorkspaceKey(workspace);
    if (seen.has(key)) continue;
    seen.add(key);
    (conversationKeys.has(key) ? conversations : projects).push(workspace);
  }
  return { projects, conversations };
}

/** Sessions of several folders as one list: pinned first, then most recently modified. */
export function mergeRemoteSessionLists(
  lists: readonly (readonly UiSessionSummary[] | undefined)[],
): UiSessionSummary[] {
  const seen = new Set<string>();
  const merged: UiSessionSummary[] = [];
  for (const list of lists) {
    for (const session of list ?? []) {
      if (seen.has(session.path)) continue;
      seen.add(session.path);
      merged.push(session);
    }
  }
  const modifiedAt = (session: UiSessionSummary) => {
    const time = Date.parse(session.modified);
    return Number.isFinite(time) ? time : 0;
  };
  return merged.sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) || modifiedAt(b) - modifiedAt(a));
}

export type RemoteSessionScope =
  | { readonly kind: 'all' }
  | { readonly kind: 'project'; readonly cwd: string }
  | { readonly kind: 'unassigned' };

export interface RemoteSessionStateSummary {
  readonly waiting: number;
  readonly subagents: number;
  readonly running: number;
  readonly failed: number;
  readonly unread: number;
}

export interface RemoteScopedSessionEntry {
  readonly cwd: string;
  readonly session: UiSessionSummary;
  readonly runtime: UiSessionRuntimeState | undefined;
}

/** Keeps the user's selected scope valid when projects appear or disappear on the desktop. */
export function resolveRemoteSessionScope(
  scope: RemoteSessionScope,
  groups: RemoteWorkspaceGroups,
  hasLoadedWorkspaces: boolean,
): RemoteSessionScope {
  if (scope.kind === 'all' || !hasLoadedWorkspaces) return scope;
  if (scope.kind === 'project') {
    const key = remoteWorkspaceKey(scope.cwd);
    const match = groups.projects.find((cwd) => remoteWorkspaceKey(cwd) === key);
    return match ? { kind: 'project', cwd: match } : { kind: 'all' };
  }
  return groups.conversations.length > 0 ? scope : { kind: 'all' };
}

/** Orders every workspace for progressive session loading: active cwd first, then projects, then unassigned folders. */
export function buildPrioritizedRemoteWorkspaces(
  snapshotCwd: string | null | undefined,
  groups: RemoteWorkspaceGroups,
): string[] {
  const all = [...groups.projects, ...groups.conversations];
  const ordered: string[] = [];
  const seen = new Set<string>();
  const push = (cwd: string | null | undefined) => {
    if (!cwd) return;
    const key = remoteWorkspaceKey(cwd);
    if (!key || seen.has(key)) return;
    seen.add(key);
    ordered.push(cwd);
  };
  if (snapshotCwd) {
    const activeKey = remoteWorkspaceKey(snapshotCwd);
    const canonical = all.find((cwd) => remoteWorkspaceKey(cwd) === activeKey) ?? snapshotCwd;
    push(canonical);
  }
  for (const cwd of all) push(cwd);
  return ordered;
}

/** Indexes sessionsByCwd by canonical workspace key so Windows path casing differences stay matched. */
export function indexRemoteSessionsByWorkspaceKey(
  sessionsByCwd: Readonly<Record<string, readonly UiSessionSummary[]>>,
): ReadonlyMap<string, readonly UiSessionSummary[]> {
  const map = new Map<string, readonly UiSessionSummary[]>();
  for (const [cwd, list] of Object.entries(sessionsByCwd)) {
    const key = remoteWorkspaceKey(cwd);
    if (!key) continue;
    const existing = map.get(key);
    map.set(key, existing ? mergeRemoteSessionLists([existing, list]) : list);
  }
  return map;
}

function remoteRuntimeKey(cwdKey: string, path: string): string {
  return `${cwdKey}\0${path}`;
}

/** Aggregates live session states across one or more folders, matching the desktop sidebar badges. */
export function summarizeRemoteWorkspaceStates(
  cwds: readonly string[],
  sessionsByKey: ReadonlyMap<string, readonly UiSessionSummary[]>,
  sessionRuntimes: readonly UiSessionRuntimeSummary[] | undefined,
): RemoteSessionStateSummary {
  const liveByKey = new Map<string, UiSessionRuntimeState>();
  const liveByCwdKey = new Map<string, UiSessionRuntimeSummary[]>();
  for (const item of sessionRuntimes ?? []) {
    const cwdKey = remoteWorkspaceKey(item.cwd);
    liveByKey.set(remoteRuntimeKey(cwdKey, item.path), item.runtime);
    const bucket = liveByCwdKey.get(cwdKey);
    if (bucket) bucket.push(item);
    else liveByCwdKey.set(cwdKey, [item]);
  }

  let waiting = 0;
  let subagents = 0;
  let running = 0;
  let failed = 0;
  let unread = 0;

  const seenCwdKeys = new Set<string>();
  const seenPaths = new Set<string>();
  for (const cwd of cwds) {
    const cwdKey = remoteWorkspaceKey(cwd);
    if (!cwdKey || seenCwdKeys.has(cwdKey)) continue;
    seenCwdKeys.add(cwdKey);
    const list = sessionsByKey.get(cwdKey);
    if (list) {
      for (const session of list) {
        if (session.archived || seenPaths.has(session.path)) continue;
        seenPaths.add(session.path);
        const runtime = liveByKey.get(remoteRuntimeKey(cwdKey, session.path)) ?? session.runtime;
        if (runtime?.phase === 'running') running += 1;
        if (runtime?.phase === 'waiting-input' || runtime?.phase === 'waiting-approval') waiting += 1;
        if (runtime?.subagentRunning) subagents += 1;
        if (runtime?.phase === 'failed') failed += 1;
        if (session.unread) unread += 1;
      }
      continue;
    }
    // Before this folder's listing arrives, still surface live runtime activity reported in snapshot.sessionRuntimes.
    for (const item of liveByCwdKey.get(cwdKey) ?? []) {
      if (seenPaths.has(item.path)) continue;
      seenPaths.add(item.path);
      if (item.runtime.phase === 'running') running += 1;
      if (item.runtime.phase === 'waiting-input' || item.runtime.phase === 'waiting-approval') waiting += 1;
      if (item.runtime.subagentRunning) subagents += 1;
      if (item.runtime.phase === 'failed') failed += 1;
    }
  }

  return { waiting, subagents, running, failed, unread };
}

/** Collects, deduplicates, merges live runtimes, sorts, and filters conversations for the selected drawer scope. */
export function collectRemoteScopedSessions(options: {
  readonly cwds: readonly string[];
  readonly sessionsByKey: ReadonlyMap<string, readonly UiSessionSummary[]>;
  readonly sessionRuntimes: readonly UiSessionRuntimeSummary[] | undefined;
  readonly query?: string;
}): RemoteScopedSessionEntry[] {
  const liveByKey = new Map<string, UiSessionRuntimeState>();
  for (const item of options.sessionRuntimes ?? []) {
    liveByKey.set(remoteRuntimeKey(remoteWorkspaceKey(item.cwd), item.path), item.runtime);
  }

  const seenCwdKeys = new Set<string>();
  const seenPaths = new Set<string>();
  const merged: RemoteScopedSessionEntry[] = [];
  for (const cwd of options.cwds) {
    const cwdKey = remoteWorkspaceKey(cwd);
    if (!cwdKey || seenCwdKeys.has(cwdKey)) continue;
    seenCwdKeys.add(cwdKey);
    for (const session of options.sessionsByKey.get(cwdKey) ?? []) {
      if (session.archived || seenPaths.has(session.path)) continue;
      seenPaths.add(session.path);
      merged.push({
        cwd,
        session,
        runtime: liveByKey.get(remoteRuntimeKey(cwdKey, session.path)) ?? session.runtime,
      });
    }
  }

  const modifiedAt = (session: UiSessionSummary) => {
    const time = Date.parse(session.modified);
    return Number.isFinite(time) ? time : 0;
  };
  merged.sort(
    (a, b) =>
      Number(b.session.pinned === true) - Number(a.session.pinned === true) ||
      modifiedAt(b.session) - modifiedAt(a.session),
  );

  const q = (options.query ?? '').trim().toLowerCase();
  if (!q) return merged;
  return merged.filter((entry) => `${entry.session.name ?? ''} ${entry.session.firstMessage}`.toLowerCase().includes(q));
}
