import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Feather from '@expo/vector-icons/Feather';
import { ActivityIndicator, BackHandler, Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { UiAttachment } from '@pidesktop/shared';
import { MAX_ATTACHMENTS } from '@pidesktop/shared/attachmentPolicy';
import { t } from '../i18n';
import { cleanPickedFiles, pickChatFiles, promptFitsRemote, readChatAttachment } from '../runtime/chatAttachments';
import type { AttachmentSource, PickedFile, ProcessPdf } from '../runtime/chatAttachments';
import type { PromptAttempt } from '../runtime/remoteStore';
import { useChatDictation } from '../runtime/useChatDictation';
import { font, radius, space, useTheme } from '../theme';
import { ChatAttachment } from './ChatAttachment';
import { Banner } from './ui';

const ATTACHMENT_OPTIONS = [
  { source: 'camera', icon: 'camera', label: 'chat.takePhoto' },
  { source: 'library', icon: 'image', label: 'chat.photoLibrary' },
  { source: 'files', icon: 'paperclip', label: 'chat.files' },
] as const;

interface ChatComposerProps {
  active: boolean;
  editable: boolean;
  connected: boolean;
  placeholder: string;
  modelLabel: string;
  thinkingLabel?: string;
  onOpenModelSettings?: () => void;
  onSend: (text: string, attachments: UiAttachment[], attempt: PromptAttempt) => Promise<void>;
  processPdf: ProcessPdf;
}

export function ChatComposer({ active, editable, connected, placeholder, modelLabel, thinkingLabel, onOpenModelSettings, onSend, processPdf }: ChatComposerProps) {
  const theme = useTheme();
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<UiAttachment[]>([]);
  // Keep the retry identity through transport changes, never through an edit or a new composer.
  const attempt = useRef<PromptAttempt>({});
  useLayoutEffect(() => { attempt.current = {}; }, [draft, attachments]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [operation, setOperation] = useState<'sending' | 'picking' | null>(null);
  const operationRef = useRef<typeof operation>(null);
  const generation = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const voice = useChatDictation(setDraft, setError, active);

  const voiceActive = voice.status !== 'idle';
  const hasContent = Boolean(draft.trim() || attachments.length);
  const showSend = !voiceActive && (hasContent || operation === 'sending');
  const canOperate = active && editable && connected && !operation;
  const canAttach = canOperate && !voiceActive;
  const canOpenModelSettings = canAttach && Boolean(onOpenModelSettings);
  const actionDisabled = showSend ? !canOperate
    : voiceActive ? voice.status !== 'listening'
      : !canOperate;

  const updateOperation = (next: typeof operation) => {
    operationRef.current = next;
    setOperation(next);
  };

  useLayoutEffect(() => () => { generation.current += 1; }, []);
  useEffect(() => {
    if (!active || !menuOpen) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      setMenuOpen(false);
      return true;
    });
    return () => subscription.remove();
  }, [active, menuOpen]);

  const handlePick = async (source: AttachmentSource) => {
    if (!canAttach || operationRef.current) return;
    const remaining = MAX_ATTACHMENTS - attachments.length;
    const countError = t('chat.attachmentCount', { n: MAX_ATTACHMENTS });
    setMenuOpen(false);
    if (!remaining) {
      setError(countError);
      return;
    }

    const currentGeneration = generation.current;
    const isCurrent = () => generation.current === currentGeneration;
    setError(null);
    updateOperation('picking');
    let files: PickedFile[] = [];
    try {
      files = await pickChatFiles(source, remaining);
      const next = [...attachments];
      let problem = files.length > remaining ? countError : null;
      for (const file of files.slice(0, remaining)) {
        if (!isCurrent()) break;
        try {
          const attachment = await readChatAttachment(file, (request) => {
            if (!isCurrent()) return Promise.reject(new Error('Conversation changed'));
            return processPdf(request);
          });
          if (!promptFitsRemote('', [...next, attachment])) throw new Error(t('chat.attachmentTotal'));
          next.push(attachment);
        } catch (err) {
          problem = err instanceof Error ? err.message : t('chat.attachmentReadError', { name: file.name });
        }
      }
      if (isCurrent()) {
        if (next.length !== attachments.length) setAttachments(next);
        setError(problem);
      }
    } catch (err) {
      if (isCurrent()) setError(err instanceof Error ? err.message : t('common.error'));
    } finally {
      await cleanPickedFiles(files);
      if (isCurrent()) updateOperation(null);
    }
  };

  const handleSend = async () => {
    if (!canOperate || operationRef.current || !hasContent) return;
    const text = draft.trim();
    if (!promptFitsRemote(text, attachments)) {
      setError(t('chat.attachmentTotal'));
      return;
    }
    const currentGeneration = generation.current;
    updateOperation('sending');
    setMenuOpen(false);
    setError(null);
    try {
      const sending = attempt.current;
      await onSend(text, attachments, sending);
      if (generation.current !== currentGeneration || sending !== attempt.current) return;
      setDraft('');
      setAttachments([]);
    } catch (err) {
      if (generation.current === currentGeneration) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (generation.current === currentGeneration) updateOperation(null);
    }
  };

  const toggleMenu = () => {
    Keyboard.dismiss();
    setMenuOpen((open) => !open);
  };

  const voicePlaceholder = voice.status === 'starting' ? t('chat.voiceStarting')
    : voice.status === 'finishing' ? t('chat.voiceProcessing') : t('chat.voiceListening');

  return (
    <View style={styles.wrap}>
      {error ? <Banner tone="danger" text={error} actionLabel={t('common.dismiss')} onPress={() => setError(null)} /> : null}
      <View style={[styles.composer, { backgroundColor: theme.surface, borderColor: theme.border }]}>
        {attachments.length ? (
          <ScrollView horizontal keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator={false}
            style={styles.attachments} contentContainerStyle={styles.attachmentRail}>
            {attachments.map((attachment, index) => (
              <View key={`${index}:${attachment.name}`} style={styles.attachmentItem}>
                <ChatAttachment attachment={attachment} onRemove={operation ? undefined : () => {
                  setAttachments((items) => items.filter((_, itemIndex) => itemIndex !== index));
                  setError(null);
                }} />
              </View>
            ))}
          </ScrollView>
        ) : null}
        <TextInput
          accessibilityLabel={t('chat.placeholder')}
          value={voiceActive ? voice.preview : draft}
          onChangeText={setDraft}
          onFocus={() => setMenuOpen(false)}
          editable={editable && operation !== 'sending' && !voiceActive}
          multiline
          placeholder={voiceActive ? voicePlaceholder : placeholder}
          placeholderTextColor={theme.textSubtle}
          style={[styles.input, { color: theme.text }]}
        />
        <View style={styles.actions}>
          {operation === 'picking' ? (
            <Text accessibilityLiveRegion="polite" style={[styles.activityLabel, { color: theme.textSubtle }]}>{t('chat.readingAttachments')}</Text>
          ) : (
            <View style={styles.modelControlSlot}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={[t('model.title'), modelLabel, thinkingLabel].filter(Boolean).join(', ')}
                accessibilityState={{ disabled: !canOpenModelSettings }}
                disabled={!canOpenModelSettings}
                onPress={() => {
                  if (operationRef.current) return;
                  Keyboard.dismiss();
                  setMenuOpen(false);
                  onOpenModelSettings?.();
                }}
                style={({ pressed }) => [styles.modelControl, { backgroundColor: theme.raised, opacity: pressed ? 0.7 : 1 }]}
              >
                <View style={styles.modelCopy}>
                  <Text style={[styles.modelLabel, { color: theme.text }]} numberOfLines={1}>{modelLabel}</Text>
                  {thinkingLabel ? <Text style={[styles.modelThinking, { color: theme.textSubtle }]} numberOfLines={1}>{thinkingLabel}</Text> : null}
                </View>
                {onOpenModelSettings ? <Feather name="chevron-down" size={15} color={theme.textSubtle} /> : null}
              </Pressable>
            </View>
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t(menuOpen && canAttach ? 'common.close' : 'chat.addAttachment')}
            accessibilityState={{ expanded: menuOpen && canAttach, disabled: !canAttach }}
            disabled={!canAttach}
            onPress={toggleMenu}
            style={({ pressed }) => [styles.roundButton, { backgroundColor: theme.raised, opacity: !canAttach ? 0.45 : pressed ? 0.7 : 1 }]}
          >
            <Feather name={menuOpen && canAttach ? 'x' : 'plus'} size={23} color={theme.text} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t(showSend ? 'chat.send' : voiceActive ? 'chat.voiceFinish' : 'chat.voiceInput')}
            accessibilityState={{ disabled: actionDisabled, busy: operation === 'sending' || voice.status === 'starting' || voice.status === 'finishing' }}
            disabled={actionDisabled}
            onPress={() => {
              if (operationRef.current) return;
              if (showSend) void handleSend();
              else if (voiceActive) voice.stop();
              else {
                setMenuOpen(false);
                void voice.start();
              }
            }}
            style={({ pressed }) => [styles.roundButton, {
              backgroundColor: showSend || voiceActive ? theme.brand : theme.raised,
              opacity: pressed ? 0.75 : actionDisabled && !voiceActive && operation !== 'sending' ? 0.45 : 1,
            }]}
          >
            {operation === 'sending' || voice.status === 'starting' || voice.status === 'finishing' ? (
              <ActivityIndicator size="small" color={theme.brandInk} />
            ) : (
              <Feather name={showSend ? 'arrow-up' : voiceActive ? 'square' : 'mic'} size={showSend ? 23 : 20}
                color={showSend || voiceActive ? theme.brandInk : theme.text} />
            )}
          </Pressable>
        </View>
      </View>
      {menuOpen && canAttach ? (
        <View style={styles.menu}>
          {ATTACHMENT_OPTIONS.map(({ source, icon, label }) => (
            <Pressable key={source} accessibilityRole="button" accessibilityLabel={t(label)} onPress={() => void handlePick(source)}
              style={({ pressed }) => [styles.menuOption, { backgroundColor: pressed ? theme.surfaceAlt : theme.surface }]}>
              <Feather name={icon} size={22} color={theme.text} />
              <Text style={[styles.menuLabel, { color: theme.text }]} numberOfLines={1}>{t(label)}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: space.sm },
  composer: { minHeight: 112, borderRadius: 28, borderWidth: 1, paddingTop: 9, paddingBottom: 8, gap: space.xs, justifyContent: 'space-between' },
  input: { minHeight: 46, maxHeight: 144, fontSize: font.body + 1, lineHeight: 23, paddingHorizontal: space.lg, paddingVertical: 7, textAlignVertical: 'top' },
  attachments: { flexGrow: 0 },
  attachmentRail: { gap: space.sm, paddingHorizontal: space.md },
  attachmentItem: { maxWidth: 215 },
  actions: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: space.sm, paddingHorizontal: space.sm },
  activityLabel: { flex: 1, paddingLeft: space.sm, fontSize: font.small },
  modelControlSlot: { flex: 1, alignItems: 'flex-start', minWidth: 0 },
  modelControl: { flexDirection: 'row', alignItems: 'center', maxWidth: '100%', minHeight: 44, borderRadius: 22, paddingHorizontal: space.md, gap: space.xs },
  modelCopy: { flexShrink: 1, minWidth: 0 },
  modelLabel: { fontSize: font.small, fontWeight: '600' },
  modelThinking: { fontSize: font.caption },
  roundButton: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  menu: { flexDirection: 'row', gap: space.sm, paddingTop: space.xs },
  menuOption: { flex: 1, minHeight: 78, alignItems: 'center', justifyContent: 'center', gap: space.sm, borderRadius: radius.lg },
  menuLabel: { fontSize: font.small, fontWeight: '600' },
});
