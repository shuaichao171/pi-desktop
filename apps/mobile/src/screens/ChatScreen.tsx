import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type FlatListProps,
  type LayoutRectangle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ACP_AGENT_CAPABILITIES, PI_AGENT_ID, agentCapabilities, piAgentDescriptor, type UiAttachment, type UiAttachmentReference, type UiMessage, type UiNewSessionReceipt, type UiThinkingLevel, type UiToolActivity } from '@pidesktop/shared';
import { remoteDialogMatchesSnapshot, remoteWorkspaceKey } from '@pidesktop/shared/remoteClient';
import { useRemote, type NewConversationSettings, type PromptAttempt } from '../runtime/remoteStore';
import { font, radius, space, useTheme } from '../theme';
import { t, thinkingLabel } from '../i18n';
import { ApprovalCard } from '../components/ApprovalCard';
import { BackgroundTasksStrip } from '../components/BackgroundTasksStrip';
import { ChatAttachment } from '../components/ChatAttachment';
import { ChatComposer } from '../components/ChatComposer';
import { ModelAgentSheet } from '../components/ModelAgentSheet';
import { Markdown } from '../components/Markdown';
import { copyText } from '../components/copy';
import { TIMELINE_FOLLOW_THRESHOLD, timelineOffsetAfterGrowth } from '../components/timelineScroll';
import { chatTimeline, type TimelineRow } from '../components/chatTimeline';
import { Banner, Chip, EmptyState, FadeIn, Header, StatusDot, TextAction } from '../components/ui';

export interface NewConversationDraft {
  readonly cwd?: string;
}

interface ChatScreenProps {
  active: boolean;
  onBack: () => void;
  onOpenFiles: () => void;
  newConversation: NewConversationDraft | null;
  onFirstPromptSent: (draft: NewConversationDraft) => void;
}

const PREVIEW_LIMIT = 2000;
const TIMELINE_SCROLL_ANCHOR = { minIndexForVisible: 0, autoscrollToTopThreshold: TIMELINE_FOLLOW_THRESHOLD };
type TimelineCellProps = React.ComponentProps<NonNullable<FlatListProps<TimelineRow>['CellRendererComponent']>>;
type TimelineGrowthHandler = (previous: LayoutRectangle, current: LayoutRectangle, newest: boolean) => void;

function TimelineCell({ children, style, item, index, onLayout, onFocusCapture, onGrowth }: TimelineCellProps & {
  onGrowth: TimelineGrowthHandler;
}) {
  const previous = useRef<LayoutRectangle | undefined>(undefined);
  const isAssistant = item.kind === 'message' && item.message.role === 'assistant';
  return (
    <View
      style={style}
      {...{ onFocusCapture }}
      onLayout={isAssistant ? (event) => {
        onLayout?.(event);
        const layout = event.nativeEvent.layout;
        const last = previous.current;
        previous.current = layout;
        if (last) onGrowth(last, layout, index === 0);
      } : onLayout}
    >
      {children}
    </View>
  );
}

/** Consecutive system notices fold into one line; a lone notice shows as is. */
const NoticeGroup = memo(function NoticeGroup({ messages }: { messages: readonly UiMessage[] }) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  if (messages.length === 1) {
    return (
      <Text style={[styles.systemText, { color: theme.textMuted }]} numberOfLines={4}>
        {messages[0].text}
      </Text>
    );
  }
  return (
    <Pressable
      onPress={() => setOpen((value) => !value)}
      hitSlop={4}
      style={styles.notices}
    >
      <Text style={[styles.systemText, { color: theme.textMuted }]}>
        {t('chat.notices', { n: messages.length })} {open ? '▴' : '▾'}
      </Text>
      {open ? (
        <FadeIn style={styles.notices}>
          {messages.map((message) => (
            <Text key={message.id} style={[styles.systemText, { color: theme.textMuted }]} numberOfLines={6}>
              {message.text}
            </Text>
          ))}
        </FadeIn>
      ) : null}
    </Pressable>
  );
});

