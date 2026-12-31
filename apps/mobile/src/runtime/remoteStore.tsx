import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { getRandomBytes, randomUUID } from 'expo-crypto';
import NetInfo from '@react-native-community/netinfo';
import type {
  AgentSnapshot,
  UiAgentStatus,
  UiAttachment,
  UiExtensionDialogRequest,
  UiExtensionDialogResponse,
  UiFileDiff,
  UiFileDiffScope,
  UiInputQueueScope,
  UiModelSummary,
  UiPdfInputRequest,
  UiPdfInputResult,
  UiNewSessionReceipt,
  UiSessionSummary,
  UiThinkingLevel,
  WorkspaceBranches,
  WorkspaceEntry,
  WorkspaceGitStatus,
} from '@pidesktop/shared';
import { PI_AGENT_ID } from '@pidesktop/shared';
import { httpToWsUrl } from '@pidesktop/shared/remoteAccess';
import {
  RemoteConnectionClient,
  RemoteRpcCallError,
  classifyEndpointKind,
  mergeRemotePendingDialog,
  pairWithDesktop,
  remoteWorkspaceKey,
  removeRemotePendingDialog,
  sortRemoteRoutes,
  type RemoteClientTransport,
  type RemoteFetchRequestInit,
  type RemoteConnectionState,
  type SavedRemoteEnvironment,
  type SavedRemoteRoute,
  type WebSocketLike,
} from '@pidesktop/shared/remoteClient';
import { loadSavedEnvironments, removeSavedEnvironment, saveEnvironment } from './storage';
import { createMobileWebRtcTransport, recoverMobileWebRtcConnections } from './webRtcTransport';
import { createMobileRelayTransport } from './relayTransport';
import { createMobileNetworkChangeDetector } from './remoteNetwork';
import { loadRemoteNavigationData, RemoteSessionListRequests } from './remoteNavigation';
import { loadRemoteMessageAttachment, RemoteAttachmentScopeError } from './remoteAttachments';
import { normalizeRemoteHistory, RemoteHistoryChangedError, RemoteHistoryPager } from './remoteHistory';
import { safeRemoteFetch } from './safeRemoteFetch';
import { t } from '../i18n';

export interface NewConversationSettings {
  readonly agentId?: string;
  readonly model?: { provider: string; id: string };
  readonly thinkingLevel?: UiThinkingLevel;
  readonly agentOptions?: Readonly<Record<string, string>>;
}

/** Lives with one composer revision. No prompt text or attachment data is retained here. */
export interface PromptAttempt {
  firstSettings?: string;
  pending?: {
    readonly inputId: string;
    readonly scope: UiInputQueueScope;
    readonly environmentId: string | null;
    readonly behavior?: 'steer' | 'followUp';
  };
}

function samePromptScope(scope: UiInputQueueScope, target: UiNewSessionReceipt): boolean {
  // Match the host's exact runtime identity. Display path aliases can refer to distinct ledgers.
  return scope.sessionId === target.sessionId && scope.cwd === target.cwd && scope.sessionPath === target.sessionPath;
}

function firstPromptSettingsKey({ agentId, model, thinkingLevel, agentOptions = {} }: NewConversationSettings): string {
  // Restoring the same choices in a different order must reuse the original input ID.
  return JSON.stringify([
    agentId, model?.provider, model?.id, thinkingLevel,
    Object.keys(agentOptions).sort().map(key => [key, agentOptions[key]]),
  ]);
}

interface FirstPrompt {
  readonly text: string;
  readonly attachments?: UiAttachment[];
  readonly attempt: PromptAttempt;
  readonly cwd?: string;
  readonly receipt?: UiNewSessionReceipt;
  readonly settings: NewConversationSettings;
}

interface RemoteContextValue {
  readonly hydrated: boolean;
  readonly environments: readonly SavedRemoteEnvironment[];
  readonly activeEnvironment: SavedRemoteEnvironment | null;
  readonly connection: RemoteConnectionState;
  readonly canOperate: boolean;
  readonly snapshot: AgentSnapshot | null;
  readonly pendingDialogs: readonly UiExtensionDialogRequest[];
  readonly workspaces: readonly string[];
  /** Folders of conversations started without a project (the desktop's "Unassigned sessions"). */
  readonly conversationWorkspaces: readonly string[];
  readonly sessionsByCwd: Readonly<Record<string, readonly UiSessionSummary[]>>;
  readonly models: readonly UiModelSummary[];
  readonly agents: readonly UiAgentStatus[];
  readonly busyAction: boolean;
  readonly loadingHistory: boolean;
  readonly historyRefreshFailed: boolean;
  readonly loadOlderHistory: () => Promise<boolean>;
  readonly pairHost: (input: { pairingUrlOrAddress: string; code?: string }) => Promise<SavedRemoteEnvironment>;
  readonly connectHost: (env: SavedRemoteEnvironment) => void;
  readonly disconnectHost: () => void;
  readonly forgetHost: (environmentId: string) => Promise<void>;
  readonly addRouteToHost: (environmentId: string, rawUrl: string) => Promise<void>;
  readonly refreshNavigationData: () => Promise<void>;
  /** Lists sessions of these folders in one batch; folders that fail to list remain unset for retry. */
  readonly refreshSessionsForCwds: (cwds: readonly string[], options?: { onlyMissing?: boolean }) => Promise<void>;
  readonly switchWorkspace: (cwd: string, fresh?: boolean) => Promise<void>;
  readonly switchSession: (path: string) => Promise<void>;
  readonly selectSession: (cwd: string, path: string) => Promise<void>;
  readonly sendFirstPrompt: (input: FirstPrompt, rememberSession: (receipt: UiNewSessionReceipt) => void) => Promise<void>;
  readonly sendPrompt: (text: string, scope: UiInputQueueScope, attempt: PromptAttempt, behavior?: 'steer' | 'followUp', attachments?: UiAttachment[]) => Promise<void>;
  readonly processPdfInput: (request: UiPdfInputRequest) => Promise<UiPdfInputResult>;
  readonly abortTurn: (scope: UiInputQueueScope) => Promise<void>;
  readonly interruptShellTools: (scope: UiInputQueueScope, toolCallId?: string) => Promise<void>;
  readonly stopBackgroundTask: (scope: UiInputQueueScope, taskId: string) => Promise<void>;
  readonly updateQueuedMessage: (scope: UiInputQueueScope, id: string, action: 'edit' | 'remove' | 'steer', text?: string) => Promise<void>;
  readonly respondDialog: (id: string, value: UiExtensionDialogResponse) => Promise<void>;
  readonly setModel: (scope: UiInputQueueScope, provider: string, id: string) => Promise<void>;
  readonly setThinkingLevel: (scope: UiInputQueueScope, level: UiThinkingLevel) => Promise<void>;
  readonly setSessionAgent: (scope: UiInputQueueScope, agentId: string) => Promise<void>;
  readonly setAgentOption: (scope: UiInputQueueScope, optionId: string, value: string) => Promise<void>;
  readonly listFiles: (cwd: string, relativePath?: string) => Promise<WorkspaceEntry[]>;
  readonly readFile: (cwd: string, relativePath: string) => Promise<string>;
  readonly getGitStatus: (cwd: string) => Promise<WorkspaceGitStatus>;
  readonly getGitDiff: (cwd: string, relativePath: string, source?: 'staged' | 'unstaged' | 'all') => Promise<string>;
  readonly getBranches: () => Promise<WorkspaceBranches>;
  readonly getFileChangeDiffs: (target: UiInputQueueScope, scope: UiFileDiffScope) => Promise<UiFileDiff[]>;
  readonly getMessageAttachment: (sessionPath: string, messageId: string, index: number, signal?: AbortSignal) => Promise<UiAttachment>;
}

