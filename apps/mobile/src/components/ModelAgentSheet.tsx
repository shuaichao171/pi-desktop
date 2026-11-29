import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  PI_AGENT_ID,
  agentCapabilities,
  type UiAgentDescriptor,
  type UiAgentStatus,
  type UiModelSummary,
  type UiThinkingLevel,
} from '@pidesktop/shared';
import { font, radius, space, useTheme } from '../theme';
import { t, thinkingLabel } from '../i18n';
import { Banner, Chip, SectionLabel, TextAction, TextField } from './ui';

interface ModelAgentSheetProps {
  visible: boolean;
  onClose: () => void;
  agent?: UiAgentDescriptor | null;
  agentLocked: boolean;
  currentAgentId: string;
  currentProvider: string;
  currentModelId: string;
  currentThinking?: UiThinkingLevel;
  availableThinking: readonly UiThinkingLevel[];
  models: readonly UiModelSummary[];
  agents: readonly UiAgentStatus[];
  onSelectAgent: (agentId: string) => Promise<void>;
  onSelectModel: (provider: string, id: string) => Promise<void>;
  onSelectThinking: (level: UiThinkingLevel) => Promise<void>;
  onSelectAgentOption: (optionId: string, value: string) => Promise<void>;
}

function ModelRow({
  title,
  detail,
  selected,
  disabled,
  onPress,
}: {
  title: string;
  detail?: string;
  selected: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.modelRow,
        { backgroundColor: pressed ? theme.surface : selected ? theme.brandSoft : 'transparent', opacity: disabled && !selected ? 0.6 : 1 },
      ]}
    >
      <View style={styles.modelCopy}>
        <Text style={{ color: theme.text, fontSize: font.body, fontWeight: selected ? '600' : '400' }} numberOfLines={1}>
          {title}
        </Text>
        {detail ? (
          <Text style={{ color: theme.textMuted, fontSize: font.caption }} numberOfLines={1}>
            {detail}
          </Text>
        ) : null}
      </View>
      {selected ? <Text style={[styles.check, { color: theme.brand }]}>✓</Text> : null}
    </Pressable>
  );
}

