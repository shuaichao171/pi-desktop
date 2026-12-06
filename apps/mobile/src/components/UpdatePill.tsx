import React from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text } from 'react-native';
import { font, radius, space, useTheme } from '../theme';
import { t } from '../i18n';
import { downloadPercent } from '../runtime/appUpdateModel';
import { downloadAppUpdate, installAppUpdate, retryAppUpdate, useAppUpdate } from '../runtime/appUpdate';
import { StatusDot } from './ui';

/**
 * Header pill that is the whole update notice: it appears only once a newer release is confirmed and never
 * interrupts with a dialog. A tap downloads the APK (progress on the pill); the next tap hands it to the
 * system installer.
 */
export function UpdatePill() {
  const theme = useTheme();
  const update = useAppUpdate();
  if (update.phase === 'idle') return null;

  let label: string;
  let onPress: () => void;
  let color = theme.brand;
  switch (update.phase) {
    case 'available':
      label = t('update.available', { version: update.version });
      onPress = () => void downloadAppUpdate();
      break;
    case 'downloading': {
      const percent = downloadPercent(update.received, update.total);
      label = percent === null ? t('update.downloading') : t('update.downloadingPercent', { percent });
      onPress = () => {};
      break;
    }
    case 'ready':
      label = t('update.install');
      onPress = () => void installAppUpdate();
      break;
    default:
      label = t('update.failed');
      color = theme.warning;
      onPress = () => void retryAppUpdate();
  }
  const busy = update.phase === 'downloading';
  return (
    <Pressable
      onPress={onPress}
      disabled={busy}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={t('update.hint')}
      style={({ pressed }) => [
        styles.pill,
        { backgroundColor: update.phase === 'failed' ? theme.warningSoft : theme.brandSoft, opacity: busy ? 0.75 : pressed ? 0.7 : 1 },
      ]}
    >
      {busy ? <ActivityIndicator size="small" color={color} /> : <StatusDot color={color} />}
      <Text style={[styles.label, { color }]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: space.md,
    paddingVertical: 6,
    borderRadius: radius.pill,
    maxWidth: 150,
  },
  label: { fontSize: font.small, fontWeight: '600' },
});