/** Rows keep their own expand state, so opening one tool or thought never re-renders the whole timeline. */
const MessageRow = memo(function MessageRow({ message, sessionPath, getMessageAttachment }: {
  message: UiMessage;
  sessionPath: string | null;
  getMessageAttachment: (sessionPath: string, messageId: string, index: number, signal?: AbortSignal) => Promise<UiAttachment>;
}) {
  const theme = useTheme();
  const [thinkingOpen, setThinkingOpen] = useState(false);
  // Long-press copies the whole message; a code block inside a reply copies just that block.
  const copyMessage = () => {
    if (message.text) copyText(message.text);
  };

  if (message.role === 'user') {
    const omitted = (message.attachmentsOmitted ?? 0) - (message.attachmentReferences?.length ?? 0);
    // Older hosts can send small files inline and omit larger ones. Reference
    // indices refer to the original list, before any files were omitted.
    const attachments: (UiAttachment | UiAttachmentReference)[] = [...(message.attachments ?? [])];
    for (const ref of [...(message.attachmentReferences ?? [])].sort((a, b) => a.index - b.index)) {
      attachments.splice(ref.index, 0, ref);
    }
    return (
      <Pressable onLongPress={copyMessage} style={[styles.userBubble, { backgroundColor: theme.userBubble }]}>
        {message.text ? <Text style={[styles.messageText, { color: theme.text }]}>{message.text}</Text> : null}
        {attachments.map((attachment, index) => 'index' in attachment
          ? <ChatAttachment key={`reference:${attachment.index}`} attachment={attachment}
              loadAttachment={sessionPath ? (signal) => getMessageAttachment(sessionPath, message.id, attachment.index, signal) : undefined} />
          : <ChatAttachment key={`attached:${index}`} attachment={attachment} />)}
        {omitted > 0 ? <Text style={{ color: theme.textSubtle, fontSize: font.small }}>{t('chat.hiddenAttachments', { n: omitted })}</Text> : null}
      </Pressable>
    );
  }

  const thinkingLive = message.thinkingStatus === 'streaming';
  return (
    <Pressable onLongPress={copyMessage} style={styles.assistant}>
      {message.thinking ? (
        <Pressable
          onPress={() => setThinkingOpen((open) => !open)}
          hitSlop={6}
        >
          <Text style={[styles.thinkingToggle, { color: theme.textMuted }]}>
            {thinkingLive ? t('chat.thinkingLive') : t('chat.thinking')} {thinkingOpen ? '▴' : '▾'}
          </Text>
          {thinkingOpen ? (
            <FadeIn>
              <Text style={[styles.thinkingBody, { color: theme.textSubtle, borderLeftColor: theme.border }]}>{message.thinking}</Text>
            </FadeIn>
          ) : null}
        </Pressable>
      ) : null}
      {message.text ? (
        <Markdown text={message.text} />
      ) : message.status === 'streaming' && !thinkingLive ? (
        <Text style={[styles.messageText, { color: theme.textMuted }]}>…</Text>
      ) : null}
      {message.errorMessage ? <Text style={[styles.errorText, { color: theme.danger }]}>{message.errorMessage}</Text> : null}
    </Pressable>
  );
});

