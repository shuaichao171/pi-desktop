import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ACP_AGENT_CAPABILITIES, PI_AGENT_ID, agentCapabilities, piAgentDescriptor, type UiAttachment, type UiMessage, type UiNewSessionReceipt, type UiToolActivity } from '@pidesktop/shared';
import { remoteDialogMatchesSnapshot } from '@pidesktop/shared/remoteClient';
import { useRemote, type NewConversationSettings } from '../runtime/remoteStore';
import { font, radius, space, useTheme } from '../theme';
import { t, thinkingLabel } from '../i18n';
import { ApprovalCard } from '../components/ApprovalCard';
import { BackgroundTasksStrip } from '../components/BackgroundTasksStrip';
import { ChatAttachment } from '../components/ChatAttachment';
import { ChatComposer } from '../components/ChatComposer';
import { ModelAgentSheet } from '../components/ModelAgentSheet';
import { Markdown } from '../components/Markdown';
import { copyText } from '../components/copy';
import { Banner, Chip, EmptyState, FadeIn, Header, StatusDot, TextAction } from '../components/ui';

export interface NewConversationDraft {
  readonly cwd?: string;
}

interface ChatScreenProps {
  onBack: () => void;
  onOpenFiles: () => void;
  newConversation: NewConversationDraft | null;
  onFirstPromptSent: (draft: NewConversationDraft) => void;
}

type TimelineRow =
  | { readonly key: string; readonly kind: 'message'; readonly order: number; readonly message: UiMessage }
  | { readonly key: string; readonly kind: 'tool'; readonly order: number; readonly activity: UiToolActivity }
  | { readonly key: string; readonly kind: 'notices'; readonly order: number; readonly messages: UiMessage[] };

