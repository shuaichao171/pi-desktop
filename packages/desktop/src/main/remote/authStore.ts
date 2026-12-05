/**
 * Persistent authentication store for Pi Desktop remote access.
 *
 * Security invariants (adapted from T3 Code's EnvironmentAuth):
 * - Environment ID persists across restarts and IP changes.
 * - Pairing codes are high-entropy, hashed with SHA-256 on disk, single-use,
 *   and time-bounded; raw secrets are returned ONLY at creation time.
 * - Client sessions carry explicit role/scopes, slide-expire after 30 days of
 *   inactivity (HTTP calls and WebSocket RPCs both count as activity), and emit
 *   revocation callbacks to close live sockets — on explicit revocation and when
 *   a session expires, so an open socket never outlives its session.
 * - WebSocket tickets are in-memory, 60-second TTL, single-use, and cleared on
 *   session revocation so long-lived access tokens never appear in WS URLs.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, copyFileSync } from 'node:fs';
import {
  REMOTE_PAIRING_DEFAULT_TTL_MINUTES,
  scopesForRemoteRole,
  type RemoteAccessRole,
  type RemoteAccessScope,
  type RemoteAttachmentMode,
  type RemoteHistoryMode,
  type RemoteClientSession,
  type RemotePairingGrant,
} from '@pidesktop/shared/remoteAccess';
import { CorruptStateFileError, readStateFile, writeStateFileAsync } from '../stateFiles.ts';

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const WS_TICKET_TTL_MS = 60 * 1000;
const MAX_PAIRING_GRANTS = 32;
const MAX_SESSIONS = 64;
const MAX_TICKETS_PER_SESSION = 16;
const MAX_TOTAL_TICKETS = 256;
const TICKET_PRUNE_THROTTLE_MS = 5_000;
/** Sliding-expiry writes are throttled so a busy client does not rewrite the auth file per request. */
const SESSION_SLIDE_THROTTLE_MS = 5 * 60_000;

interface StoredPairingGrant {
  readonly id: string;
  readonly label: string;
  /** True when the desktop user typed the device note; it then wins over the name the phone reports. */
  readonly labelFromDesktop?: boolean;
  readonly role: RemoteAccessRole;
  readonly scopes: readonly RemoteAccessScope[];
  readonly codeHash: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  consumedAt: string | null;
}

interface StoredSession {
  readonly sessionId: string;
  readonly label: string;
  readonly deviceType: RemoteClientSession['deviceType'];
  readonly os: RemoteClientSession['os'];
  readonly role: RemoteAccessRole;
  readonly scopes: readonly RemoteAccessScope[];
  readonly tokenHash: string;
  readonly createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
}

interface PersistedAuthState {
  readonly version: 1;
  readonly environmentId: string;
  pairingGrants: StoredPairingGrant[];
  sessions: StoredSession[];
}

interface PendingWsTicket {
  readonly ticketHash: string;
  readonly sessionId: string;
  readonly expiresAtMs: number;
  readonly attachmentMode?: RemoteAttachmentMode;
  readonly historyMode?: RemoteHistoryMode;
  readonly deliveryMode?: 'standby-v1';
}

export interface AuthenticatedRemoteSession {
  readonly sessionId: string;
  readonly label: string;
  readonly role: RemoteAccessRole;
  readonly scopes: ReadonlySet<RemoteAccessScope>;
  readonly scopeList: readonly RemoteAccessScope[];
  readonly expiresAt: string;
}

export interface AuthenticatedRemoteSocketSession extends AuthenticatedRemoteSession {
  readonly attachmentMode?: RemoteAttachmentMode;
  readonly historyMode?: RemoteHistoryMode;
  readonly deliveryMode?: 'standby-v1';
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function isPersistedAuthState(value: unknown): value is PersistedAuthState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const obj = value as Partial<PersistedAuthState>;
  return (
    obj.version === 1 &&
    typeof obj.environmentId === 'string' &&
    obj.environmentId.length > 0 &&
    Array.isArray(obj.pairingGrants) && obj.pairingGrants.every(isStoredPairingGrant) &&
    Array.isArray(obj.sessions) && obj.sessions.every(isStoredSession)
  );
}

function isAuthRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function hasValidPermissions(value: Record<string, unknown>): boolean {
  if (value.role !== 'full' && value.role !== 'read-only') return false;
  const allowed = scopesForRemoteRole(value.role);
  return Array.isArray(value.scopes) && value.scopes.every((scope) => allowed.includes(scope));
}

function isStoredPairingGrant(value: unknown): value is StoredPairingGrant {
  return isAuthRecord(value) && typeof value.id === 'string' && value.id.length > 0 &&
    typeof value.label === 'string' &&
    (value.labelFromDesktop === undefined || typeof value.labelFromDesktop === 'boolean') &&
    hasValidPermissions(value) && typeof value.codeHash === 'string' && /^[a-f0-9]{64}$/.test(value.codeHash) &&
    isTimestamp(value.createdAt) && isTimestamp(value.expiresAt) &&
    (value.consumedAt === null || isTimestamp(value.consumedAt));
}

function isStoredSession(value: unknown): value is StoredSession {
  return isAuthRecord(value) && typeof value.sessionId === 'string' && value.sessionId.length > 0 &&
    typeof value.label === 'string' &&
    ['mobile', 'tablet', 'desktop', 'unknown'].includes(value.deviceType as string) &&
    ['ios', 'android', 'macos', 'windows', 'linux', 'unknown'].includes(value.os as string) &&
    hasValidPermissions(value) && typeof value.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(value.tokenHash) &&
    isTimestamp(value.createdAt) && isTimestamp(value.lastSeenAt) && isTimestamp(value.expiresAt);
}

function sanitizeLabel(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
  return cleaned || fallback;
}

function toPublicGrant({ codeHash: _hash, labelFromDesktop: _fromDesktop, ...grant }: StoredPairingGrant): RemotePairingGrant {
  return { ...grant };
}

export class RemoteAuthStore {
  private readonly filePath: string;
  private state: PersistedAuthState;
  private writeQueue: Promise<void> = Promise.resolve();
  /** A failed read/backup must never allow a later mutation to replace the source. */
  private persistenceError: unknown;
  private readonly tickets = new Map<string, PendingWsTicket>();
  private lastTicketPruneAt = 0;
  private readonly activeConnections = new Map<string, { count: number; connectedAt: string; remoteAddress: string | null }>();
  private readonly revokeListeners = new Set<(sessionId: string) => void>();
  private readonly changeListeners = new Set<() => void>();

  constructor(filePath: string) {
    this.filePath = filePath;
    const defaultState = (): PersistedAuthState => ({
      version: 1,
      environmentId: randomUUID(),
      pairingGrants: [],
      sessions: [],
    });
    let loaded = defaultState();
    let shouldPersistInitial = false;
    let needsBackup = false;
    try {
      const candidate = readStateFile(filePath, () => {
        shouldPersistInitial = true;
        return loaded;
      }, (_value: unknown): _value is unknown => true);
      if (isPersistedAuthState(candidate)) {
        loaded = candidate;
      } else {
        // Validate credentials independently: one damaged record must not revoke
        // every other device. Never relax the permissions/hash/date validators.
        if (isAuthRecord(candidate) && candidate.version === 1) {
          loaded = {
            version: 1,
            environmentId: typeof candidate.environmentId === 'string' && candidate.environmentId.length > 0
              ? candidate.environmentId : loaded.environmentId,
            pairingGrants: Array.isArray(candidate.pairingGrants) ? candidate.pairingGrants.filter(isStoredPairingGrant) : [],
            sessions: Array.isArray(candidate.sessions) ? candidate.sessions.filter(isStoredSession) : [],
          };
        }
        needsBackup = true;
      }
    } catch (error) {
      if (error instanceof CorruptStateFileError) needsBackup = true;
      else this.persistenceError = error;
    }
    if (needsBackup) {
      try {
        // Keep the source in place until the atomic recovery write succeeds;
        // otherwise a failed write would make the next launch look like first use.
        copyFileSync(filePath, `${filePath}.corrupt-${Date.now()}-${randomUUID()}.bak`, constants.COPYFILE_EXCL);
        shouldPersistInitial = true;
      } catch (error) {
        this.persistenceError = error;
      }
    }
    if (this.persistenceError) {
      console.error('Failed to load or back up remote authentication state; writes disabled until restart:', this.persistenceError);
    }
    this.state = loaded;
    this.pruneExpired();
    if (shouldPersistInitial) {
      this.persistInBackground();
    }
  }