const RemoteContext = createContext<RemoteContextValue | null>(null);

const MAX_CONCURRENT_SESSION_LOADS = 6;
const SESSION_FLUSH_DELAY_MS = 50;

function upsertSessionsByCwd(
  prev: Record<string, UiSessionSummary[]>,
  updates: ReadonlyArray<readonly [string, UiSessionSummary[]]>,
): Record<string, UiSessionSummary[]> {
  if (updates.length === 0) return prev;
  const keyToExisting = new Map<string, string>();
  for (const existingKey of Object.keys(prev)) {
    keyToExisting.set(remoteWorkspaceKey(existingKey), existingKey);
  }
  const next = { ...prev };
  for (const [cwd, list] of updates) {
    const normalized = remoteWorkspaceKey(cwd);
    const targetKey = keyToExisting.get(normalized) ?? cwd;
    keyToExisting.set(normalized, targetKey);
    next[targetKey] = list;
  }
  return next;
}

function clearSessionUnreadInCache(
  prev: Record<string, UiSessionSummary[]>,
  cwd: string,
  path: string,
): Record<string, UiSessionSummary[]> {
  const targetCwdKey = remoteWorkspaceKey(cwd);
  const targetPath = remoteWorkspaceKey(path);
  const isUnreadTarget = (session: UiSessionSummary) => session.unread && remoteWorkspaceKey(session.path) === targetPath;
  let changed = false;
  const next: Record<string, UiSessionSummary[]> = {};
  for (const [key, list] of Object.entries(prev)) {
    if (remoteWorkspaceKey(key) === targetCwdKey && list.some(isUnreadTarget)) {
      next[key] = list.map((s) => (isUnreadTarget(s) ? { ...s, unread: false, unreadAt: undefined } : s));
      changed = true;
    } else {
      next[key] = list;
    }
  }
  return changed ? next : prev;
}

const nativeTransport: RemoteClientTransport = {
  randomBytes: getRandomBytes,
  fetch: (input: string, init?: RemoteFetchRequestInit) => init?.redirect === 'error'
    ? safeRemoteFetch(input, init) : globalThis.fetch(input, init),
  createWebSocket: (url: string) => new globalThis.WebSocket(url) as unknown as WebSocketLike,
  forRoute: (route: SavedRemoteRoute) => route.kind === 'relay' ? createMobileRelayTransport(route.relay)
    : route.kind === 'webrtc' ? createMobileWebRtcTransport(route.webRtc) : nativeTransport,
};

function currentMobileOs(): 'ios' | 'android' | 'unknown' {
  if (Platform.OS === 'ios') return 'ios';
  if (Platform.OS === 'android') return 'android';
  return 'unknown';
}

/** Name the desktop shows for this phone when its user left the device note empty, e.g. "Xiaomi MI 6". */
function currentDeviceLabel(): string {
  if (Platform.OS === 'ios') return Platform.isPad ? 'iPad' : 'iPhone';
  if (Platform.OS === 'android') {
    const maker = (Platform.constants.Manufacturer || Platform.constants.Brand || '').trim();
    const model = (Platform.constants.Model || '').trim();
    if (!model) return maker || 'Android device';
    if (!maker || model.toLowerCase().startsWith(maker.toLowerCase())) return model;
    return `${maker.charAt(0).toUpperCase()}${maker.slice(1)} ${model}`;
  }
  return 'Mobile device';
}

