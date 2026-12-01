import React, { memo, useEffect, useMemo, useRef } from 'react';
import { Animated, Easing, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { RemoteSessionScope, RemoteSessionStateSummary } from '@pidesktop/shared/remoteClient';
import { font, radius, space, useTheme } from '../theme';
import { t } from '../i18n';

export type ProjectDrawerIconKind = 'all' | 'project' | 'unassigned';

export interface ProjectDrawerItem {
  readonly key: string;
  readonly scope: RemoteSessionScope;
  readonly label: string;
  readonly icon: ProjectDrawerIconKind;
  readonly states: RemoteSessionStateSummary;
  readonly separated?: boolean;
}

const DrawerIcon = memo(function DrawerIcon({ kind, color }: { readonly kind: ProjectDrawerIconKind; readonly color: string }) {
  if (kind === 'all') {
    return (
      <View style={styles.iconBox} accessible={false}>
        <View style={[styles.chatBubble, { borderColor: color }]}>
          <View style={[styles.chatLineLong, { backgroundColor: color }]} />
          <View style={[styles.chatLineShort, { backgroundColor: color }]} />
        </View>
      </View>
    );
  }
  if (kind === 'project') {
    return (
      <View style={styles.iconBox} accessible={false}>
        <View style={[styles.folderTab, { borderColor: color }]} />
        <View style={[styles.folderBody, { borderColor: color }]} />
      </View>
    );
  }
  return (
    <View style={styles.iconBox} accessible={false}>
      <View style={[styles.trayOuter, { borderColor: color }]}>
        <View style={[styles.trayShelf, { backgroundColor: color }]} />
      </View>
    </View>
  );
});

interface ProjectDrawerProps {
  readonly rendered: boolean;
  readonly open: boolean;
  readonly width: number;
  readonly translateX: Animated.Value;
  readonly hostLabel?: string;
  readonly items: readonly ProjectDrawerItem[];
  readonly selectedKey: string;
  readonly hasProjects: boolean;
  readonly onSelect: (scope: RemoteSessionScope) => void;
  readonly onClose: () => void;
}

function summarizeAccessibilityState(states: RemoteSessionStateSummary): string {
  const parts: string[] = [];
  if (states.waiting > 0) parts.push(`${t('phase.waiting')} ${states.waiting}`);
  if (states.subagents > 0) parts.push(`${t('phase.subagents')} ${states.subagents}`);
  if (states.running > 0) parts.push(`${t('phase.running')} ${states.running}`);
  if (states.failed > 0) parts.push(`${t('phase.failed')} ${states.failed}`);
  if (states.unread > 0) parts.push(`${t('phase.unread')} ${states.unread}`);
  return parts.join(' · ');
}

const DrawerStateIndicators = memo(function DrawerStateIndicators({
  states,
  pulseOpacity,
  spinRotate,
}: {
  readonly states: RemoteSessionStateSummary;
  readonly pulseOpacity: Animated.Value;
  readonly spinRotate: Animated.AnimatedInterpolation<string>;
}) {
  const theme = useTheme();
  const hasAny =
    states.waiting > 0 ||
    states.subagents > 0 ||
    states.running > 0 ||
    states.failed > 0 ||
    states.unread > 0;
  if (!hasAny) return null;

  return (
    <View style={styles.stateDots} accessible={false}>
      {states.waiting > 0 ? (
        <Animated.View style={[styles.dot, { backgroundColor: theme.brand, opacity: pulseOpacity }]} />
      ) : null}
      {states.subagents > 0 ? (
        <Animated.View
          style={[
            styles.ringDot,
            {
              borderColor: theme.subagent,
              borderTopColor: 'transparent',
              borderBottomColor: 'transparent',
              transform: [{ rotate: spinRotate }],
            },
          ]}
        />
      ) : null}
      {states.running > 0 ? <View style={[styles.dot, { backgroundColor: theme.warning }]} /> : null}
      {states.failed > 0 ? <View style={[styles.dot, { backgroundColor: theme.danger }]} /> : null}
      {states.unread > 0 ? <View style={[styles.dot, { backgroundColor: theme.unread }]} /> : null}
    </View>
  );
});

const DrawerRow = memo(function DrawerRow({
  item,
  selected,
  pulseOpacity,
  spinRotate,
  onSelect,
}: {
  readonly item: ProjectDrawerItem;
  readonly selected: boolean;
  readonly pulseOpacity: Animated.Value;
  readonly spinRotate: Animated.AnimatedInterpolation<string>;
  readonly onSelect: (scope: RemoteSessionScope) => void;
}) {
  const theme = useTheme();
  const stateLabel = summarizeAccessibilityState(item.states);
  const accessibilityLabel = stateLabel ? `${item.label}, ${stateLabel}` : item.label;

  return (
    <>
      {item.separated ? <View style={[styles.divider, { backgroundColor: theme.border }]} /> : null}
      <Pressable
        onPress={() => onSelect(item.scope)}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ selected }}
        style={({ pressed }) => [
          styles.item,
          {
            backgroundColor: selected ? theme.brandSoft : pressed ? theme.surface : 'transparent',
          },
        ]}
      >
        {selected ? <View style={[styles.activeBar, { backgroundColor: theme.brand }]} /> : null}
        <DrawerIcon kind={item.icon} color={selected ? theme.brand : theme.textSubtle} />
        <Text
          style={[
            styles.itemLabel,
            { color: selected ? theme.brand : theme.text, fontWeight: selected ? '600' : '400' },
          ]}
          numberOfLines={1}
        >
          {item.label}
        </Text>
        <DrawerStateIndicators states={item.states} pulseOpacity={pulseOpacity} spinRotate={spinRotate} />
      </Pressable>
    </>
  );
});