  get environmentId(): string {
    return this.state.environmentId;
  }

  onSessionRevoked(listener: (sessionId: string) => void): () => void {
    this.revokeListeners.add(listener);
    return () => {
      this.revokeListeners.delete(listener);
    };
  }

  onChanged(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  listPairingGrants(): RemotePairingGrant[] {
    this.pruneExpired();
    return this.state.pairingGrants.map(toPublicGrant);
  }

  listSessions(): RemoteClientSession[] {
    this.pruneExpired();
    return this.state.sessions.map(({ tokenHash: _ignored, ...session }) => {
      const live = this.activeConnections.get(session.sessionId);
      return {
        ...session,
        connected: Boolean(live && live.count > 0),
        connectedAt: live?.connectedAt ?? null,
        remoteAddress: live?.remoteAddress ?? null,
      };
    });
  }

  async createPairingGrant(input: {
    readonly label?: string;
    readonly role: RemoteAccessRole;
    readonly expiresInMinutes?: number;
  }): Promise<{ readonly grant: RemotePairingGrant; readonly code: string }> {
    this.assertWritable();
    this.pruneExpired();
    const rawTtl = typeof input.expiresInMinutes === 'number' && Number.isFinite(input.expiresInMinutes)
      ? input.expiresInMinutes
      : REMOTE_PAIRING_DEFAULT_TTL_MINUTES;
    const ttlMinutes = Math.max(1, Math.min(60, Math.round(rawTtl)));
    const now = Date.now();
    const id = randomUUID();
    const code = randomBytes(24).toString('base64url');
    const scopes = scopesForRemoteRole(input.role);
    const desktopLabel = sanitizeLabel(input.label, '');
    const stored: StoredPairingGrant = {
      id,
      label: desktopLabel || (input.role === 'read-only' ? 'Read-only device' : 'Mobile device'),
      labelFromDesktop: desktopLabel.length > 0,
      role: input.role,
      scopes,
      codeHash: sha256Hex(code),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMinutes * 60_000).toISOString(),
      consumedAt: null,
    };
    this.state.pairingGrants.unshift(stored);
    if (this.state.pairingGrants.length > MAX_PAIRING_GRANTS) {
      this.state.pairingGrants.length = MAX_PAIRING_GRANTS;
    }
    await this.persist();
    this.emitChanged();
    return { grant: toPublicGrant(stored), code };
  }

  async revokePairingGrant(grantId: string): Promise<boolean> {
    const before = this.state.pairingGrants.length;
    this.state.pairingGrants = this.state.pairingGrants.filter((g) => g.id !== grantId);
    if (this.state.pairingGrants.length === before) return false;
    await this.persist();
    this.emitChanged();
    return true;
  }