export function RemoteProvider({ children }: { children: React.ReactNode }) {
  const [hydrated, setHydrated] = useState(false);
  const [environments, setEnvironments] = useState<SavedRemoteEnvironment[]>([]);
  const [activeEnvId, setActiveEnvId] = useState<string | null>(null);
  const [connection, setConnection] = useState<RemoteConnectionState>({
    phase: 'disconnected',
    environmentId: null,
    activeRoute: null,
    descriptor: null,
    role: null,
    scopes: [],
    error: null,
    attempt: 0,
  });
  const [snapshot, setSnapshot] = useState<AgentSnapshot | null>(null);
  const [pendingDialogs, setPendingDialogs] = useState<UiExtensionDialogRequest[]>([]);
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  const [conversationWorkspaces, setConversationWorkspaces] = useState<string[]>([]);
  const [sessionsByCwd, setSessionsByCwd] = useState<Record<string, UiSessionSummary[]>>({});
  const [models, setModels] = useState<UiModelSummary[]>([]);
  const [agents, setAgents] = useState<UiAgentStatus[]>([]);
  const [busyAction, setBusyAction] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyRefreshFailed, setHistoryRefreshFailed] = useState(false);

  const clientRef = useRef<RemoteConnectionClient | null>(null);
  const workspaceKeysRef = useRef(new Set<string>());
  const sessionLoadsRef = useRef(new Set<string>());
  const sessionRequestsRef = useRef(new RemoteSessionListRequests<UiSessionSummary[]>(remoteWorkspaceKey, (update) => {
    setSessionsByCwd((prev) => upsertSessionsByCwd(prev, [[update.cwd, update.list]]));
  }));
  const connectionGenRef = useRef(0);
  const navRefreshGenRef = useRef(0);
  const busyCountRef = useRef(0);
  const snapshotRef = useRef<AgentSnapshot | null>(null);
  const historyPagerRef = useRef(new RemoteHistoryPager(setLoadingHistory, setHistoryRefreshFailed));
  const attachmentSessionGenRef = useRef(0);
  const environmentsRef = useRef<SavedRemoteEnvironment[]>([]);
  const activeEnvIdRef = useRef<string | null>(null);
  const removingHosts = useRef(new Map<string, symbol>());
  const pendingPairings = useRef(new Set<Map<string, string>>());
  const hostSelection = useRef(0);
  const environmentQueue = useRef(Promise.resolve());
  const queuedHostUpdate = useRef<{ selection: number; value: SavedRemoteEnvironment } | null>(null);

  // Storage orders its own I/O. Also order the provider's read-modify-write
  // and publication so concurrent edits never start from the same old list.
  const changeEnvironments = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const result = environmentQueue.current.then(work);
    environmentQueue.current = result.then(() => {}, () => {});
    return result;
  }, []);
  const publishEnvironments = useCallback((list: SavedRemoteEnvironment[]) => {
    environmentsRef.current = list;
    setEnvironments(list);
  }, []);
  // Native buttons and connection callbacks may outlive the saved pairing.
  const currentPairing = useCallback((candidate: SavedRemoteEnvironment) => {
    if (removingHosts.current.has(candidate.environmentId)) return undefined;
    return environmentsRef.current.find(item => item.environmentId === candidate.environmentId
      && item.sessionId === candidate.sessionId && item.accessToken === candidate.accessToken);
  }, []);

  const fetchWorkspaceSessions = useCallback((client: RemoteConnectionClient, cwd: string, changed = false) => {
    return sessionRequestsRef.current.load(cwd, () => client.call('agent.listSessions', { cwd }), changed);
  }, []);

  const refreshWorkspaceSessions = useCallback(async (cwd: string, changed = true) => {
    const client = clientRef.current;
    if (!client || !cwd) return;
    const gen = connectionGenRef.current;
    try {
      const update = await fetchWorkspaceSessions(client, cwd, changed);
      if (gen !== connectionGenRef.current || !sessionRequestsRef.current.isCurrent(update)) return;
      setSessionsByCwd((prev) => upsertSessionsByCwd(prev, [[cwd, update.list]]));
    } catch { /* Keep the previous list; reconnect or manual refresh retries it. */ }
  }, [fetchWorkspaceSessions]);

  const setSnapshotSynced = useCallback(
    (updater: AgentSnapshot | null | ((prev: AgentSnapshot | null) => AgentSnapshot | null)) => {
      // Advance request scope synchronously, including when React batches two
      // session changes before rendering the timeline.
      const prev = snapshotRef.current;
      const next = typeof updater === 'function' ? updater(prev) : updater;
      if (next?.sessionPath !== prev?.sessionPath || next?.sessionId !== prev?.sessionId) attachmentSessionGenRef.current += 1;
      snapshotRef.current = next;
      setSnapshot(next);
    },
    [],
  );

  // The Sessions screen progressively loads the other workspaces after navigation data arrives.
  const refreshNavigationData = useCallback(async () => {
    const client = clientRef.current;
    if (!client || client.getState().phase !== 'connected') return;
    const connGen = connectionGenRef.current;
    const navGen = ++navRefreshGenRef.current;
    await loadRemoteNavigationData(client, {
      workspaces: (wsList) => {
        workspaceKeysRef.current = new Set(wsList.map(remoteWorkspaceKey));
        setWorkspaces(wsList);
      },
      conversationWorkspaces: setConversationWorkspaces,
      models: setModels,
      agents: setAgents,
    }, () => connGen === connectionGenRef.current && navGen === navRefreshGenRef.current);
  }, []);

  if (!clientRef.current) {
    clientRef.current = new RemoteConnectionClient(nativeTransport, {
      onStateChange: (next) => {
        if (next.phase === 'reconnecting') historyPagerRef.current.interrupt();
        else if (next.phase !== 'connected') historyPagerRef.current.invalidate();
        setConnection(next);
      },
      onHello: (hello) => {
        // A reconnect can miss change events. Keep visible lists, but mark all
        // folders for revalidation and reject results from the old connection.
        connectionGenRef.current += 1;
        sessionRequestsRef.current.clear();
        sessionLoadsRef.current.clear();
        historyPagerRef.current.invalidate();
        setSnapshotSynced(normalizeRemoteHistory(hello.snapshot));
        setPendingDialogs([...hello.pendingDialogs]);
        void refreshNavigationData();
        void refreshWorkspaceSessions(hello.snapshot.cwd, false);
      },
      onHandoff: (hello) => {
        // The conversation sequence is unchanged; retain loaded pages and scroll position.
        // Dialogs are not sequenced agent events, so reconcile them from the new route.
        setPendingDialogs([...hello.pendingDialogs]);
        void historyPagerRef.current.resumeRefresh(() => snapshotRef.current,
          (params, signal, scope) => clientRef.current!.callWithOptions('agent.getHistoryPage', { ...params, sessionId: scope.sessionId, scope }, { timeoutMs: 120_000, signal }),
          setSnapshotSynced).catch(() => { /* Keep visible history; the history footer offers a retry. */ });
      },
      onEvent: (event) => {
        if (event.channel === 'agent-event') {
          void historyPagerRef.current.applyEvent(() => snapshotRef.current, event.payload,
            (params, signal, scope) => clientRef.current!.callWithOptions('agent.getHistoryPage', { ...params, sessionId: scope.sessionId, scope }, { timeoutMs: 120_000, signal }),
            setSnapshotSynced).catch(() => { /* Keep visible history; the history footer offers a retry. */ });
          const agentEvent = event.payload.event;
          if (agentEvent.type === 'sessions-changed') {
            // The host queues unread metadata before this event. No timing guess is needed.
            if (!workspaceKeysRef.current.has(remoteWorkspaceKey(agentEvent.cwd))) void refreshNavigationData();
            void refreshWorkspaceSessions(agentEvent.cwd);
          }
          return;
        }
        if (event.channel === 'extension-dialog') {
          setPendingDialogs((prev) => mergeRemotePendingDialog(prev, event.payload));
          return;
        }
        if (event.channel === 'extension-dialog-closed') {
          setPendingDialogs((prev) => removeRemotePendingDialog(prev, event.payload.id));
        }
      },
      onEnvironmentUpdated: (updated) => {
        const selection = hostSelection.current;
        const id = updated.environmentId;
        if (!currentPairing(updated)) return;
        // Connection callbacks contain complete snapshots. While storage is
        // busy keep only the newest snapshot for this connection.
        const pending = queuedHostUpdate.current;
        if (pending?.selection === selection && pending.value.environmentId === id) {
          pending.value = updated;
          return;
        }
        const change = { selection, value: updated };
        queuedHostUpdate.current = change;
        void changeEnvironments(async () => {
          if (queuedHostUpdate.current === change) queuedHostUpdate.current = null;
          if (selection !== hostSelection.current || !currentPairing(change.value)) return;
          const list = await saveEnvironment(change.value);
          if (!removingHosts.current.has(id)) publishEnvironments(list);
        }).catch(() => {});
      },
    }, { onDemandAttachments: true, recentHistory: true });
  }

  const connectHost = useCallback(
    (selection: SavedRemoteEnvironment) => {
      const env = currentPairing(selection);
      if (!env) return;
      hostSelection.current++;
      connectionGenRef.current += 1;
      navRefreshGenRef.current += 1;
      sessionRequestsRef.current.clear();
      activeEnvIdRef.current = env.environmentId;
      setActiveEnvId(env.environmentId);
      setSnapshotSynced(null);
      setPendingDialogs([]);
      setWorkspaces([]);
      setConversationWorkspaces([]);
      workspaceKeysRef.current = new Set();
      sessionLoadsRef.current.clear();
      setSessionsByCwd({});
      setModels([]);
      setAgents([]);
      clientRef.current?.connect(env);
    },
    [currentPairing, setSnapshotSynced],
  );

  const disconnectHost = useCallback(() => {
    hostSelection.current++;
    connectionGenRef.current += 1;
    navRefreshGenRef.current += 1;
    sessionRequestsRef.current.clear();
    clientRef.current?.disconnect();
    setSnapshotSynced(null);
    setPendingDialogs([]);
    setWorkspaces([]);
    setConversationWorkspaces([]);
    workspaceKeysRef.current = new Set();
    sessionLoadsRef.current.clear();
    setSessionsByCwd({});
    setModels([]);
    setAgents([]);
  }, [setSnapshotSynced]);

  useEffect(() => {
    let active = true;
    void loadSavedEnvironments()
      .then((saved) => {
        if (!active) return;
        publishEnvironments(saved);
        setHydrated(true);
        if (saved[0]) {
          connectHost(saved[0]);
        }
      })
      .catch(() => {
        if (!active) return;
        setHydrated(true);
      });
    return () => {
      active = false;
      hostSelection.current++;
      connectionGenRef.current += 1;
      navRefreshGenRef.current += 1;
      sessionRequestsRef.current.clear();
      clientRef.current?.disconnect();
    };
  }, [connectHost, publishEnvironments]);

  // Re-probe routes when returning to foreground or switching Wi-Fi / Cellular (LAN promotion)
  useEffect(() => {
    const networkChanged = createMobileNetworkChangeDetector();
    const appSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        void clientRef.current?.probeOrReconnect();
      }
    });
    const netUnsub = NetInfo.addEventListener((state) => {
      if (networkChanged(state)) {
        // Keep the same data channel while native ICE moves to the new route.
        // A bounded failure closes the transport and its existing supervisor
        // performs a fresh connection, including with legacy peers.
        const recovery = recoverMobileWebRtcConnections();
        // The supervisor can activate warm WSS immediately. Legacy WebRTC-only
        // sessions retain their bounded native ICE recovery before the second probe.
        void clientRef.current?.probeOrReconnect();
        void recovery.then(() => clientRef.current?.probeOrReconnect());
      } else if (state.isConnected !== false) {
        void clientRef.current?.probeOrReconnect();
      }
    });
    return () => {
      appSub.remove();
      netUnsub();
    };
  }, []);

  // The desktop (or this phone) switched to a folder created after the last listing, e.g. a new conversation.
  // An empty key set means the first listing (started by onHello) has not landed yet.
  const snapshotCwd = snapshot?.cwd ?? '';
  useEffect(() => {
    const known = workspaceKeysRef.current;
    if (snapshotCwd && connection.phase === 'connected' && known.size > 0 && !known.has(remoteWorkspaceKey(snapshotCwd))) {
      void refreshNavigationData();
    }
  }, [snapshotCwd, connection.phase, refreshNavigationData]);

  const pairHost = useCallback(
    async (input: { pairingUrlOrAddress: string; code?: string }): Promise<SavedRemoteEnvironment> => {
      // The identity is known only after pairing. Keep cancellation reasons
      // just for the lifetime of this attempt, including its storage write.
      const cancelled = new Map<string, string>();
      const selection = hostSelection.current;
      pendingPairings.current.add(cancelled);
      try {
        const env = await pairWithDesktop({
          transport: nativeTransport,
          pairingUrlOrAddress: input.pairingUrlOrAddress,
          code: input.code,
          clientLabel: currentDeviceLabel(),
          deviceType: 'mobile',
          os: currentMobileOs(),
        });
        return await changeEnvironments(async () => {
          if (cancelled.has(env.environmentId)) throw new Error(cancelled.get(env.environmentId));
          const list = await saveEnvironment(env);
          if (cancelled.has(env.environmentId)) throw new Error(cancelled.get(env.environmentId));
          // The set is in start order. Supersede older attempts for this host
          // only once the replacement has actually been saved.
          for (const earlier of pendingPairings.current) {
            if (earlier === cancelled) break;
            earlier.set(env.environmentId, 'A newer pairing for this environment was saved');
          }
          publishEnvironments(list);
          // Connect may have selected the old session of this same host while
          // saving. Replace it without overriding a disconnect or a host switch.
          const phase = clientRef.current?.getState().phase;
          if (selection === hostSelection.current ||
            (activeEnvIdRef.current === env.environmentId && phase && phase !== 'disconnected')) {
            connectHost(env);
          }
          return env;
        });
      } finally {
        pendingPairings.current.delete(cancelled);
      }
    },
    [changeEnvironments, connectHost, publishEnvironments],
  );

  const forgetHost = useCallback(
    async (environmentId: string) => {
      for (const cancelled of pendingPairings.current) cancelled.set(environmentId, 'Environment removed during pairing');
      // The queue executes removals in order. Only the last one may lift
      // the guard, even if an earlier storage operation fails.
      const removal = Symbol();
      removingHosts.current.set(environmentId, removal);
      if (activeEnvIdRef.current === environmentId) {
        disconnectHost();
        activeEnvIdRef.current = null;
        setActiveEnvId(null);
      }
      return changeEnvironments(async () => {
        try { publishEnvironments(await removeSavedEnvironment(environmentId)); }
        finally {
          if (removingHosts.current.get(environmentId) === removal) removingHosts.current.delete(environmentId);
        }
      });
    },
    [changeEnvironments, disconnectHost, publishEnvironments],
  );

  const addRouteToHost = useCallback(
    (environmentId: string, rawUrl: string) => changeEnvironments(async () => {
      const target = environmentsRef.current.find((e) => e.environmentId === environmentId);
      if (!target || removingHosts.current.has(environmentId)) throw new Error('Environment not found');
      const trimmed = rawUrl.trim();
      if (!trimmed) throw new Error('Route URL is required');
      const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
      const origin = new URL(normalized).origin;
      if (target.pairedOverHttps && !origin.startsWith('https://')) {
        throw new Error(
          'This host was paired over HTTPS and requires an https:// route. Plain HTTP routes are blocked to protect your session token.',
        );
      }
      const kind = classifyEndpointKind(origin);
      if (target.directory && kind !== 'lan' && kind !== 'tailscale') {
        throw new Error(
          'This host uses signed directory routing. Public HTTPS routes update automatically; only LAN or Tailscale HTTPS routes can be added manually.',
        );
      }
      const route: SavedRemoteRoute = {
        id: `manual:${kind}:${origin}`,
        kind,
        label:
          kind === 'lan'
            ? 'LAN'
            : kind === 'tailscale'
              ? 'Tailscale'
              : kind === 'cloudflare'
                ? 'Cloudflare'
                : new URL(origin).host,
        httpBaseUrl: origin,
        wsBaseUrl: httpToWsUrl(origin),
        learned: false,
      };
      const updated: SavedRemoteEnvironment = {
        ...target,
        routes: sortRemoteRoutes([...target.routes.filter((r) => r.httpBaseUrl !== origin), route]),
      };
      const list = await saveEnvironment(updated);
      if (removingHosts.current.has(environmentId)) throw new Error('Environment not found');
      publishEnvironments(list);
      const phase = clientRef.current?.getState().phase;
      if (
        activeEnvIdRef.current === environmentId &&
        (phase === 'connected' || phase === 'connecting' || phase === 'reconnecting')
      ) {
        connectHost(updated);
      }
    }),
    [changeEnvironments, connectHost, publishEnvironments],
  );

  // Pull-to-refresh awaits navigation and the active folders before listing
  // other directories. Bind every continuation to the render that supplied them.
  const listGeneration = connectionGenRef.current;
  const refreshSessionsForCwds = useCallback(async (cwds: readonly string[], options?: { onlyMissing?: boolean }) => {
    if (listGeneration !== connectionGenRef.current) return;
    const client = clientRef.current;
    if (!client || client.getState().phase !== 'connected') return;
    const connGen = connectionGenRef.current;
    // Skip folders already loading, so re-renders during a batch never repeat its requests.
    const targets: Array<{ readonly cwd: string; readonly key: string }> = [];
    const seen = new Set<string>();
    for (const cwd of cwds) {
      if (!cwd) continue;
      const key = remoteWorkspaceKey(cwd);
      if (!key || seen.has(key) || (options?.onlyMissing && sessionLoadsRef.current.has(key))) continue;
      if (options?.onlyMissing && sessionRequestsRef.current.hasLoaded(cwd)) continue;
      seen.add(key);
      targets.push({ cwd, key });
    }
    if (targets.length === 0) return;
    for (const target of targets) sessionLoadsRef.current.add(target.key);

    const pendingUpdates: Array<Awaited<ReturnType<typeof fetchWorkspaceSessions>>> = [];
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flushUpdates = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (pendingUpdates.length === 0 || connGen !== connectionGenRef.current) {
        pendingUpdates.length = 0;
        return;
      }
      const batch = pendingUpdates.splice(0).filter((update) => sessionRequestsRef.current.isCurrent(update));
      setSessionsByCwd((prev) => upsertSessionsByCwd(prev, batch.map(({ cwd, list }) => [cwd, list])));
    };
    const scheduleFlush = () => {
      if (flushTimer) return;
      flushTimer = setTimeout(flushUpdates, SESSION_FLUSH_DELAY_MS);
    };

    try {
      let cursor = 0;
      const workerCount = Math.min(MAX_CONCURRENT_SESSION_LOADS, targets.length);
      const runWorker = async () => {
        while (connGen === connectionGenRef.current) {
          const item = targets[cursor++];
          if (!item) break;
          if (options?.onlyMissing && sessionRequestsRef.current.hasLoaded(item.cwd)) continue;
          try {
            const update = await fetchWorkspaceSessions(client, item.cwd, !options?.onlyMissing);
            if (connGen !== connectionGenRef.current) return;
            pendingUpdates.push(update);
            scheduleFlush();
          } catch {
            // Keep folder unset or stale until the next manual refresh retries it.
          }
        }
      };
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      flushUpdates();
    } finally {
      if (flushTimer) clearTimeout(flushTimer);
      if (connGen === connectionGenRef.current) {
        for (const target of targets) sessionLoadsRef.current.delete(target.key);
      }
    }
  }, [fetchWorkspaceSessions, listGeneration]);

  const requireClient = useCallback((): RemoteConnectionClient => {
    // The client instance survives host changes. A delayed picker or control
    // callback must not send its old computer's data to the new connection.
    if (activeEnvId !== activeEnvIdRef.current) throw new Error(t('chat.sessionChanged'));
    const client = clientRef.current;
    if (!client) throw new Error('Not connected');
    return client;
  }, [activeEnvId]);

  const runAction = useCallback(async <T,>(work: (client: RemoteConnectionClient) => Promise<T>): Promise<T> => {
    const client = requireClient();
    busyCountRef.current += 1;
    if (busyCountRef.current === 1) setBusyAction(true);
    try {
      return await work(client);
    } finally {
      busyCountRef.current = Math.max(0, busyCountRef.current - 1);
      if (busyCountRef.current === 0) setBusyAction(false);
    }
  }, [requireClient]);

  // A failed jump leaves the current timeline mounted. Cancel its pending
  // page but retain a retryable resync until ready/reset confirms the switch.
  const switchWorkspace = useCallback(
    (cwd: string, fresh?: boolean) =>
      runAction((c) => {
        historyPagerRef.current.interrupt();
        return c.call('agent.switchWorkspace', { cwd, fresh }).then(() => undefined);
      }),
    [runAction],
  );

  const switchSession = useCallback(
    (path: string) => runAction((c) => {
      historyPagerRef.current.interrupt();
      return c.call('agent.switchSession', { path }).then(() => undefined);
    }),
    [runAction],
  );

  const selectSession = useCallback(
    async (cwd: string, path: string): Promise<void> => {
      if (!cwd || !path) throw new Error(t('chat.sessionChanged'));
      const gen = connectionGenRef.current;
      await runAction(async (client) => {
        // A read-only connection can list every chat but can only display the
        // current snapshot. Never present that snapshot as a different chat.
        const state = client.getState();
        if (state.phase !== 'connected') throw new Error(t('chat.notConnected'));
        const showingTarget = () => {
          const current = snapshotRef.current;
          return current?.sessionPath && remoteWorkspaceKey(current.cwd) === remoteWorkspaceKey(cwd)
            && remoteWorkspaceKey(current.sessionPath) === remoteWorkspaceKey(path);
        };
        if (!state.scopes.includes('chat:operate')) {
          if (!showingTarget()) throw new Error(t('home.readOnlySwitch'));
          return;
        }
        historyPagerRef.current.interrupt();
        try {
          // Single-RPC cross-project jump into the desktop's dedicated remote slot (avoids loading an unwanted session in `cwd`).
          await client.call('agent.switchSession', { path, cwd });
        } catch (error) {
          if (gen !== connectionGenRef.current) throw new Error(t('chat.sessionChanged'));
          const message = error instanceof Error ? error.message : String(error);
          const currentCwd = snapshotRef.current?.cwd ?? '';
          if (remoteWorkspaceKey(currentCwd) === remoteWorkspaceKey(cwd) || !message.includes('不属于当前工作区')) {
            throw error;
          }
          // Backwards compatibility with older desktop builds that require switchWorkspace before switchSession.
          await client.call('agent.switchWorkspace', { cwd });
          if (gen !== connectionGenRef.current) throw new Error(t('chat.sessionChanged'));
          await client.call('agent.switchSession', { path });
        }
        // Another selection can replace the active transcript before the
        // original switch replies, even on the same connection and session ID.
        if (gen !== connectionGenRef.current || !showingTarget()) throw new Error(t('chat.sessionChanged'));
        sessionRequestsRef.current.invalidate(cwd);
        setSessionsByCwd((prev) => clearSessionUnreadInCache(prev, cwd, path));
        void refreshWorkspaceSessions(cwd);
      });
    },
    [refreshWorkspaceSessions, runAction],
  );

  // A reconnect can change the busy state. Resubmit only on a user action,
  // with the original queue choice and exact target until the desktop confirms it.
  const dispatchPrompt = useCallback(async (
    client: RemoteConnectionClient, attempt: PromptAttempt, scope: UiInputQueueScope,
    text: string, attachments?: UiAttachment[], behavior?: 'steer' | 'followUp',
  ) => {
    if (activeEnvId !== activeEnvIdRef.current) throw new Error(t('chat.sessionChanged'));
    const pending = attempt.pending ??= { inputId: `mobile-${randomUUID()}`, scope, environmentId: activeEnvId, behavior };
    if (pending.environmentId !== activeEnvId || !samePromptScope(pending.scope, scope)) {
      throw new Error(t('chat.sessionChanged'));
    }
    const result = await client.call('agent.prompt', {
      inputId: pending.inputId, text, behavior: pending.behavior, attachments,
      sessionId: pending.scope.sessionId, scope: pending.scope,
    });
    // Older hosts return only { ok: true }. An explicit receipt must match and confirm delivery.
    if (result?.ok !== true || (result.receipt !== undefined && (result.receipt?.id !== pending.inputId
      || (result.receipt.state !== 'accepted' && result.receipt.state !== 'consumed')))) {
      throw new Error(t('chat.deliveryUnconfirmed'));
    }
  }, [activeEnvId]);

  const sendFirstPrompt = useCallback(
    (input: FirstPrompt, rememberSession: (receipt: UiNewSessionReceipt) => void) => runAction(async (client) => {
      const gen = connectionGenRef.current;
      const { cwd, text, attachments, settings, attempt } = input;
      const checkHost = () => {
        if (gen !== connectionGenRef.current || activeEnvId !== activeEnvIdRef.current) throw new Error(t('chat.sessionChanged'));
      };
      checkHost();
      if (attempt.pending && (attempt.pending.environmentId !== activeEnvId
        || (input.receipt && !samePromptScope(attempt.pending.scope, input.receipt)))) throw new Error(t('chat.sessionChanged'));
      const settingsKey = firstPromptSettingsKey(settings);
      if (attempt.pending && attempt.firstSettings !== undefined && attempt.firstSettings !== settingsKey) {
        throw new Error(t('chat.pendingSettingsChanged'));
      }
      const original = attempt.pending?.scope ?? input.receipt;
      const receipt = original ?? (await client.call('agent.newSession', cwd ? { cwd } : undefined));
      checkHost();
      const sessionId = receipt?.sessionId;
      if (!receipt || !sessionId) throw new Error(t('chat.newSessionUnavailable'));
      if (cwd && remoteWorkspaceKey(cwd) !== remoteWorkspaceKey(receipt.cwd)) throw new Error(t('chat.sessionChanged'));
      rememberSession(receipt);
      // Project moves retain the runtime id. Match the actual transcript before
      // applying any settings or text, including after reselecting a failed send.
      const matchesReceipt = (snapshot: AgentSnapshot) => snapshot.sessionId === sessionId
        && remoteWorkspaceKey(snapshot.cwd) === remoteWorkspaceKey(receipt.cwd)
        && (!receipt.sessionPath || remoteWorkspaceKey(snapshot.sessionPath ?? '') === remoteWorkspaceKey(receipt.sessionPath));
      let displayed = snapshotRef.current;
      let current = await client.call('agent.getSnapshot');
      checkHost();
      if (!matchesReceipt(current) && original && receipt.sessionPath) {
        // A failed first send may be retried after another client has changed focus.
        await client.call('agent.switchSession', { cwd: receipt.cwd, path: receipt.sessionPath });
        checkHost();
        displayed = snapshotRef.current;
        current = await client.call('agent.getSnapshot');
        checkHost();
      }
      if (!matchesReceipt(current)) throw new Error(t('chat.sessionChanged'));
      const checkFocus = () => {
        checkHost();
        const latest = snapshotRef.current;
        if (latest !== displayed && (!latest || !matchesReceipt(latest))) throw new Error(t('chat.sessionChanged'));
      };
      checkFocus();
      const scope = { cwd: current.cwd, sessionPath: current.sessionPath, sessionId };
      if (attempt.pending && !samePromptScope(attempt.pending.scope, scope)) throw new Error(t('chat.sessionChanged'));
      if (!samePromptScope(scope, receipt)) rememberSession(scope);
      // After dispatch the agent may already be running and reject configuration changes.
      // Until dispatch, a failed setting must still block the first prompt and be retried.
      if (!attempt.pending || attempt.firstSettings === undefined) {
        if (settings.agentId && (current.agent?.id ?? PI_AGENT_ID) !== settings.agentId) {
          await client.call('agent.setSessionAgent', { agentId: settings.agentId, sessionId, scope });
          checkFocus();
        }
        if (settings.model) {
          await client.call('agent.setModel', { ...settings.model, sessionId, scope });
          checkFocus();
        }
        if (settings.thinkingLevel) {
          await client.call('agent.setThinkingLevel', { level: settings.thinkingLevel, sessionId, scope });
          checkFocus();
        }
        for (const [optionId, value] of Object.entries(settings.agentOptions ?? {})) {
          await client.call('agent.setAgentOption', { optionId, value, sessionId, scope });
          checkFocus();
        }
      }
      attempt.firstSettings = settingsKey;
      try {
        await dispatchPrompt(client, attempt, scope, text, attachments);
      } catch (error) {
        // A desktop rejection permits correcting the model before retrying the same input.
        // A lost reply may already have started a run, so leave its configuration alone.
        if (error instanceof RemoteRpcCallError) attempt.firstSettings = undefined;
        throw error;
      }
      checkHost();
      attempt.pending = undefined;
      attempt.firstSettings = undefined;
    }),
    [activeEnvId, dispatchPrompt, runAction],
  );

  const sendPrompt = useCallback(
    (text: string, scope: UiInputQueueScope, attempt: PromptAttempt, behavior?: 'steer' | 'followUp', attachments?: UiAttachment[]) =>
      runAction(async (client) => {
        await dispatchPrompt(client, attempt, scope, text, attachments, behavior);
        attempt.pending = undefined;
      }),
    [dispatchPrompt, runAction],
  );

  const processPdfInput = useCallback(
    (request: UiPdfInputRequest) => runAction((c) => c.call('agent.processPdfInput', request)),
    [runAction],
  );

  const abortTurn = useCallback(
    (scope: UiInputQueueScope) => runAction((c) => c.call('agent.abort', { sessionId: scope.sessionId, scope }).then(() => undefined)),
    [runAction],
  );

  const interruptShellTools = useCallback(
    (scope: UiInputQueueScope, toolCallId?: string) =>
      runAction((c) =>
        c.call('agent.interruptShellTools', { sessionId: scope.sessionId, scope, toolCallId }).then(() => undefined),
      ),
    [runAction],
  );

  const stopBackgroundTask = useCallback(
    (scope: UiInputQueueScope, taskId: string) => runAction((c) => c.call('agent.stopBackgroundTask', { taskId, sessionId: scope.sessionId, scope }).then(() => undefined)),
    [runAction],
  );

  const updateQueuedMessage = useCallback(
    (scope: UiInputQueueScope, id: string, action: 'edit' | 'remove' | 'steer', text?: string) =>
      runAction((c) => c.call('agent.updateQueuedMessage', { id, action, text, sessionId: scope.sessionId, scope }).then(() => undefined)),
    [runAction],
  );

  const respondDialog = useCallback(
    (id: string, responseValue: UiExtensionDialogResponse) =>
      runAction((c) => c.call('agent.respondExtensionDialog', { id, value: responseValue }).then(() => undefined)),
    [runAction],
  );

  const setModel = useCallback(
    (scope: UiInputQueueScope, provider: string, id: string) => runAction((c) => c.call('agent.setModel', { provider, id, sessionId: scope.sessionId, scope }).then(() => undefined)),
    [runAction],
  );

  const setThinkingLevel = useCallback(
    (scope: UiInputQueueScope, level: UiThinkingLevel) => runAction((c) => c.call('agent.setThinkingLevel', { level, sessionId: scope.sessionId, scope }).then(() => undefined)),
    [runAction],
  );

  const setSessionAgent = useCallback(
    (scope: UiInputQueueScope, agentId: string) => runAction((c) => c.call('agent.setSessionAgent', { agentId, sessionId: scope.sessionId, scope }).then(() => undefined)),
    [runAction],
  );

  const setAgentOption = useCallback(
    (scope: UiInputQueueScope, optionId: string, value: string) =>
      runAction((c) => c.call('agent.setAgentOption', { optionId, value, sessionId: scope.sessionId, scope }).then(() => undefined)),
    [runAction],
  );

  const listFiles = useCallback(
    (cwd: string, relativePath?: string) => requireClient().call('workspace.listEntries', { cwd, relativePath }),
    [requireClient],
  );

  const readFile = useCallback(
    (cwd: string, relativePath: string) => requireClient().call('workspace.readFile', { cwd, relativePath }).then((r) => r.content),
    [requireClient],
  );

  const getGitStatus = useCallback((cwd: string) => requireClient().call('workspace.gitStatus', { cwd }), [requireClient]);

  const getGitDiff = useCallback(
    (cwd: string, relativePath: string, source?: 'staged' | 'unstaged' | 'all') =>
      requireClient().call('workspace.gitDiff', { cwd, relativePath, source }).then((r) => r.diff),
    [requireClient],
  );

  const getBranches = useCallback(() => requireClient().call('workspace.branches'), [requireClient]);

  const getFileChangeDiffs = useCallback(
    (target: UiInputQueueScope, scope: UiFileDiffScope) => requireClient().call('agent.getFileChangeDiffs', { scope, sessionId: target.sessionId, target }),
    [requireClient],
  );

  const getMessageAttachment = useCallback(async (sessionPath: string, messageId: string, index: number, signal?: AbortSignal) => {
    try {
      return await loadRemoteMessageAttachment({ sessionPath, messageId, index }, () => ({
        connected: clientRef.current?.getState().phase === 'connected',
        connectionGeneration: connectionGenRef.current,
        sessionGeneration: attachmentSessionGenRef.current,
        environmentId: activeEnvIdRef.current,
        sessionPath: snapshotRef.current?.sessionPath ?? null,
      }), (request) => requireClient().callWithOptions('agent.getMessageAttachment', request, { timeoutMs: 120_000, signal }), signal);
    } catch (error) {
      if (error instanceof RemoteAttachmentScopeError) {
        throw new Error(t(error.reason === 'disconnected' ? 'chat.notConnected' : 'chat.sessionChanged'));
      }
      throw error;
    }
  }, [requireClient]);

  const loadOlderHistory = useCallback(async () => {
    if (clientRef.current?.getState().phase !== 'connected') throw new Error(t('chat.notConnected'));
    if (busyCountRef.current > 0) return false;
    try {
      return await historyPagerRef.current.load(() => snapshotRef.current,
        (params, signal, scope) => requireClient().callWithOptions('agent.getHistoryPage', { ...params, sessionId: scope.sessionId, scope }, { timeoutMs: 120_000, signal }),
        setSnapshotSynced);
    } catch (error) {
      if (error instanceof RemoteHistoryChangedError) throw new Error(t('chat.historyChanged'));
      throw error;
    }
  }, [requireClient, setSnapshotSynced]);

  const activeEnvironment = useMemo(
    () => environments.find((item) => item.environmentId === activeEnvId) ?? null,
    [environments, activeEnvId],
  );
  const canOperate = connection.scopes.includes('chat:operate');

  const value = useMemo<RemoteContextValue>(
    () => ({
      hydrated,
      environments,
      activeEnvironment,
      connection,
      canOperate,
      snapshot,
      pendingDialogs,
      workspaces,
      conversationWorkspaces,
      sessionsByCwd,
      models,
      agents,
      busyAction,
      loadingHistory,
      historyRefreshFailed,
      loadOlderHistory,
      pairHost,
      connectHost,
      disconnectHost,
      forgetHost,
      addRouteToHost,
      refreshNavigationData,
      refreshSessionsForCwds,
      switchWorkspace,
      switchSession,
      selectSession,
      sendFirstPrompt,
      sendPrompt,
      processPdfInput,
      abortTurn,
      interruptShellTools,
      stopBackgroundTask,
      updateQueuedMessage,
      respondDialog,
      setModel,
      setThinkingLevel,
      setSessionAgent,
      setAgentOption,
      listFiles,
      readFile,
      getGitStatus,
      getGitDiff,
      getBranches,
      getFileChangeDiffs,
      getMessageAttachment,
    }),
    [
      hydrated,
      environments,
      activeEnvironment,
      connection,
      canOperate,
      snapshot,
      pendingDialogs,
      workspaces,
      conversationWorkspaces,
      sessionsByCwd,
      models,
      agents,
      busyAction,
      loadingHistory,
      historyRefreshFailed,
      loadOlderHistory,
      pairHost,
      connectHost,
      disconnectHost,
      forgetHost,
      addRouteToHost,
      refreshNavigationData,
      refreshSessionsForCwds,
      switchWorkspace,
      switchSession,
      selectSession,
      sendFirstPrompt,
      sendPrompt,
      processPdfInput,
      abortTurn,
      interruptShellTools,
      stopBackgroundTask,
      updateQueuedMessage,
      respondDialog,
      setModel,
      setThinkingLevel,
      setSessionAgent,
      setAgentOption,
      listFiles,
      readFile,
      getGitStatus,
      getGitDiff,
      getBranches,
      getFileChangeDiffs,
      getMessageAttachment,
    ],
  );

  return <RemoteContext.Provider value={value}>{children}</RemoteContext.Provider>;
}

export function useRemote(): RemoteContextValue {
  const ctx = useContext(RemoteContext);
  if (!ctx) throw new Error('useRemote must be used inside RemoteProvider');
  return ctx;
}
