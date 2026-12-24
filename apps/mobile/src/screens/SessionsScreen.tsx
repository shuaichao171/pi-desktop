import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  BackHandler,
  Easing,
  FlatList,
  Keyboard,
  PanResponder,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import {
  buildPrioritizedRemoteWorkspaces,
  collectRemoteScopedSessions,
  groupRemoteWorkspaces,
  indexRemoteSessionsByWorkspaceKey,
  isRemoteConversationWorkspace,
  remoteDialogMatchesSnapshot,
  remoteWorkspaceKey,
  resolveRemoteSessionScope,
  summarizeRemoteWorkspaceStates,
  type RemoteScopedSessionEntry,
  type RemoteSessionScope,
} from '@pidesktop/shared/remoteClient';
import { useRemote } from '../runtime/remoteStore';
import { font, radius, space, useTheme, type MobileTheme } from '../theme';
import { relativeTime, t } from '../i18n';
import { Banner, Button, EmptyState, Header, Separator, StatusDot, TextField } from '../components/ui';
import { UpdatePill } from '../components/UpdatePill';
import { ProjectDrawer, type ProjectDrawerItem } from '../components/ProjectDrawer';
import {
  clampDrawerTranslateX,
  goldenDrawerWidth,
  shouldCaptureDrawerGesture,
  shouldSnapDrawerOpen,
} from '../components/projectDrawerModel';

interface SessionsScreenProps {
  readonly scope: RemoteSessionScope;
  readonly onSelectScope: (scope: RemoteSessionScope) => void;
  readonly onOpenChat: () => void;
  readonly onNewChat: (cwd?: string) => void;
  readonly onOpenHosts: () => void;
}

type SessionPhase = 'idle' | 'running' | 'waiting-input' | 'waiting-approval' | 'failed';

const ALL_SCOPE: RemoteSessionScope = { kind: 'all' };
const UNASSIGNED_SCOPE: RemoteSessionScope = { kind: 'unassigned' };