const ToolRow = memo(function ToolRow({ activity }: { activity: UiToolActivity }) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const exitFailed = activity.exitCode !== undefined && activity.exitCode !== null && activity.exitCode !== 0;
  const failed = activity.status === 'error' || exitFailed;
  const dotColor =
    activity.status === 'running' ? theme.brand : failed ? theme.danger : activity.status === 'interrupted' ? theme.warning : theme.success;
  const statusText =
    activity.status === 'running'
      ? t('chat.toolRunning')
      : activity.status === 'interrupted'
        ? t('chat.toolInterrupted')
        : exitFailed
          ? t('chat.exit', { n: activity.exitCode ?? '' })
          : activity.status === 'error'
            ? t('chat.toolFailed')
            : '';
  const hasBody = Boolean(activity.command || activity.diff || activity.detail);
  return (
    <Pressable
      onPress={() => hasBody && setOpen((value) => !value)}
      style={({ pressed }) => [styles.tool, { backgroundColor: pressed && hasBody ? theme.surface : 'transparent' }]}
    >
      <View style={styles.toolHead}>
        <StatusDot color={dotColor} size={6} />
        <Text style={[styles.toolName, { color: theme.textSubtle }]}>{activity.tool}</Text>
        <Text style={[styles.toolTitle, { color: theme.textMuted }]} numberOfLines={1}>
          {activity.title}
        </Text>
        {statusText ? <Text style={[styles.toolStatus, { color: failed ? theme.danger : theme.textMuted }]}>{statusText}</Text> : null}
      </View>
      {open ? (
        <FadeIn style={styles.toolBody}>
          {activity.command ? (
            <Text style={[styles.mono, { backgroundColor: theme.surface, color: theme.text }]} selectable>
              $ {activity.command}
            </Text>
          ) : null}
          {activity.diff ? (
            <Text style={[styles.mono, { backgroundColor: theme.surface, color: theme.textSubtle }]} selectable>
              {activity.diff.slice(0, PREVIEW_LIMIT)}
            </Text>
          ) : null}
          {activity.detail ? (
            <Text style={[styles.mono, { backgroundColor: theme.surface, color: theme.textSubtle }]} selectable>
              {activity.detail.slice(0, PREVIEW_LIMIT)}
            </Text>
          ) : null}
        </FadeIn>
      ) : null}
    </Pressable>
  );
});

const ToolGroup = memo(function ToolGroup({ activities }: { activities: readonly UiToolActivity[] }) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  return <View>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen((value) => !value)} style={styles.tool}>
      <Text style={[styles.toolTitle, { color: theme.textMuted }]}>{t('chat.completedTools', { n: activities.length })} {open ? '▴' : '▾'}</Text>
    </Pressable>
    {open ? activities.map((activity) => <ToolRow key={activity.id} activity={activity} />) : null}
  </View>;
});