  async exchangePairingCode(input: {
    readonly code: string;
    readonly clientLabel?: string;
    readonly deviceType?: RemoteClientSession['deviceType'];
    readonly os?: RemoteClientSession['os'];
  }): Promise<{ readonly accessToken: string; readonly session: AuthenticatedRemoteSession } | null> {
    this.assertWritable();
    this.pruneExpired();
    const trimmed = input.code.trim();
    if (!trimmed || trimmed.length > 256) return null;
    const candidateHash = sha256Hex(trimmed);
    const now = Date.now();

    let matched: StoredPairingGrant | null = null;
    for (const grant of this.state.pairingGrants) {
      if (grant.consumedAt !== null) continue;
      if (Date.parse(grant.expiresAt) <= now) continue;
      if (constantTimeHexEqual(grant.codeHash, candidateHash)) {
        matched = grant;
        break;
      }
    }
    if (!matched) return null;

    // Consume immediately (single-use)
    matched.consumedAt = new Date(now).toISOString();
    // Remove consumed grant from pending list
    this.state.pairingGrants = this.state.pairingGrants.filter((g) => g.id !== matched!.id);

    const accessToken = `pdr_${randomBytes(32).toString('base64url')}`;
    const sessionId = randomUUID();
    const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();
    const stored: StoredSession = {
      sessionId,
      // A note typed on the desktop names the device; otherwise use what the phone reports.
      label: matched.labelFromDesktop ? matched.label : sanitizeLabel(input.clientLabel, matched.label),
      deviceType: input.deviceType ?? 'mobile',
      os: input.os ?? 'unknown',
      role: matched.role,
      scopes: [...matched.scopes],
      tokenHash: sha256Hex(accessToken),
      createdAt: new Date(now).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
      expiresAt,
    };
    this.state.sessions.unshift(stored);
    if (this.state.sessions.length > MAX_SESSIONS) {
      const removed = this.state.sessions.splice(MAX_SESSIONS);
      for (const old of removed) this.dropSessionRuntime(old.sessionId);
      for (const old of removed) this.notifySessionRevoked(old.sessionId);
    }
    await this.persist();
    this.emitChanged();

    return {
      accessToken,
      session: this.toAuthenticated(stored),
    };
  }

  authenticateBearer(authorizationHeader: string | undefined): AuthenticatedRemoteSession | null {
    if (!authorizationHeader || !/^Bearer\s+/i.test(authorizationHeader)) return null;
    const token = authorizationHeader.replace(/^Bearer\s+/i, '').trim();
    if (!token || token.length > 256) return null;
    this.pruneExpired();
    const candidateHash = sha256Hex(token);
    const now = Date.now();
    for (const session of this.state.sessions) {
      if (Date.parse(session.expiresAt) <= now) continue;
      if (constantTimeHexEqual(session.tokenHash, candidateHash)) {
        this.slideExpiry(session, now);
        return this.toAuthenticated(session);
      }
    }
    return null;
  }