function folderBasename(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function scopeKey(scope: RemoteSessionScope): string {
  if (scope.kind === 'all') return 'all';
  if (scope.kind === 'unassigned') return 'unassigned';
  return `project:${remoteWorkspaceKey(scope.cwd)}`;
}

function phaseColor(theme: MobileTheme, phase: SessionPhase): string {
  if (phase === 'waiting-approval' || phase === 'waiting-input') return theme.brand;
  if (phase === 'running') return theme.warning;
  if (phase === 'failed') return theme.danger;
  return theme.textMuted;
}

const SubagentSpinner = memo(function SubagentSpinner({
  color,
  rotate,
}: {
  readonly color: string;
  readonly rotate: Animated.AnimatedInterpolation<string>;
}) {
  return (
    <Animated.View
      style={[
        styles.subagentRing,
        {
          borderColor: color,
          borderTopColor: 'transparent',
          borderBottomColor: 'transparent',
          transform: [{ rotate }],
        },
      ]}
    />
  );
});

const SessionRow = memo(function SessionRow({
  entry,
  projectLabel,
  active,
  disabled,
  spinRotate,
  onPress,
}: {
  readonly entry: RemoteScopedSessionEntry;
  readonly projectLabel: string | null;
  readonly active: boolean;
  readonly disabled: boolean;
  readonly spinRotate: Animated.AnimatedInterpolation<string>;
  readonly onPress: (entry: RemoteScopedSessionEntry) => void;
}) {
  const theme = useTheme();
  const item = entry.session;
  const phase: SessionPhase = entry.runtime?.phase ?? 'idle';
  const subagentRunning = Boolean(entry.runtime?.subagentRunning);

  return (
    <Pressable
      disabled={disabled}
      onPress={() => onPress(entry)}
      style={({ pressed }) => [styles.row, { backgroundColor: pressed ? theme.surfaceAlt : active ? theme.surface : theme.bg }]}
    >
      <View style={styles.rowCopy}>
        <Text
          style={[styles.rowTitle, { color: theme.text, fontWeight: item.unread || active ? '600' : '400' }]}
          numberOfLines={1}
        >
          {item.name || item.firstMessage || t('home.untitled')}
        </Text>
        {projectLabel ? (
          <Text style={[styles.rowProject, { color: theme.textMuted }]} numberOfLines={1}>
            {projectLabel}
          </Text>
        ) : null}
      </View>
      {phase === 'failed' || phase === 'waiting-approval' || phase === 'waiting-input' ? (
        <View style={styles.phase}>
          <StatusDot color={phaseColor(theme, phase)} size={6} />
          <Text style={[styles.rowMeta, { color: phaseColor(theme, phase) }]}>{t(`phase.${phase}`)}</Text>
        </View>
      ) : subagentRunning ? (
        <View style={styles.phase}>
          <SubagentSpinner color={theme.subagent} rotate={spinRotate} />
          <Text style={[styles.rowMeta, { color: theme.subagent }]}>{t('phase.subagents')}</Text>
        </View>
      ) : phase === 'running' ? (
        <View style={styles.phase}>
          <StatusDot color={phaseColor(theme, phase)} size={6} />
          <Text style={[styles.rowMeta, { color: phaseColor(theme, phase) }]}>{t(`phase.${phase}`)}</Text>
        </View>
      ) : (
        <Text style={[styles.rowMeta, { color: theme.textMuted }]}>{relativeTime(item.modified)}</Text>
      )}
      {item.unread && !subagentRunning ? <StatusDot color={theme.unread} size={7} /> : null}
    </Pressable>
  );
});

export function SessionsScreen({ scope, onSelectScope, onOpenChat, onNewChat, onOpenHosts }: SessionsScreenProps) {
  const theme = useTheme();
  const { width: windowWidth } = useWindowDimensions();
  const drawerWidth = useMemo(() => goldenDrawerWidth(windowWidth), [windowWidth]);

  const {
    environments,
    activeEnvironment,
    connection,
    canOperate,
    snapshot,
    pendingDialogs,
    workspaces,
    conversationWorkspaces,
    sessionsByCwd,
    connectHost,
    refreshNavigationData,
    refreshSessionsForCwds,
    selectSession,
  } = useRemote();

  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerRendered, setDrawerRendered] = useState(false);

  const openingRef = useRef(false);
  const requestedCwdsRef = useRef(new Set<string>());
  const drawerOpenRef = useRef(false);
  const drawerWidthRef = useRef(drawerWidth);
  const dragStartXRef = useRef(0);
  const drawerAnimGenRef = useRef(0);
  const translateX = useRef(new Animated.Value(-drawerWidth)).current;

  drawerWidthRef.current = drawerWidth;

  useEffect(() => {
    drawerAnimGenRef.current += 1;
    translateX.setValue(drawerOpenRef.current ? 0 : -drawerWidth);
  }, [drawerWidth, translateX]);

  const openDrawer = useCallback(() => {
    const width = drawerWidthRef.current;
    if (width <= 0) return;
    Keyboard.dismiss();
    drawerAnimGenRef.current += 1;
    drawerOpenRef.current = true;
    setDrawerRendered(true);
    setDrawerOpen(true);
    Animated.timing(translateX, {
      toValue: 0,
      duration: 240,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [translateX]);

  const closeDrawer = useCallback(() => {
    const width = drawerWidthRef.current;
    const animGen = ++drawerAnimGenRef.current;
    drawerOpenRef.current = false;
    setDrawerOpen(false);
    Animated.timing(translateX, {
      toValue: -width,
      duration: 200,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished && animGen === drawerAnimGenRef.current && !drawerOpenRef.current) {
        setDrawerRendered(false);
      }
    });
  }, [translateX]);

  const openDrawerRef = useRef(openDrawer);
  const closeDrawerRef = useRef(closeDrawer);
  openDrawerRef.current = openDrawer;
  closeDrawerRef.current = closeDrawer;

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponderCapture: (_event, gestureState) => {
        if (drawerWidthRef.current <= 0) return false;
        return shouldCaptureDrawerGesture({
          isOpen: drawerOpenRef.current,
          dx: gestureState.dx,
          dy: gestureState.dy,
        });
      },
      onPanResponderGrant: (_event, gestureState) => {
        Keyboard.dismiss();
        drawerAnimGenRef.current += 1;
        translateX.stopAnimation();
        dragStartXRef.current = drawerOpenRef.current ? 0 : -drawerWidthRef.current;
        translateX.setValue(clampDrawerTranslateX(dragStartXRef.current + gestureState.dx, drawerWidthRef.current));
        if (!drawerOpenRef.current) {
          setDrawerRendered(true);
        }
      },
      onPanResponderMove: (_event, gestureState) => {
        const nextX = clampDrawerTranslateX(dragStartXRef.current + gestureState.dx, drawerWidthRef.current);
        translateX.setValue(nextX);
      },
      onPanResponderRelease: (_event, gestureState) => {
        const settleOpen = shouldSnapDrawerOpen({
          isOpen: drawerOpenRef.current,
          dx: gestureState.dx,
          vx: gestureState.vx,
          drawerWidth: drawerWidthRef.current,
        });
        if (settleOpen) openDrawerRef.current();
        else closeDrawerRef.current();
      },
      onPanResponderTerminate: (_event, gestureState) => {
        const settleOpen = shouldSnapDrawerOpen({
          isOpen: drawerOpenRef.current,
          dx: gestureState.dx,
          vx: gestureState.vx,
          drawerWidth: drawerWidthRef.current,
        });
        if (settleOpen) openDrawerRef.current();
        else closeDrawerRef.current();
      },
      onPanResponderTerminationRequest: () => false,
    }),
  ).current;

  useEffect(() => {
    if (!drawerOpen) return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      closeDrawer();
      return true;
    });
    return () => sub.remove();
  }, [drawerOpen, closeDrawer]);

  const phase = connection.phase;
  const connected = phase === 'connected';
  const connecting = phase === 'connecting' || phase === 'reconnecting';
  const disconnectedFallback = !connected && (!connecting || (!snapshot && workspaces.length === 0));

  useEffect(() => {
    setActionError(null);
    requestedCwdsRef.current.clear();
  }, [connection.environmentId, refreshSessionsForCwds]);

  useEffect(() => {
    if (!disconnectedFallback) return;
    drawerAnimGenRef.current += 1;
    drawerOpenRef.current = false;
    setDrawerOpen(false);
    setDrawerRendered(false);
    translateX.setValue(-drawerWidthRef.current);
  }, [disconnectedFallback, connection.environmentId, translateX]);

  const groups = useMemo(
    () => groupRemoteWorkspaces(workspaces, conversationWorkspaces),
    [workspaces, conversationWorkspaces],
  );
  const hasLoadedWorkspaces = workspaces.length > 0 || conversationWorkspaces.length > 0;
  const activeScope = useMemo(
    () => resolveRemoteSessionScope(scope, groups, hasLoadedWorkspaces),
    [scope, groups, hasLoadedWorkspaces],
  );
  const allFolders = useMemo(
    () => buildPrioritizedRemoteWorkspaces(snapshot?.cwd, groups),
    [snapshot?.cwd, groups],
  );
  const activeFolders = useMemo(() => {
    if (activeScope.kind === 'all') return allFolders;
    if (activeScope.kind === 'unassigned') return groups.conversations;
    return [activeScope.cwd];
  }, [activeScope, allFolders, groups.conversations]);

  useEffect(() => {
    if (connection.phase !== 'connected') {
      requestedCwdsRef.current.clear();
      return;
    }
    const missing: string[] = [];
    for (const cwd of allFolders) {
      const key = remoteWorkspaceKey(cwd);
      if (!key || requestedCwdsRef.current.has(key)) continue;
      requestedCwdsRef.current.add(key);
      missing.push(cwd);
    }
    if (missing.length > 0) {
      void refreshSessionsForCwds(missing, { onlyMissing: true });
    }
  }, [allFolders, connection.phase, refreshSessionsForCwds]);

  const sessionsByKey = useMemo(() => indexRemoteSessionsByWorkspaceKey(sessionsByCwd), [sessionsByCwd]);
  const sessionRuntimes = snapshot?.sessionRuntimes;

  const sessions = useMemo(
    () =>
      collectRemoteScopedSessions({
        cwds: activeFolders,
        sessionsByKey,
        sessionRuntimes,
        query,
      }),
    [activeFolders, sessionsByKey, sessionRuntimes, query],
  );

  const spinProgress = useRef(new Animated.Value(0)).current;
  const spinRotate = useMemo(
    () => spinProgress.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }),
    [spinProgress],
  );
  const hasSubagentRow = useMemo(
    () =>
      !disconnectedFallback &&
      sessions.some((entry) => {
        const rowPhase = entry.runtime?.phase ?? 'idle';
        return (
          Boolean(entry.runtime?.subagentRunning) &&
          rowPhase !== 'failed' &&
          rowPhase !== 'waiting-approval' &&
          rowPhase !== 'waiting-input'
        );
      }),
    [disconnectedFallback, sessions],
  );

  useEffect(() => {
    if (!hasSubagentRow) {
      spinProgress.setValue(0);
      return;
    }
    spinProgress.setValue(0);
    const loop = Animated.loop(
      Animated.timing(spinProgress, {
        toValue: 1,
        duration: 1600,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [hasSubagentRow, spinProgress]);

  const unassignedSessionsCount = useMemo(() => {
    if (groups.conversations.length === 0) return 0;
    let count = 0;
    for (const cwd of groups.conversations) {
      for (const session of sessionsByKey.get(remoteWorkspaceKey(cwd)) ?? []) {
        if (!session.archived) count += 1;
      }
    }
    return count;
  }, [groups.conversations, sessionsByKey]);

  const drawerItems = useMemo<ProjectDrawerItem[]>(() => {
    const items: ProjectDrawerItem[] = [
      {
        key: scopeKey(ALL_SCOPE),
        scope: ALL_SCOPE,
        label: t('home.allChats'),
        icon: 'all',
        states: summarizeRemoteWorkspaceStates(allFolders, sessionsByKey, sessionRuntimes),
      },
    ];

    groups.projects.forEach((cwd, index) => {
      items.push({
        key: scopeKey({ kind: 'project', cwd }),
        scope: { kind: 'project', cwd },
        label: folderBasename(cwd),
        icon: 'project',
        states: summarizeRemoteWorkspaceStates([cwd], sessionsByKey, sessionRuntimes),
        separated: index === 0,
      });
    });

    const unassignedStates = summarizeRemoteWorkspaceStates(groups.conversations, sessionsByKey, sessionRuntimes);
    const hasUnassignedActivity =
      unassignedStates.waiting > 0 ||
      unassignedStates.subagents > 0 ||
      unassignedStates.running > 0 ||
      unassignedStates.failed > 0 ||
      unassignedStates.unread > 0;
    if (
      groups.conversations.length > 0 &&
      (unassignedSessionsCount > 0 || hasUnassignedActivity || activeScope.kind === 'unassigned')
    ) {
      items.push({
        key: scopeKey(UNASSIGNED_SCOPE),
        scope: UNASSIGNED_SCOPE,
        label: t('home.unassigned'),
        icon: 'unassigned',
        states: unassignedStates,
        separated: true,
      });
    }

    return items;
  }, [allFolders, groups.projects, groups.conversations, sessionsByKey, sessionRuntimes, unassignedSessionsCount, activeScope.kind]);

  const handleRefresh = async () => {
    setRefreshing(true);
    setActionError(null);
    try {
      await refreshNavigationData();
      if (activeScope.kind === 'all') {
        await refreshSessionsForCwds(allFolders);
      } else {
        await refreshSessionsForCwds(activeFolders);
        void refreshSessionsForCwds(allFolders);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const handleSelectScope = useCallback(
    (nextScope: RemoteSessionScope) => {
      onSelectScope(nextScope);
      setActionError(null);
      closeDrawer();
      if (connection.phase !== 'connected') return;
      if (nextScope.kind === 'all') {
        void refreshSessionsForCwds(allFolders, { onlyMissing: true });
      } else if (nextScope.kind === 'unassigned') {
        void refreshSessionsForCwds(groups.conversations, { onlyMissing: true });
      } else {
        void refreshSessionsForCwds([nextScope.cwd], { onlyMissing: true });
      }
    },
    [onSelectScope, closeDrawer, connection.phase, refreshSessionsForCwds, allFolders, groups.conversations],
  );

  const handleSelectSession = useCallback(
    async (entry: RemoteScopedSessionEntry) => {
      if (!canOperate) {
        onOpenChat();
        return;
      }
      if (openingRef.current) return;
      openingRef.current = true;
      setOpening(true);
      setActionError(null);
      try {
        await selectSession(entry.cwd, entry.session.path);
        onOpenChat();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        openingRef.current = false;
        setOpening(false);
      }
    },
    [canOperate, onOpenChat, selectSession],
  );
  const pressSession = useCallback((entry: RemoteScopedSessionEntry) => void handleSelectSession(entry), [handleSelectSession]);

  const handleOpenPendingDialog = useCallback(async () => {
    const first = pendingDialogs[0];
    if (!first || !canOperate || remoteDialogMatchesSnapshot(first, snapshot) || !first.scope?.cwd || !first.scope.sessionPath) {
      onOpenChat();
      return;
    }
    if (openingRef.current) return;
    openingRef.current = true;
    setOpening(true);
    setActionError(null);
    try {
      await selectSession(first.scope.cwd, first.scope.sessionPath);
      onOpenChat();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  }, [canOperate, onOpenChat, pendingDialogs, selectSession, snapshot]);

  const hostLabel = activeEnvironment?.label ?? environments[0]?.label ?? t('hosts.title');
  const statusColor =
    phase === 'connected' ? theme.success : phase === 'auth-error' ? theme.danger : phase === 'disconnected' ? theme.textMuted : theme.warning;

  const hostPill = (
    <Pressable
      onPress={onOpenHosts}
      accessibilityLabel={t('conn.manage')}
      style={({ pressed }) => [styles.hostPill, { backgroundColor: theme.surface, opacity: pressed ? 0.7 : 1 }]}
    >
      <StatusDot color={statusColor} />
      <Text style={[styles.hostLabel, { color: theme.textSubtle }]} numberOfLines={1}>
        {hostLabel}
      </Text>
    </Pressable>
  );

  if (disconnectedFallback) {
    const target = activeEnvironment ?? environments[0] ?? null;
    return (
      <View style={[styles.container, { backgroundColor: theme.bg }]}>
        <Header title={t('home.title')} large right={<><UpdatePill />{hostPill}</>} />
        {!connecting ? (
          <EmptyState
            title={phase === 'auth-error' ? t('conn.authError') : t('conn.disconnected')}
            hint={phase === 'auth-error' ? undefined : (connection.error ?? t('home.notConnectedHint'))}
            action={
              <View style={styles.emptyActions}>
                {phase !== 'auth-error' && target ? <Button label={t('hosts.connect')} onPress={() => connectHost(target)} /> : null}
                <Button label={t('conn.manage')} variant="ghost" onPress={onOpenHosts} />
              </View>
            }
          />
        ) : null}
      </View>
    );
  }

  const menuButton = (
    <Pressable
      onPress={openDrawer}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={t('drawer.open')}
      style={({ pressed }) => [styles.menuBtn, pressed && { backgroundColor: theme.surface }]}
    >
      <View style={styles.menuBars} accessible={false}>
        <View style={[styles.menuBar, { backgroundColor: theme.text }]} />
        <View style={[styles.menuBar, { backgroundColor: theme.text }]} />
        <View style={[styles.menuBar, { backgroundColor: theme.text }]} />
      </View>
    </Pressable>
  );

  const headerTitle =
    activeScope.kind === 'all'
      ? t('home.allChats')
      : activeScope.kind === 'unassigned'
        ? t('home.unassigned')
        : folderBasename(activeScope.cwd);

  const listEmpty =
    query.trim() !== ''
      ? t('home.emptySearch')
      : activeScope.kind === 'all'
        ? t('home.emptyAll')
        : activeScope.kind === 'unassigned'
          ? t('home.emptyUnassigned')
          : t('home.emptyProject');
  const currentPath = snapshot?.sessionPath ?? null;
  const showProjectOnRow = activeScope.kind === 'all';

  return (
    <View style={[styles.container, { backgroundColor: theme.bg }]} {...panResponder.panHandlers}>
      <Header title={headerTitle} large left={menuButton} right={<><UpdatePill />{hostPill}</>} />

      {pendingDialogs.length > 0 ? (
        <Banner text={t('home.pending', { n: pendingDialogs.length })} actionLabel="›" onPress={() => void handleOpenPendingDialog()} />
      ) : null}

      <View style={styles.searchWrap}>
        <TextField value={query} onChangeText={setQuery} placeholder={t('home.search')} returnKeyType="search" />
      </View>

      {actionError ? (
        <Banner tone="danger" text={actionError} actionLabel={t('common.dismiss')} onPress={() => setActionError(null)} />
      ) : null}

      <FlatList<RemoteScopedSessionEntry>
        data={sessions}
        keyExtractor={(entry) => entry.session.path}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={connected ? () => void handleRefresh() : undefined}
            colors={[theme.brand]}
            progressBackgroundColor={theme.surface}
          />
        }
        contentContainerStyle={styles.listContent}
        ItemSeparatorComponent={Separator}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={<EmptyState title={listEmpty} />}
        renderItem={({ item: entry }) => (
          <SessionRow
            entry={entry}
            projectLabel={
              showProjectOnRow && !isRemoteConversationWorkspace(entry.cwd, conversationWorkspaces)
                ? folderBasename(entry.cwd)
                : null
            }
            active={currentPath === entry.session.path}
            disabled={opening || !connected}
            spinRotate={spinRotate}
            onPress={pressSession}
          />
        )}
      />

      {canOperate ? (
        <Pressable
          onPress={() => onNewChat(activeScope.kind === 'project' ? activeScope.cwd : undefined)}
          disabled={opening}
          style={({ pressed }) => [styles.fab, { backgroundColor: theme.brand, opacity: opening ? 0.6 : pressed ? 0.85 : 1 }]}
        >
          {opening ? <ActivityIndicator size="small" color={theme.brandInk} /> : <Text style={[styles.fabPlus, { color: theme.brandInk }]}>＋</Text>}
          <Text style={[styles.fabLabel, { color: theme.brandInk }]}>{t('home.new')}</Text>
        </Pressable>
      ) : null}

      <ProjectDrawer
        rendered={drawerRendered}
        open={drawerOpen}
        width={drawerWidth}
        translateX={translateX}
        hostLabel={hostLabel}
        items={drawerItems}
        selectedKey={scopeKey(activeScope)}
        hasProjects={groups.projects.length > 0}
        onSelect={handleSelectScope}
        onClose={closeDrawer}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, overflow: 'hidden' },
  menuBtn: {
    width: 36,
    height: 36,
    marginLeft: -space.sm,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  menuBars: {
    width: 18,
    gap: 4.5,
  },
  menuBar: {
    height: 2,
    borderRadius: 1,
  },
  hostPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: space.md,
    paddingVertical: 6,
    borderRadius: radius.pill,
    maxWidth: 170,
  },
  hostLabel: { fontSize: font.small, fontWeight: '500', flexShrink: 1 },
  emptyActions: { alignSelf: 'stretch', gap: space.xs, marginTop: space.sm },
  searchWrap: { paddingHorizontal: space.lg, paddingBottom: space.sm },
  listContent: { paddingBottom: 96 },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.lg, paddingVertical: 14 },
  rowCopy: { flex: 1, marginRight: space.xs, gap: 2 },
  rowTitle: { fontSize: font.body },
  rowProject: { fontSize: font.caption },
  phase: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  subagentRing: { width: 9, height: 9, borderRadius: 4.5, borderWidth: 1.75, backgroundColor: 'transparent' },
  rowMeta: { fontSize: font.caption },
  fab: {
    position: 'absolute',
    right: space.lg,
    bottom: space.lg,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 18,
    height: 48,
    borderRadius: radius.pill,
    elevation: 4,
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
  },
  fabPlus: { fontSize: 18, fontWeight: '600', marginTop: -1 },
  fabLabel: { fontSize: font.body, fontWeight: '600' },
});