export function ChatScreen({ active, onBack, onOpenFiles, newConversation, onFirstPromptSent }: ChatScreenProps) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const {
    activeEnvironment,
    connection,
    canOperate,
    snapshot,
    pendingDialogs,
    sessionsByCwd,
    models,
    agents,
    refreshNavigationData,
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
    getMessageAttachment,
    busyAction,
    loadingHistory,
    historyRefreshFailed,
    loadOlderHistory,
  } = useRemote();

  const [busyMode, setBusyMode] = useState<'followUp' | 'steer'>('followUp');
  const [queueOpen, setQueueOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const openPicker = useCallback(() => {
    setPickerOpen(true);
    void refreshNavigationData();
  }, [refreshNavigationData]);
  const [sendError, setSendError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [dismissedSnapshotError, setDismissedSnapshotError] = useState<string | null>(null);
  const [newConversationSettings, setNewConversationSettings] = useState<NewConversationSettings>({});

  const listRef = useRef<FlatList<TimelineRow>>(null);
  const timelineOffset = useRef(0);
  const keepTimelinePosition = useCallback<TimelineGrowthHandler>((previous, current, newest) => {
    const offset = timelineOffsetAfterGrowth(previous, current, timelineOffset.current, newest);
    if (offset === undefined || !listRef.current) return;
    timelineOffset.current = offset;
    listRef.current.scrollToOffset({ offset, animated: false });
  }, []);
  const renderTimelineCell = useCallback(
    (props: TimelineCellProps) => <TimelineCell {...props} onGrowth={keepTimelinePosition} />,
    [keepTimelinePosition],
  );
  const createdConversationRef = useRef<{ draft: NewConversationDraft; environmentId: string | null; receipt: UiNewSessionReceipt } | null>(null);

  const isNew = newConversation !== null;
  const sessionId = snapshot?.sessionId ?? '';
  const environmentId = activeEnvironment?.environmentId ?? null;
  // Distinct copies can retain one id. A new conversation keeps its draft while
  // creation changes the underlying snapshot, until its first send succeeds.
  const sessionKey = JSON.stringify(isNew ? [environmentId, true, newConversation.cwd]
    : [environmentId, false, sessionId, remoteWorkspaceKey(snapshot?.cwd ?? ''), remoteWorkspaceKey(snapshot?.sessionPath ?? '')]);
  const snapshotError = isNew ? null : snapshot?.error ?? null;

  useLayoutEffect(() => {
    timelineOffset.current = 0;
  }, [sessionKey]);

  useEffect(() => {
    setPickerOpen(false);
    setSendError(null);
    setHistoryError(null);
    setDismissedSnapshotError(null);
    setQueueOpen(false);
  }, [sessionKey]);

  useEffect(() => {
    if (!snapshotError || snapshotError !== dismissedSnapshotError) {
      setDismissedSnapshotError(null);
    }
  }, [snapshotError, dismissedSnapshotError]);

  const timeline = useMemo<TimelineRow[]>(() => {
    if (isNew || !snapshot) return [];
    return chatTimeline(snapshot.messages, snapshot.activities);
  }, [isNew, snapshot?.messages, snapshot?.activities]);

  const sessionPath = snapshot?.sessionPath ?? null;
  const title = useMemo(() => {
    if (isNew) return t('home.untitled');
    if (sessionPath) {
      for (const list of Object.values(sessionsByCwd)) {
        const found = list.find((s) => s.path === sessionPath);
        if (found && (found.name || found.firstMessage)) return found.name || found.firstMessage;
      }
    }
    const firstUser = snapshot?.messages.find((m) => m.role === 'user');
    return firstUser?.text.split('\n')[0] || t('home.untitled');
  }, [isNew, sessionPath, sessionsByCwd, snapshot?.messages]);

  const isBusy = !isNew && snapshot?.status === 'busy';
  const supportsSteer = agentCapabilities(snapshot?.agent).steer;
  const agentLocked = !isNew && Boolean(snapshot?.messages.some((m) => m.role === 'user' || m.role === 'assistant'));
  const hasRunningShell = (snapshot?.activities ?? []).some(
    (a) => a.status === 'running' && (a.tool === 'bash' || a.tool === 'powershell'),
  );
  const activeDialog = isNew ? null : pendingDialogs.find((dialog) => remoteDialogMatchesSnapshot(dialog, snapshot)) ?? null;
  const visibleSnapshotError = snapshotError && snapshotError !== dismissedSnapshotError ? snapshotError : null;

  const runControl = async (work: () => Promise<void>) => {
    setSendError(null);
    try {
      await work();
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSend = async (text: string, attachments: UiAttachment[], attempt: PromptAttempt) => {
    const effectiveBehavior = isBusy ? (supportsSteer ? busyMode : 'followUp') : undefined;
    if (newConversation) {
      const saved = createdConversationRef.current;
      await sendFirstPrompt(
        {
          text,
          attempt,
          attachments: attachments.length ? attachments : undefined,
          cwd: newConversation.cwd,
          receipt: saved?.draft === newConversation && saved.environmentId === environmentId ? saved.receipt : undefined,
          settings: newConversationSettings,
        },
        (receipt) => { createdConversationRef.current = { draft: newConversation, environmentId, receipt }; },
      );
      onFirstPromptSent(newConversation);
    } else {
      if (!snapshot || !sessionId) throw new Error(t('chat.sessionChanged'));
      const list = listRef.current;
      await sendPrompt(text, { cwd: snapshot.cwd, sessionPath: snapshot.sessionPath, sessionId }, attempt, effectiveBehavior, attachments.length ? attachments : undefined);
      if (list && list === listRef.current) {
        timelineOffset.current = 0;
        list.scrollToOffset({ offset: 0, animated: false });
      }
    }
  };

  if (!snapshot) {
    const reconnecting = connection.phase === 'reconnecting' || connection.phase === 'connecting';
    return (
      <View style={[styles.container, { backgroundColor: theme.bg }]}>
        <Header title={t('home.untitled')} onBack={onBack} />
        {!reconnecting ? <EmptyState title={t('chat.notConnected')} /> : null}
      </View>
    );
  }

  const connected = connection.phase === 'connected';
  const controlScope = { cwd: snapshot.cwd, sessionPath: snapshot.sessionPath, sessionId };
  const canControl = connected && canOperate && Boolean(sessionId);
  const canPickModel = isNew ? connected && canOperate : canControl;
  const agentId = isNew ? newConversationSettings.agentId ?? snapshot.defaultAgentId ?? PI_AGENT_ID : snapshot.agent?.id ?? PI_AGENT_ID;
  const sameAgent = agentId === (snapshot.agent?.id ?? PI_AGENT_ID);
  const draftAgent = agents.find((item) => item.id === agentId);
  const agent = sameAgent ? snapshot.agent : agentId === PI_AGENT_ID ? piAgentDescriptor() : {
    id: agentId, kind: 'acp' as const, displayName: draftAgent?.displayName ?? agentId, capabilities: ACP_AGENT_CAPABILITIES,
  };
  const selectedModel = isNew ? newConversationSettings.model : undefined;
  const selectedPiModel = selectedModel && agentId === PI_AGENT_ID
    ? models.find((model) => model.provider === selectedModel.provider && model.id === selectedModel.id)
    : undefined;
  const currentProvider = selectedModel?.provider ?? (sameAgent ? snapshot.modelProvider : '');
  const currentModelId = selectedModel?.id ?? (sameAgent ? snapshot.model : '');
  const usingSnapshotModel = sameAgent && currentProvider === snapshot.modelProvider && currentModelId === snapshot.model;
  const currentThinking = (isNew ? newConversationSettings.thinkingLevel : undefined) ?? (usingSnapshotModel ? snapshot.thinkingLevel : undefined);
  const availableThinking = usingSnapshotModel ? snapshot.availableThinkingLevels : selectedPiModel?.thinkingLevels ?? [];
  const modelLabel = selectedModel
    ? (selectedPiModel?.name ?? agent?.models?.find((model) => model.id === selectedModel.id)?.name ?? selectedModel.id)
    : (sameAgent && (snapshot.modelName || snapshot.model)) || t('model.default');
  const agentLabel = agent?.kind === 'acp' ? agent.displayName : undefined;

  // The desktop default can change while composing. A model, thinking level or
  // agent option belongs to the agent shown when the user chose it.
  const selectModel = async (provider: string, id: string) => {
    if (!isNew) {
      if (provider !== currentProvider || id !== currentModelId) await setModel(controlScope, provider, id);
      return;
    }
    const levels = provider === snapshot.modelProvider && id === snapshot.model
      ? snapshot.availableThinkingLevels
      : models.find((model) => model.provider === provider && model.id === id)?.thinkingLevels;
    setNewConversationSettings((prev) => ({
      ...prev,
      agentId,
      model: { provider, id },
      thinkingLevel: prev.thinkingLevel && levels?.includes(prev.thinkingLevel) ? prev.thinkingLevel : undefined,
    }));
  };

  const selectThinking = async (thinkingLevel: UiThinkingLevel) => {
    if (!isNew) {
      if (thinkingLevel !== currentThinking) await setThinkingLevel(controlScope, thinkingLevel);
      return;
    }
    // Apply the draft's thinking level to the model shown here, even if the new project has a different default.
    setNewConversationSettings((prev) => ({ ...prev, agentId, model: { provider: currentProvider, id: currentModelId }, thinkingLevel }));
  };
  const placeholder = !canOperate
    ? t('chat.readOnly')
    : isBusy
      ? supportsSteer && busyMode === 'steer'
        ? t('chat.placeholderSteer')
        : t('chat.placeholderQueue')
      : t('chat.placeholder');

  return (
    <KeyboardAvoidingView
      style={[styles.container, { backgroundColor: theme.bg }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top : 0}
    >
      <Header
        title={title}
        subtitle={agentLabel}
        onBack={onBack}
        right={isNew || !sessionId ? undefined : <TextAction label={t('chat.files')} onPress={onOpenFiles} />}
      />

      {connection.phase === 'auth-error' || connection.phase === 'disconnected' ? (
        <Banner
          tone={connection.phase === 'auth-error' ? 'danger' : 'warning'}
          text={connection.phase === 'auth-error' ? t('conn.authError') : t('conn.disconnected')}
        />
      ) : null}

      {visibleSnapshotError ? (
        <Banner
          tone="danger"
          text={visibleSnapshotError}
          actionLabel={t('common.dismiss')}
          onPress={() => setDismissedSnapshotError(visibleSnapshotError)}
        />
      ) : null}

      {!isNew && historyRefreshFailed ? (
        <Banner
          tone="warning"
          text={historyError ?? t('chat.historyRefreshFailed')}
          actionLabel={connected && !busyAction && !loadingHistory ? t('chat.retryHistory') : undefined}
          onPress={connected && !busyAction && !loadingHistory ? () => {
            setHistoryError(null);
            void loadOlderHistory().catch((error) => setHistoryError(error instanceof Error ? error.message : String(error)));
          } : undefined}
        />
      ) : null}

      <FlatList<TimelineRow>
        key={`timeline:${sessionKey}`}
        ref={listRef}
        style={styles.flex}
        data={timeline}
        keyExtractor={(item) => item.key}
        contentContainerStyle={[styles.listContent, timeline.length === 0 ? styles.centerEmpty : null]}
        keyboardShouldPersistTaps="handled"
        inverted
        maintainVisibleContentPosition={TIMELINE_SCROLL_ANCHOR}
        CellRendererComponent={renderTimelineCell}
        scrollEventThrottle={16}
        onScroll={(event) => { timelineOffset.current = Math.max(0, event.nativeEvent.contentOffset.y); }}
        initialNumToRender={16}
        windowSize={11}
        ListEmptyComponent={
          <View>
            <EmptyState title={t('chat.empty')} />
          </View>
        }
        ListHeaderComponent={
          isBusy ? (
            <View style={styles.running}>
              <ActivityIndicator size="small" color={theme.textMuted} />
              <Text style={{ color: theme.textMuted, fontSize: font.small }}>{t('chat.running')}</Text>
            </View>
          ) : null
        }
        ListFooterComponent={!isNew && ((snapshot.historyOffset ?? 0) > 0 || historyRefreshFailed) ? (
          <View style={styles.olderHistory}>
            {historyError ? <Text style={[styles.errorText, { color: theme.danger }]}>{historyError}</Text> : null}
            <Pressable accessibilityRole="button" disabled={!connected || busyAction || loadingHistory}
              onPress={() => {
                setHistoryError(null);
                void loadOlderHistory().catch((error) => setHistoryError(error instanceof Error ? error.message : String(error)));
              }} style={styles.historyButton}>
              {loadingHistory ? <ActivityIndicator size="small" color={theme.textMuted} /> : null}
              <Text style={{ color: !connected || busyAction ? theme.textMuted : theme.brand, fontSize: font.small }}>
                {t(loadingHistory ? 'chat.loadingHistory' : historyError || historyRefreshFailed ? 'chat.retryHistory' : 'chat.loadOlderHistory')}
              </Text>
            </Pressable>
          </View>
        ) : null}
        renderItem={({ item }) =>
          item.kind === 'tool' ? (
            <ToolRow activity={item.activity} />
          ) : item.kind === 'tools' ? (
            <ToolGroup activities={item.activities} />
          ) : item.kind === 'notices' ? (
            <NoticeGroup messages={item.messages} />
          ) : (
            <MessageRow message={item.message} sessionPath={sessionPath} getMessageAttachment={getMessageAttachment} />
          )
        }
      />

      {!isNew ? <BackgroundTasksStrip tasks={snapshot.backgroundTasks ?? []} canOperate={canControl} onStop={(taskId) => stopBackgroundTask(controlScope, taskId)} /> : null}

      {!isNew && snapshot.queuedMessages.length > 0 ? (
        <View style={[styles.queue, { backgroundColor: theme.surface }]}>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: queueOpen }} onPress={() => setQueueOpen((value) => !value)} style={styles.queueToggle}>
            <Text style={[styles.queueLabel, { color: theme.textMuted }]}>{t('chat.queued', { n: snapshot.queuedMessages.length })}</Text>
            {!queueOpen ? <Text style={[styles.queuePreview, { color: theme.textSubtle }]} numberOfLines={1}>{snapshot.queuedMessages[0].text || t('chat.queueAttachments', { n: snapshot.queuedMessages[0].attachments?.length ?? 0 })}</Text> : null}
            <Text style={{ color: theme.textMuted }}>{queueOpen ? '▴' : '▾'}</Text>
          </Pressable>
          {queueOpen ? <ScrollView style={styles.queueList} contentContainerStyle={styles.queueItems} nestedScrollEnabled keyboardShouldPersistTaps="handled">{snapshot.queuedMessages.map((q) => (
            <View key={q.id} style={styles.queueRow}>
              <View style={styles.flex}>
                {q.text ? <Text style={{ color: theme.text, fontSize: font.small }} numberOfLines={1}>{q.text}</Text> : null}
                {q.attachments?.map((attachment, index) => <ChatAttachment key={index} attachment={attachment} />)}
              </View>
              {canControl ? (
                <>
                  {supportsSteer ? (
                    <TextAction label={t('chat.queueSteer')} onPress={() => void runControl(() => updateQueuedMessage(controlScope, q.id, 'steer'))} />
                  ) : null}
                  <TextAction
                    label={t('chat.queueRemove')}
                    tone="danger"
                    onPress={() => void runControl(() => updateQueuedMessage(controlScope, q.id, 'remove'))}
                  />
                </>
              ) : null}
            </View>
          ))}</ScrollView> : null}
        </View>
      ) : null}

      {activeDialog ? <ApprovalCard key={activeDialog.id} request={activeDialog} canOperate={canControl} onRespond={respondDialog} /> : null}

      {sendError ? (
        <Banner tone="danger" text={sendError} actionLabel={t('common.dismiss')} onPress={() => setSendError(null)} />
      ) : null}

      <View style={styles.composerWrap}>
        {isBusy && canControl ? (
          <View style={styles.busyRow}>
            {supportsSteer ? (
              <>
                <Chip label={t('chat.sendQueue')} selected={busyMode === 'followUp'} onPress={() => setBusyMode('followUp')} />
                <Chip label={t('chat.sendSteer')} selected={busyMode === 'steer'} onPress={() => setBusyMode('steer')} />
              </>
            ) : (
              <Text style={[styles.busyHint, { color: theme.textMuted }]} numberOfLines={1}>
                {t('chat.steerUnsupported')}
              </Text>
            )}
            <View style={styles.flex} />
            {hasRunningShell ? (
              <TextAction label={t('chat.interruptShell')} tone="danger" onPress={() => void runControl(() => interruptShellTools(controlScope))} />
            ) : null}
            <TextAction label={t('common.stop')} tone="danger" onPress={() => void runControl(() => abortTurn(controlScope))} />
          </View>
        ) : null}
        <ChatComposer
          key={sessionKey}
          active={active}
          editable={canOperate}
          connected={connected && (isNew || Boolean(sessionId))}
          placeholder={placeholder}
          modelLabel={modelLabel}
          thinkingLabel={currentThinking && availableThinking.length > 1 ? thinkingLabel(currentThinking) : undefined}
          onOpenModelSettings={canPickModel ? openPicker : undefined}
          onSend={handleSend}
          processPdf={processPdfInput}
        />
      </View>

      <ModelAgentSheet
        key={sessionKey}
        visible={active && pickerOpen && canPickModel}
        onClose={() => setPickerOpen(false)}
        agent={isNew && agent ? {
          ...agent,
          currentModelId: selectedModel?.id ?? agent.currentModelId,
          options: agent.options?.map((option) => ({
            ...option,
            currentValue: newConversationSettings.agentOptions?.[option.id] ?? option.currentValue,
          })),
        } : agent}
        agentLocked={agentLocked}
        currentAgentId={agentId}
        currentProvider={currentProvider}
        currentModelId={currentModelId}
        currentThinking={currentThinking}
        availableThinking={availableThinking}
        models={models}
        agents={agents}
        onSelectAgent={isNew ? async (agentId) => setNewConversationSettings({ agentId }) : (agentId) => setSessionAgent(controlScope, agentId)}
        onSelectModel={selectModel}
        onSelectThinking={selectThinking}
        onSelectAgentOption={isNew ? async (optionId, value) => setNewConversationSettings((prev) => ({
          ...prev, agentId, agentOptions: { ...prev.agentOptions, [optionId]: value },
        })) : (optionId, value) => setAgentOption(controlScope, optionId, value)}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  flex: { flex: 1 },
  centerEmpty: { flexGrow: 1, justifyContent: 'center' },
  listContent: { paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.md },
  running: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingTop: space.md },
  olderHistory: { alignItems: 'center', gap: space.sm, paddingVertical: space.sm },
  historyButton: { flexDirection: 'row', alignItems: 'center', gap: space.sm, padding: space.sm },
  userBubble: {
    alignSelf: 'flex-end',
    maxWidth: '86%',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: radius.lg,
    borderBottomRightRadius: radius.sm,
    gap: space.sm,
  },
  assistant: { gap: space.sm },
  messageText: { fontSize: font.body, lineHeight: 23 },
  errorText: { fontSize: font.small },
  thinkingToggle: { fontSize: font.small, fontWeight: '500' },
  thinkingBody: { fontSize: font.small, lineHeight: 19, marginTop: 6, paddingLeft: 10, borderLeftWidth: 2 },
  systemText: { fontSize: font.caption, lineHeight: 17, textAlign: 'center', paddingHorizontal: space.lg },
  notices: { gap: 6 },
  tool: { borderRadius: radius.sm, paddingVertical: 4, marginHorizontal: -6, paddingHorizontal: 6 },
  toolHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  toolName: { fontSize: font.caption, fontWeight: '600' },
  toolTitle: { flex: 1, fontSize: font.caption },
  toolStatus: { fontSize: font.caption },
  toolBody: { gap: 6, marginTop: 6 },
  mono: { fontFamily: 'monospace', fontSize: 11, lineHeight: 16, padding: space.sm, borderRadius: radius.sm, overflow: 'hidden' },
  queue: { marginHorizontal: space.lg, marginBottom: space.sm, paddingHorizontal: space.md, paddingVertical: 10, borderRadius: radius.md, gap: 6 },
  queueLabel: { fontSize: font.caption, fontWeight: '600' },
  queueToggle: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 32 },
  queuePreview: { flex: 1, fontSize: font.caption },
  queueList: { maxHeight: 180 },
  queueItems: { gap: space.sm },
  queueRow: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  composerWrap: { paddingHorizontal: space.md, paddingBottom: space.sm, paddingTop: space.xs, gap: space.sm },
  busyRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, paddingHorizontal: space.xs },
  busyHint: { fontSize: font.caption, flexShrink: 1 },
});