export function ProjectDrawer({
  rendered,
  open,
  width,
  translateX,
  hostLabel,
  items,
  selectedKey,
  hasProjects,
  onSelect,
  onClose,
}: ProjectDrawerProps) {
  const theme = useTheme();
  const pulseOpacity = useRef(new Animated.Value(1)).current;
  const spinProgress = useRef(new Animated.Value(0)).current;
  const spinRotate = useMemo(
    () => spinProgress.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }),
    [spinProgress],
  );

  const hasPulsingIndicator = useMemo(
    () => items.some((item) => item.states.waiting > 0),
    [items],
  );
  const hasSubagentIndicator = useMemo(
    () => items.some((item) => item.states.subagents > 0),
    [items],
  );

  useEffect(() => {
    if (!rendered || !hasPulsingIndicator) {
      pulseOpacity.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseOpacity, {
          toValue: 0.35,
          duration: 800,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(pulseOpacity, {
          toValue: 1,
          duration: 800,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [rendered, hasPulsingIndicator, pulseOpacity]);

  useEffect(() => {
    if (!rendered || !hasSubagentIndicator) {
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
  }, [rendered, hasSubagentIndicator, spinProgress]);

  if (!rendered || width <= 0) return null;

  const safeWidth = Math.max(1, width);
  const backdropOpacity = translateX.interpolate({
    inputRange: [-safeWidth, 0],
    outputRange: [0, 1],
    extrapolate: 'clamp',
  });

  return (
    <View
      style={styles.overlay}
      pointerEvents={open ? 'auto' : 'none'}
      accessibilityViewIsModal={open}
      importantForAccessibility={open ? 'yes' : 'no-hide-descendants'}
    >
      <Animated.View
        style={[
          styles.backdrop,
          {
            opacity: backdropOpacity,
            backgroundColor: theme.dark ? 'rgba(0, 0, 0, 0.56)' : 'rgba(15, 23, 42, 0.36)',
          },
        ]}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t('common.close')}
        />
      </Animated.View>

      <Animated.View
        style={[
          styles.panel,
          {
            width,
            backgroundColor: theme.bg,
            borderRightColor: theme.border,
            transform: [{ translateX }],
          },
        ]}
      >
        <View style={[styles.header, { borderBottomColor: theme.border }]}>
          <Text style={[styles.headerTitle, { color: theme.text }]} numberOfLines={1}>
            {t('drawer.projects')}
          </Text>
          {hostLabel ? (
            <Text style={[styles.headerSubtitle, { color: theme.textMuted }]} numberOfLines={1}>
              {hostLabel}
            </Text>
          ) : null}
        </View>

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {items.map((item, index) => (
            <React.Fragment key={item.key}>
              <DrawerRow
                item={item}
                selected={item.key === selectedKey}
                pulseOpacity={pulseOpacity}
                spinRotate={spinRotate}
                onSelect={onSelect}
              />
              {index === 0 && !hasProjects ? (
                <>
                  <View style={[styles.divider, { backgroundColor: theme.border }]} />
                  <Text style={[styles.emptyHint, { color: theme.textMuted }]}>{t('drawer.noProjects')}</Text>
                </>
              ) : null}
            </React.Fragment>
          ))}
        </ScrollView>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 30,
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
  },
  panel: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    borderRightWidth: StyleSheet.hairlineWidth,
    elevation: 12,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 12,
    shadowOffset: { width: 4, height: 0 },
  },
  header: {
    minHeight: 56,
    justifyContent: 'center',
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: {
    fontSize: font.heading,
    fontWeight: '700',
  },
  headerSubtitle: {
    fontSize: font.caption,
    marginTop: 2,
  },
  scroll: {
    flex: 1,
  },
  listContent: {
    paddingVertical: space.sm,
    paddingBottom: space.xl,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: space.xs,
    marginHorizontal: space.md,
  },
  item: {
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 44,
    marginHorizontal: space.sm,
    marginVertical: 1,
    paddingHorizontal: space.md,
    paddingVertical: 10,
    borderRadius: radius.md,
  },
  activeBar: {
    position: 'absolute',
    left: 0,
    top: 10,
    bottom: 10,
    width: 3,
    borderTopRightRadius: 2,
    borderBottomRightRadius: 2,
  },
  iconBox: {
    width: 18,
    height: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chatBubble: {
    width: 15,
    height: 12,
    borderWidth: 1.5,
    borderRadius: 3,
    paddingHorizontal: 2.5,
    justifyContent: 'center',
    gap: 2,
  },
  chatLineLong: {
    width: 7,
    height: 1.5,
    borderRadius: 0.75,
  },
  chatLineShort: {
    width: 4.5,
    height: 1.5,
    borderRadius: 0.75,
  },
  folderTab: {
    width: 6,
    height: 2.5,
    alignSelf: 'flex-start',
    marginLeft: 1.5,
    marginBottom: -1,
    borderTopWidth: 1.5,
    borderLeftWidth: 1.5,
    borderRightWidth: 1.5,
    borderTopLeftRadius: 1.5,
    borderTopRightRadius: 1.5,
  },
  folderBody: {
    width: 15,
    height: 10,
    borderWidth: 1.5,
    borderRadius: 2,
  },
  trayOuter: {
    width: 15,
    height: 12,
    borderWidth: 1.5,
    borderRadius: 2.5,
    justifyContent: 'flex-end',
    paddingBottom: 2.5,
    paddingHorizontal: 2,
  },
  trayShelf: {
    height: 1.5,
    borderRadius: 0.75,
  },
  itemLabel: {
    flex: 1,
    fontSize: font.body,
  },
  stateDots: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flexShrink: 0,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  ringDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.75,
    backgroundColor: 'transparent',
  },
  emptyHint: {
    fontSize: font.small,
    paddingHorizontal: space.lg,
    paddingTop: space.md,
  },
});
