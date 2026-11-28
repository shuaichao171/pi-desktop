import React from 'react';
import Feather from '@expo/vector-icons/Feather';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import type { UiAttachment, UiQueuedAttachment } from '@pidesktop/shared';
import { t } from '../i18n';
import { font, radius, space, useTheme } from '../theme';

export function ChatAttachment({ attachment, onRemove }: { attachment: UiAttachment | UiQueuedAttachment; onRemove?: () => void }) {
  const theme = useTheme();
  return (
    <View style={[styles.card, { backgroundColor: theme.raised }]}>
      {attachment.kind === 'image' && 'data' in attachment ? (
        <Image
          source={{ uri: `data:${attachment.mimeType};base64,${attachment.data}` }}
          style={styles.thumbnail}
          resizeMode="cover"
        />
      ) : (
        <Feather name={attachment.kind === 'image' ? 'image' : 'file-text'} size={17} color={theme.textSubtle} />
      )}
      <Text style={[styles.name, { color: theme.text }]} numberOfLines={1}>{attachment.name}</Text>
      {onRemove ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t('chat.removeAttachment', { name: attachment.name })}
          onPress={onRemove} hitSlop={8} style={styles.remove}>
          <Feather name="x" size={16} color={theme.textSubtle} />
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: space.sm, padding: space.sm, borderRadius: radius.md, maxWidth: '100%' },
  thumbnail: { width: 36, height: 36, borderRadius: radius.sm },
  name: { fontSize: font.small, flexShrink: 1 },
  remove: { padding: space.xs },
});