export function ModelAgentSheet(props: ModelAgentSheetProps) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const scrollRef = useRef<ScrollView>(null);

  useEffect(() => {
    if (props.visible) {
      setError(null);
      setQuery('');
    }
  }, [props.visible]);

  const isAcp = props.agent?.kind === 'acp';
  const caps = agentCapabilities(props.agent);
  const showThinkingLevels = caps.thinkingLevels && props.availableThinking.length > 1;
  const acpModels = props.agent?.models ?? [];
  const acpOptions = props.agent?.options ?? [];
  const activeAcpModelId = props.agent?.currentModelId || props.currentModelId;
  const readyAgents = props.agents.filter((a) => a.enabled && a.readiness === 'ready');

  // The current model sits on top with its check mark; the rest are grouped under their provider.
  const piModels = useMemo(() => {
    const empty = { current: null as UiModelSummary | null, groups: [] as [string, UiModelSummary[]][], count: 0 };
    if (isAcp) return empty;
    const q = query.trim().toLowerCase();
    const matches = props.models.filter((m) => !q || `${m.provider} ${m.id} ${m.name}`.toLowerCase().includes(q));
    const current = matches.find((m) => m.provider === props.currentProvider && m.id === props.currentModelId) ?? null;
    const groups = new Map<string, UiModelSummary[]>();
    for (const model of matches) {
      if (model === current) continue;
      const list = groups.get(model.provider);
      if (list) list.push(model);
      else groups.set(model.provider, [model]);
    }
    return { current, groups: [...groups.entries()], count: matches.length };
  }, [isAcp, props.models, props.currentProvider, props.currentModelId, query]);
  const currentAgentName =
    props.currentAgentId === PI_AGENT_ID
      ? t('model.builtin')
      : (props.agent?.displayName ?? props.agents.find((a) => a.id === props.currentAgentId)?.displayName ?? props.currentAgentId);

  const filteredAcpModels = useMemo(() => {
    if (!isAcp) return [];
    const q = query.trim().toLowerCase();
    return acpModels.filter((m) => !q || `${m.id} ${m.name} ${m.description ?? ''}`.toLowerCase().includes(q));
  }, [isAcp, acpModels, query]);

  const runUpdate = async (work: () => Promise<void>, closeAfter = false) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await work();
      if (closeAfter) props.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const close = () => {
    if (!busyRef.current) props.onClose();
  };

  const selectModel = (provider: string, id: string) => runUpdate(async () => {
    await props.onSelectModel(provider, id);
    Keyboard.dismiss();
    setQuery('');
    scrollRef.current?.scrollTo({ y: 0 });
  });

  return (
    <Modal visible={props.visible} animationType="slide" transparent onRequestClose={close}>
      <View style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={close} accessibilityLabel={t('common.close')} disabled={busy} />
        <View style={[styles.sheet, { backgroundColor: theme.bg, paddingBottom: insets.bottom }]}>
          <View style={[styles.handle, { backgroundColor: theme.border }]} />
          <View style={styles.titleRow}>
            <Text style={[styles.title, { color: theme.text }]}>{t('model.title')}</Text>
            <TextAction label={t('common.done')} onPress={close} disabled={busy} />
          </View>

          {error ? <Banner tone="danger" text={error} actionLabel={t('common.dismiss')} onPress={() => setError(null)} /> : null}

          <ScrollView ref={scrollRef} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            {(readyAgents.length > 0 || props.currentAgentId !== PI_AGENT_ID) && props.agentLocked ? (
              <>
                <SectionLabel>{t('model.agent')}</SectionLabel>
                <Text style={[styles.lockedAgent, { color: theme.text }]} numberOfLines={1}>
                  {currentAgentName}
                  <Text style={{ color: theme.textMuted }}>{`  ·  ${t('model.agentLocked')}`}</Text>
                </Text>
              </>
            ) : readyAgents.length > 0 || props.currentAgentId !== PI_AGENT_ID ? (
              <>
                <SectionLabel>{t('model.agent')}</SectionLabel>
                <View style={styles.chipWrap}>
                  <Chip
                    label={t('model.builtin')}
                    selected={props.currentAgentId === PI_AGENT_ID}
                    disabled={busy || props.currentAgentId === PI_AGENT_ID}
                    onPress={() => void runUpdate(() => props.onSelectAgent(PI_AGENT_ID), true)}
                  />
                  {readyAgents.map((agent) => {
                    const selected = props.currentAgentId === agent.id;
                    return (
                      <Chip
                        key={agent.id}
                        label={agent.displayName}
                        selected={selected}
                        disabled={busy || selected}
                        onPress={() => void runUpdate(() => props.onSelectAgent(agent.id), true)}
                      />
                    );
                  })}
                </View>
              </>
            ) : null}

            {showThinkingLevels ? (
              <>
                <SectionLabel>{t('model.thinking')}</SectionLabel>
                <View style={styles.chipWrap}>
                  {props.availableThinking.map((level) => (
                    <Chip
                      key={level}
                      label={thinkingLabel(level)}
                      selected={level === props.currentThinking}
                      disabled={busy}
                      onPress={() => void runUpdate(() => props.onSelectThinking(level))}
                    />
                  ))}
                </View>
              </>
            ) : null}

            {isAcp
              ? acpOptions.map((option) => (
                  <View key={option.id}>
                    <SectionLabel>{option.name}</SectionLabel>
                    {option.description ? <Text style={[styles.note, { color: theme.textMuted }]}>{option.description}</Text> : null}
                    <View style={styles.chipWrap}>
                      {option.values.map((choice) => (
                        <Chip
                          key={choice.value}
                          label={choice.name}
                          selected={choice.value === option.currentValue}
                          disabled={busy}
                          onPress={() => void runUpdate(() => props.onSelectAgentOption(option.id, choice.value))}
                        />
                      ))}
                    </View>
                  </View>
                ))
              : null}

            <SectionLabel>{t('model.model')}</SectionLabel>
            {!isAcp || acpModels.length > 0 ? (
              <View style={styles.searchWrap}>
                <TextField value={query} onChangeText={setQuery} placeholder={t('model.search')} />
              </View>
            ) : null}

            {isAcp ? (
              acpModels.length === 0 ? (
                <Text style={[styles.note, { color: theme.textMuted }]}>
                  {t('model.noAgentModels', { name: props.agent?.displayName ?? 'Agent' })}
                </Text>
              ) : filteredAcpModels.length === 0 ? (
                <Text style={[styles.note, { color: theme.textMuted }]}>{t('model.noMatch')}</Text>
              ) : (
                filteredAcpModels.map((model) => (
                  <ModelRow
                    key={model.id}
                    title={model.name || model.id}
                    detail={model.description ? `${model.id} · ${model.description}` : model.id}
                    selected={model.id === activeAcpModelId}
                    disabled={busy}
                    onPress={() => void selectModel(`acp:${props.currentAgentId}`, model.id)}
                  />
                ))
              )
            ) : piModels.count === 0 ? (
              <Text style={[styles.note, { color: theme.textMuted }]}>{t(props.models.length ? 'model.noMatch' : 'model.noModels')}</Text>
            ) : (
              <>
                {piModels.current ? (
                  <ModelRow
                    title={piModels.current.name || piModels.current.id}
                    detail={piModels.current.provider}
                    selected
                    disabled={busy}
                    onPress={() => void selectModel(piModels.current!.provider, piModels.current!.id)}
                  />
                ) : null}
                {piModels.groups.map(([provider, list]) => (
                  <View key={provider}>
                    <Text style={[styles.groupLabel, { color: theme.textMuted }]}>{provider}</Text>
                    {list.map((model) => (
                      <ModelRow
                        key={model.id}
                        title={model.name || model.id}
                        selected={false}
                        disabled={busy}
                        onPress={() => void selectModel(model.provider, model.id)}
                      />
                    ))}
                  </View>
                ))}
              </>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: { maxHeight: '82%', borderTopLeftRadius: 20, borderTopRightRadius: 20 },
  handle: { alignSelf: 'center', width: 36, height: 4, borderRadius: 2, marginTop: space.sm },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: space.lg,
    paddingTop: space.md,
    paddingBottom: space.xs,
  },
  title: { fontSize: font.heading, fontWeight: '700' },
  content: { paddingBottom: space.lg },
  note: { fontSize: font.caption, lineHeight: 17, paddingHorizontal: space.lg, paddingBottom: space.sm },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, paddingHorizontal: space.lg },
  searchWrap: { paddingHorizontal: space.lg, paddingBottom: space.xs },
  lockedAgent: { fontSize: font.body, paddingHorizontal: space.lg },
  groupLabel: { fontSize: font.caption, fontWeight: '600', paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: 2 },
  modelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: space.sm,
    paddingHorizontal: space.sm,
    paddingVertical: 11,
    borderRadius: radius.md,
    gap: space.md,
  },
  modelCopy: { flex: 1, gap: 1 },
  check: { fontSize: font.heading, fontWeight: '700' },
});