const PREVIEW_LIMIT = 2000;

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
const MessageRow = memo(function MessageRow({ message }: { message: UiMessage }) {
  const theme = useTheme();
  const [thinkingOpen, setThinkingOpen] = useState(false);
  // Long-press copies the whole message; a code block inside a reply copies just that block.
  const copyMessage = () => {
    if (message.text) copyText(message.text);
  };

  if (message.role === 'user') {
    const omitted = (message.attachmentsOmitted ?? 0) - (message.attachmentReferences?.length ?? 0);
    return (
      <Pressable onLongPress={copyMessage} style={[styles.userBubble, { backgroundColor: theme.userBubble }]}>
        {message.text ? <Text style={[styles.messageText, { color: theme.text }]}>{message.text}</Text> : null}
        {message.attachments?.map((attachment, index) => <ChatAttachment key={`attached:${index}`} attachment={attachment} />)}
        {message.attachmentReferences?.map((attachment) => <ChatAttachment key={`reference:${attachment.index}`} attachment={attachment} />)}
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

export function ChatScreen({ onBack, onOpenFiles, newConversation, onFirstPromptSent }: ChatScreenProps) {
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
  } = useRemote();

  const [busyMode, setBusyMode] = useState<'followUp' | 'steer'>('followUp');
  const [pickerOpen, setPickerOpen] = useState(false);
  // The host lists no models until its runtime has a session, so fetch again every time the sheet opens.
  const openPicker = useCallback(() => {
    setPickerOpen(true);
    void refreshNavigationData();
  }, [refreshNavigationData]);
  const [sendError, setSendError] = useState<string | null>(null);
  const [dismissedSnapshotError, setDismissedSnapshotError] = useState<string | null>(null);
  const [newConversationSettings, setNewConversationSettings] = useState<NewConversationSettings>({});

  const listRef = useRef<FlatList<TimelineRow>>(null);
  const isNearBottomRef = useRef(true);
  const forceScrollNextRef = useRef(false);
  const createdConversationRef = useRef<{ draft: NewConversationDraft; environmentId: string | null; receipt: UiNewSessionReceipt } | null>(null);

  const isNew = newConversation !== null;
  const sessionId = snapshot?.sessionId ?? '';
  const environmentId = activeEnvironment?.environmentId ?? null;
  const sessionKey = JSON.stringify([environmentId, isNew, isNew ? newConversation.cwd : sessionId]);
  const snapshotError = isNew ? null : snapshot?.error ?? null;

  useEffect(() => {
    setPickerOpen(false);
    setSendError(null);
    setDismissedSnapshotError(null);
    isNearBottomRef.current = true;
  }, [sessionKey]);

  useEffect(() => {
    if (!snapshotError || snapshotError !== dismissedSnapshotError) {
      setDismissedSnapshotError(null);
    }
  }, [snapshotError, dismissedSnapshotError]);

  const timeline = useMemo<TimelineRow[]>(() => {
    if (isNew || !snapshot) return [];
    const rows: TimelineRow[] = [
      ...snapshot.messages.map((message) => ({ key: `m:${message.id}`, kind: 'message' as const, order: message.order, message })),
      ...snapshot.activities.map((activity) => ({ key: `t:${activity.id}`, kind: 'tool' as const, order: activity.order, activity })),
    ];
    rows.sort((a, b) => a.order - b.order);
    const folded: TimelineRow[] = [];
    for (const row of rows) {
      if (row.kind === 'message' && row.message.role === 'system') {
        const previous = folded[folded.length - 1];
        if (previous?.kind === 'notices') previous.messages.push(row.message);
        else folded.push({ key: `n:${row.message.id}`, kind: 'notices', order: row.order, messages: [row.message] });
        continue;
      }
      folded.push(row);
    }
    return folded;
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

  const handleSend = async (text: string, attachments: UiAttachment[]) => {
    isNearBottomRef.current = true;
    forceScrollNextRef.current = true;
    const effectiveBehavior = isBusy ? (supportsSteer ? busyMode : 'followUp') : undefined;
    if (newConversation) {
      const saved = createdConversationRef.current;
      await sendFirstPrompt(
        {
          text,
          attachments: attachments.length ? attachments : undefined,
          cwd: newConversation.cwd,
          receipt: saved?.draft === newConversation && saved.environmentId === environmentId ? saved.receipt : undefined,
          settings: newConversationSettings,
        },
        (receipt) => { createdConversationRef.current = { draft: newConversation, environmentId, receipt }; },
      );
      onFirstPromptSent(newConversation);
    } else {
      if (!sessionId) throw new Error(t('chat.sessionChanged'));
      await sendPrompt(text, effectiveBehavior, attachments.length ? attachments : undefined, sessionId);
    }
    listRef.current?.scrollToEnd({ animated: true });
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
  const canControl = connected && canOperate && Boolean(sessionId);
  const agentId = isNew ? newConversationSettings.agentId ?? snapshot.defaultAgentId ?? PI_AGENT_ID : snapshot.agent?.id ?? PI_AGENT_ID;
  const sameAgent = agentId === (snapshot.agent?.id ?? PI_AGENT_ID);
  const draftAgent = agents.find((item) => item.id === agentId);
  const agent = sameAgent ? snapshot.agent : agentId === PI_AGENT_ID ? piAgentDescriptor() : {
    id: agentId, kind: 'acp' as const, displayName: draftAgent?.displayName ?? agentId, capabilities: ACP_AGENT_CAPABILITIES,
  };
  const selectedModel = isNew ? newConversationSettings.model : undefined;
  const currentProvider = selectedModel?.provider ?? (sameAgent ? snapshot.modelProvider : '');
  const currentModelId = selectedModel?.id ?? (sameAgent ? snapshot.model : '');
  const currentThinking = (isNew ? newConversationSettings.thinkingLevel : undefined) ?? (sameAgent ? snapshot.thinkingLevel : 'off');
  const availableThinking = sameAgent ? snapshot.availableThinkingLevels : [];
  const modelLabel = selectedModel
    ? (agent?.models?.find((model) => model.id === selectedModel.id)?.name
      ?? models.find((model) => model.id === selectedModel.id && model.provider === selectedModel.provider)?.name ?? selectedModel.id)
    : (sameAgent && (snapshot.modelName || snapshot.model)) || t('model.default');
  const subtitle = [
    agent && agent.id !== PI_AGENT_ID ? agent.displayName : null,
    modelLabel,
    currentThinking !== 'off' ? thinkingLabel(currentThinking) : null,
  ]
    .filter(Boolean)
    .join(' · ');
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
        subtitle={subtitle}
        onBack={onBack}
        onTitlePress={(isNew ? canOperate : canControl) ? openPicker : undefined}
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

      <FlatList<TimelineRow>
        ref={listRef}
        style={styles.flex}
        data={timeline}
        keyExtractor={(item) => item.key}
        contentContainerStyle={[styles.listContent, timeline.length === 0 ? styles.flexGrow : null]}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={16}
        windowSize={11}
        scrollEventThrottle={100}
        onScroll={(event) => {
          const { layoutMeasurement, contentOffset, contentSize } = event.nativeEvent;
          const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
          isNearBottomRef.current = distanceFromBottom <= 80;
        }}
        onContentSizeChange={() => {
          // Follow new output only while the reader is at the bottom; scrolling up to read stays put.
          if (forceScrollNextRef.current || isNearBottomRef.current) {
            forceScrollNextRef.current = false;
            listRef.current?.scrollToEnd({ animated: false });
          }
        }}
        ListEmptyComponent={<EmptyState title={t('chat.empty')} />}
        ListFooterComponent={
          isBusy ? (
            <View style={styles.running}>
              <ActivityIndicator size="small" color={theme.textMuted} />
              <Text style={{ color: theme.textMuted, fontSize: font.small }}>{t('chat.running')}</Text>
            </View>
          ) : null
        }
        renderItem={({ item }) =>
          item.kind === 'tool' ? (
            <ToolRow activity={item.activity} />
          ) : item.kind === 'notices' ? (
            <NoticeGroup messages={item.messages} />
          ) : (
            <MessageRow message={item.message} />
          )
        }
      />

      {!isNew ? <BackgroundTasksStrip tasks={snapshot.backgroundTasks ?? []} canOperate={canControl} onStop={(taskId) => stopBackgroundTask(sessionId, taskId)} /> : null}

      {!isNew && snapshot.queuedMessages.length > 0 ? (
        <View style={[styles.queue, { backgroundColor: theme.surface }]}>
          <Text style={[styles.queueLabel, { color: theme.textMuted }]}>{t('chat.queued', { n: snapshot.queuedMessages.length })}</Text>
          {snapshot.queuedMessages.map((q) => (
            <View key={q.id} style={styles.queueRow}>
              <View style={styles.flex}>
                {q.text ? <Text style={{ color: theme.text, fontSize: font.small }} numberOfLines={1}>{q.text}</Text> : null}
                {q.attachments?.map((attachment, index) => <ChatAttachment key={index} attachment={attachment} />)}
              </View>
              {canControl ? (
                <>
                  {supportsSteer ? (
                    <TextAction label={t('chat.queueSteer')} onPress={() => void runControl(() => updateQueuedMessage(sessionId, q.id, 'steer'))} />
                  ) : null}
                  <TextAction
                    label={t('chat.queueRemove')}
                    tone="danger"
                    onPress={() => void runControl(() => updateQueuedMessage(sessionId, q.id, 'remove'))}
                  />
                </>
              ) : null}
            </View>
          ))}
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
              <TextAction label={t('chat.interruptShell')} tone="danger" onPress={() => void runControl(() => interruptShellTools(sessionId))} />
            ) : null}
            <TextAction label={t('common.stop')} tone="danger" onPress={() => void runControl(() => abortTurn(sessionId))} />
          </View>
        ) : null}
        <ChatComposer
          key={sessionKey}
          editable={canOperate}
          connected={connected && (isNew || Boolean(sessionId))}
          placeholder={placeholder}
          onSend={handleSend}
          processPdf={processPdfInput}
        />
      </View>

      <ModelAgentSheet
        key={sessionKey}
        visible={pickerOpen && (isNew || canControl)}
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
        onSelectAgent={isNew ? async (agentId) => setNewConversationSettings({ agentId }) : (agentId) => setSessionAgent(sessionId, agentId)}
        onSelectModel={isNew ? async (provider, id) => setNewConversationSettings((prev) => ({ ...prev, model: { provider, id } })) : (provider, id) => setModel(sessionId, provider, id)}
        onSelectThinking={isNew ? async (thinkingLevel) => setNewConversationSettings((prev) => ({ ...prev, thinkingLevel })) : (level) => setThinkingLevel(sessionId, level)}
        onSelectAgentOption={isNew ? async (optionId, value) => setNewConversationSettings((prev) => ({
          ...prev, agentOptions: { ...prev.agentOptions, [optionId]: value },
        })) : (optionId, value) => setAgentOption(sessionId, optionId, value)}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  flex: { flex: 1 },
  flexGrow: { flexGrow: 1, justifyContent: 'center' },
  listContent: { paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.md },
  running: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingTop: space.md },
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
  queueRow: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  composerWrap: { paddingHorizontal: space.md, paddingBottom: space.sm, paddingTop: space.xs, gap: space.sm },
  busyRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, paddingHorizontal: space.xs },
  busyHint: { fontSize: font.caption, flexShrink: 1 },
});