  mintWebSocketTicket(sessionId: string, options?: { readonly attachmentMode?: RemoteAttachmentMode; readonly historyMode?: RemoteHistoryMode; readonly deliveryMode?: 'standby-v1' }): { readonly ticket: string; readonly expiresAt: string } | null {
    this.pruneExpired();
    const exists = this.state.sessions.some((s) => s.sessionId === sessionId);
    if (!exists) return null;
    const now = Date.now();
    if (this.tickets.size >= MAX_TOTAL_TICKETS || now - this.lastTicketPruneAt >= TICKET_PRUNE_THROTTLE_MS) {
      this.pruneExpiredTickets(now);
    }
    // Bound pending tickets per session and globally (evicting oldest entries first)
    let sessionTicketCount = 0;
    let oldestSessionTicketHash: string | null = null;
    for (const [hash, entry] of this.tickets.entries()) {
      if (entry.sessionId === sessionId) {
        if (oldestSessionTicketHash === null) oldestSessionTicketHash = hash;
        sessionTicketCount += 1;
      }
    }
    if (sessionTicketCount >= MAX_TICKETS_PER_SESSION && oldestSessionTicketHash !== null) {
      this.tickets.delete(oldestSessionTicketHash);
    }
    while (this.tickets.size >= MAX_TOTAL_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (oldest === undefined) break;
      this.tickets.delete(oldest);
    }
    const ticket = randomBytes(24).toString('base64url');
    const ticketHash = sha256Hex(ticket);
    const expiresAtMs = now + WS_TICKET_TTL_MS;
    this.tickets.set(ticketHash, { ticketHash, sessionId, expiresAtMs,
      ...(options?.attachmentMode === 'on-demand-v1' ? { attachmentMode: options.attachmentMode } : {}),
      ...(options?.historyMode === 'recent-v1' ? { historyMode: options.historyMode } : {}),
      ...(options?.deliveryMode === 'standby-v1' ? { deliveryMode: options.deliveryMode } : {}),
    });
    return { ticket, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  consumeWebSocketTicket(ticket: string): AuthenticatedRemoteSocketSession | null {
    const trimmed = ticket.trim();
    if (!trimmed || trimmed.length > 256) return null;
    const now = Date.now();
    if (this.tickets.size > 0 && now - this.lastTicketPruneAt >= TICKET_PRUNE_THROTTLE_MS) {
      this.pruneExpiredTickets(now);
    }
    const ticketHash = sha256Hex(trimmed);
    const entry = this.tickets.get(ticketHash);
    if (!entry) return null;
    // Always delete immediately — strictly single-use
    this.tickets.delete(ticketHash);
    if (entry.expiresAtMs <= now) return null;
    const session = this.state.sessions.find((s) => s.sessionId === entry.sessionId);
    if (!session || Date.parse(session.expiresAt) <= now) return null;
    this.slideExpiry(session, now);
    return { ...this.toAuthenticated(session),
      ...(entry.attachmentMode ? { attachmentMode: entry.attachmentMode } : {}),
      ...(entry.historyMode ? { historyMode: entry.historyMode } : {}),
      ...(entry.deliveryMode ? { deliveryMode: entry.deliveryMode } : {}),
    };
  }

  /**
   * Live WebSocket check for one RPC: false once the session was revoked or has
   * expired. An RPC is active use, so it slides the expiry like an HTTP call.
   */
  touchSession(sessionId: string): boolean {
    this.pruneExpired();
    const session = this.state.sessions.find((s) => s.sessionId === sessionId);
    if (!session) return false;
    this.slideExpiry(session, Date.now());
    return true;
  }

  /** Drops expired sessions and closes their sockets; the server calls this on its heartbeat. */
  sweepExpired(): void {
    this.pruneExpired();
  }

  markConnected(sessionId: string, remoteAddress: string | null): void {
    const existing = this.activeConnections.get(sessionId);
    if (existing) {
      existing.count += 1;
      existing.remoteAddress = remoteAddress ?? existing.remoteAddress;
    } else {
      this.activeConnections.set(sessionId, {
        count: 1,
        connectedAt: new Date().toISOString(),
        remoteAddress,
      });
    }
    this.emitChanged();
  }

  markDisconnected(sessionId: string): void {
    const existing = this.activeConnections.get(sessionId);
    if (!existing) return;
    existing.count -= 1;
    if (existing.count <= 0) {
      this.activeConnections.delete(sessionId);
    }
    this.emitChanged();
  }

  async revokeSession(sessionId: string): Promise<boolean> {
    const before = this.state.sessions.length;
    this.state.sessions = this.state.sessions.filter((s) => s.sessionId !== sessionId);
    if (this.state.sessions.length === before) return false;
    this.dropSessionRuntime(sessionId);
    // Notify immediately before disk I/O so live sockets always close even if persist fails or stalls.
    this.notifySessionRevoked(sessionId);
    this.emitChanged();
    await this.persist();
    return true;
  }

  async revokeAllSessions(): Promise<number> {
    const ids = this.state.sessions.map((s) => s.sessionId);
    if (ids.length === 0) return 0;
    this.state.sessions = [];
    this.tickets.clear();
    this.activeConnections.clear();
    for (const id of ids) this.notifySessionRevoked(id);
    this.emitChanged();
    await this.persist();
    return ids.length;
  }

  async flush(): Promise<void> {
    this.assertWritable();
    await this.writeQueue;
  }

  private toAuthenticated(stored: StoredSession): AuthenticatedRemoteSession {
    return {
      sessionId: stored.sessionId,
      label: stored.label,
      role: stored.role,
      scopes: new Set(stored.scopes),
      scopeList: [...stored.scopes],
      expiresAt: stored.expiresAt,
    };
  }

  /** Sliding expiry on active use, with throttled writes. */
  private slideExpiry(session: StoredSession, now: number): void {
    const lastSeenMs = Date.parse(session.lastSeenAt);
    if (Number.isFinite(lastSeenMs) && now - lastSeenMs <= SESSION_SLIDE_THROTTLE_MS) return;
    session.lastSeenAt = new Date(now).toISOString();
    session.expiresAt = new Date(now + SESSION_TTL_MS).toISOString();
    this.persistInBackground();
  }

  /** In-memory state tied to a session that no longer exists: pending tickets and live-connection counts. */
  private dropSessionRuntime(sessionId: string): void {
    for (const [hash, ticket] of this.tickets.entries()) {
      if (ticket.sessionId === sessionId) this.tickets.delete(hash);
    }
    this.activeConnections.delete(sessionId);
  }

  private pruneExpiredTickets(now = Date.now()): void {
    this.lastTicketPruneAt = now;
    for (const [hash, ticket] of this.tickets.entries()) {
      if (ticket.expiresAtMs <= now) this.tickets.delete(hash);
    }
  }

  private pruneExpired(): void {
    const now = Date.now();
    this.state.pairingGrants = this.state.pairingGrants.filter(
      (g) => g.consumedAt === null && Date.parse(g.expiresAt) > now,
    );
    // Expiry applies to connected devices too: an expired session is removed and
    // its live sockets are closed, exactly like an explicit revocation.
    const expired = this.state.sessions.filter((s) => !(Date.parse(s.expiresAt) > now));
    if (expired.length === 0) return;
    this.state.sessions = this.state.sessions.filter((s) => Date.parse(s.expiresAt) > now);
    for (const session of expired) this.dropSessionRuntime(session.sessionId);
    this.persistInBackground();
    for (const session of expired) this.notifySessionRevoked(session.sessionId);
    // pruneExpired runs inside list/read paths; announce the change after the caller finishes.
    queueMicrotask(() => this.emitChanged());
  }

  private notifySessionRevoked(sessionId: string): void {
    for (const listener of this.revokeListeners) {
      try {
        listener(sessionId);
      } catch {
        // isolate listener errors
      }
    }
  }

  private emitChanged(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch {
        // isolate listener errors
      }
    }
  }

  private persistInBackground(): void {
    if (this.persistenceError) return;
    // Read paths and expiry sweeps cannot await disk I/O. Handle their write
    // failures here so a full disk or locked state file cannot crash the host;
    // flush() still exposes the failure to shutdown and explicit mutations.
    void this.persist().catch((error: unknown) => {
      console.error('Failed to persist remote authentication state:', error);
    });
  }

  private assertWritable(): void {
    if (this.persistenceError) throw this.persistenceError;
  }

  private persist(): Promise<void> {
    if (this.persistenceError) return Promise.reject(this.persistenceError);
    const snapshot: PersistedAuthState = {
      version: 1,
      environmentId: this.state.environmentId,
      pairingGrants: this.state.pairingGrants.map((g) => ({ ...g })),
      sessions: this.state.sessions.map((s) => ({ ...s })),
    };
    this.writeQueue = this.writeQueue
      .catch(() => {})
      .then(() => writeStateFileAsync(this.filePath, snapshot));
    return this.writeQueue;
  }
}
