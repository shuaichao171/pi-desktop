import React, { useLayoutEffect, useRef, useState } from 'react';
import Feather from '@expo/vector-icons/Feather';
import { ActivityIndicator, Image, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { UiAttachment, UiQueuedAttachment } from '@pidesktop/shared';
import { t } from '../i18n';
import { font, radius, space, useTheme } from '../theme';

export function ChatAttachment({ attachment, onRemove, loadAttachment }: {
  attachment: UiAttachment | UiQueuedAttachment;
  onRemove?: () => void;
  loadAttachment?: (signal: AbortSignal) => Promise<UiAttachment>;
}) {
  const theme = useTheme();
  const [visible, setVisible] = useState(false);
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<UiAttachment | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const inline = attachment.kind === 'image' ? 'data' in attachment : 'text' in attachment;
  const inlineContent = attachment.kind === 'image' && 'data' in attachment ? attachment.data
    : attachment.kind === 'text' && 'text' in attachment ? attachment.text : undefined;
  const referenceIndex = 'index' in attachment ? attachment.index : undefined;
  const referenceSize = 'size' in attachment ? attachment.size : undefined;
  const canPreview = inline || Boolean(loadAttachment);

  // Snapshot updates can reuse an array index for a different attachment.
  // Compare stable content fields, so an equivalent refreshed snapshot leaves
  // an open preview alone while a replacement never inherits its old payload.
  useLayoutEffect(() => {
    requestRef.current?.abort();
    requestRef.current = null;
    setVisible(false);
    setLoading(false);
    setPreview(null);
    setError(null);
    return () => { requestRef.current?.abort(); };
  }, [attachment.kind, attachment.name, attachment.mimeType, inlineContent, referenceIndex, referenceSize]);

  const close = () => {
    requestRef.current?.abort();
    requestRef.current = null;
    setVisible(false);
    setLoading(false);
    setPreview(null); // Original downloads live only while the preview is open.
    setError(null);
  };

  const open = async () => {
    if (!canPreview || loading) return;
    requestRef.current?.abort();
    const request = new AbortController();
    requestRef.current = request;
    setVisible(true);
    setError(null);
    setLoading(true);
    setPreview(null);
    try {
      const value = inline ? attachment as UiAttachment : await loadAttachment!(request.signal);
      if (request.signal.aborted || requestRef.current !== request) return;
      setPreview(value);
    } catch (cause) {
      if (request.signal.aborted || requestRef.current !== request) return;
      setError(cause instanceof Error ? cause.message : t('chat.attachmentPreviewError'));
    } finally {
      if (requestRef.current === request && !request.signal.aborted) setLoading(false);
    }
  };

  return (
    <>
    <View style={[styles.card, { backgroundColor: theme.raised }]}>
      <Pressable accessibilityRole={canPreview ? 'button' : undefined}
        accessibilityLabel={canPreview ? `${t('chat.viewAttachment')} ${attachment.name}` : attachment.name}
        disabled={!canPreview} onPress={() => void open()} style={styles.content}>
      {attachment.kind === 'image' && 'data' in attachment ? (
        <Image
          source={{ uri: `data:${attachment.mimeType};base64,${attachment.data}` }}
          style={styles.thumbnail}
          resizeMode="cover"
        />
      ) : (
        <Feather name={attachment.kind === 'image' ? 'image' : 'file-text'} size={17} color={theme.textSubtle} />
      )}
      <View style={styles.copy}>
        <Text style={[styles.name, { color: theme.text }]} numberOfLines={1}>{attachment.name}</Text>
        {canPreview ? <Text style={[styles.hint, { color: theme.textSubtle }]}>{t('chat.viewAttachment')}</Text> : null}
      </View>
      </Pressable>
      {onRemove ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t('chat.removeAttachment', { name: attachment.name })}
          onPress={onRemove} hitSlop={8} style={styles.remove}>
          <Feather name="x" size={16} color={theme.textSubtle} />
        </Pressable>
      ) : null}
    </View>
    <Modal visible={visible} animationType="fade" onRequestClose={close}>
      <SafeAreaView style={[styles.preview, { backgroundColor: theme.bg }]}>
        <View style={[styles.previewHeader, { borderBottomColor: theme.border }]}>
          <Text style={[styles.previewTitle, { color: theme.text }]} numberOfLines={2}>{attachment.name}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel={t('common.close')} onPress={close} hitSlop={10}>
            <Feather name="x" size={23} color={theme.text} />
          </Pressable>
        </View>
        {loading ? (
          <View style={styles.previewStatus}>
            <ActivityIndicator size="large" color={theme.brand} />
            <Text style={{ color: theme.textSubtle }}>{t('chat.loadingAttachment')}</Text>
          </View>
        ) : error ? (
          <View style={styles.previewStatus}>
            <Text style={[styles.previewError, { color: theme.danger }]}>{error}</Text>
            <Pressable accessibilityRole="button" onPress={() => void open()} style={[styles.retry, { backgroundColor: theme.surface }]}>
              <Text style={{ color: theme.brand }}>{t('chat.retryAttachment')}</Text>
            </Pressable>
          </View>
        ) : preview?.kind === 'image' ? (
          <Image source={{ uri: `data:${preview.mimeType};base64,${preview.data}` }} style={styles.previewImage}
            resizeMode="contain" onError={() => setError(t('chat.attachmentPreviewError'))} />
        ) : preview?.kind === 'text' ? (
          <ScrollView style={styles.preview} contentContainerStyle={styles.previewTextContent}>
            <Text selectable style={[styles.previewText, { color: theme.text }]}>{preview.text}</Text>
          </ScrollView>
        ) : null}
      </SafeAreaView>
    </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  card: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: space.sm, padding: space.sm, borderRadius: radius.md, maxWidth: '100%' },
  content: { flexDirection: 'row', alignItems: 'center', gap: space.sm, flexShrink: 1 },
  copy: { flexShrink: 1, gap: 2 },
  thumbnail: { width: 36, height: 36, borderRadius: radius.sm },
  name: { fontSize: font.small, flexShrink: 1 },
  hint: { fontSize: font.small },
  remove: { padding: space.xs },
  preview: { flex: 1 },
  previewHeader: { flexDirection: 'row', alignItems: 'center', gap: space.md, padding: space.md, borderBottomWidth: StyleSheet.hairlineWidth },
  previewTitle: { flex: 1, fontSize: font.body, fontWeight: '600' },
  previewStatus: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: space.md, padding: space.xl },
  previewError: { textAlign: 'center', fontSize: font.body },
  retry: { paddingHorizontal: space.lg, paddingVertical: space.sm, borderRadius: radius.md },
  previewImage: { flex: 1, width: '100%' },
  previewTextContent: { padding: space.md },
  previewText: { fontSize: font.body, lineHeight: 24 },
});
