import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, BackHandler, StyleSheet, Text, View } from 'react-native';
import * as Linking from 'expo-linking';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { parseRemotePairingUrl } from '@pidesktop/shared/remoteAccess';
import type { RemoteSessionScope } from '@pidesktop/shared/remoteClient';
import { RemoteProvider, useRemote } from './src/runtime/remoteStore';
import { font, space, useTheme } from './src/theme';
import { t } from './src/i18n';
import { EnvironmentsScreen } from './src/screens/EnvironmentsScreen';
import { SessionsScreen } from './src/screens/SessionsScreen';
import { ChatScreen, type NewConversationDraft } from './src/screens/ChatScreen';
import { WorkspaceScreen } from './src/screens/WorkspaceScreen';
import { checkForAppUpdate, watchAppUpdateOnResume } from './src/runtime/appUpdate';

/** Pages pushed on top of the root: the conversation list, or the computers page before anything is paired. */
type Route = 'chat' | 'files' | 'hosts';

const DEFAULT_SESSION_SCOPE: RemoteSessionScope = { kind: 'all' };

function MobileShell() {
  const theme = useTheme();
  const { hydrated, environments, connection, pairHost } = useRemote();
  const [stack, setStack] = useState<Route[]>([]);
  const [sessionScope, setSessionScope] = useState<RemoteSessionScope>(DEFAULT_SESSION_SCOPE);
  const [newConversation, setNewConversation] = useState<NewConversationDraft | null>(null);

  // With nothing paired the computers page is the whole app; pairing swaps the root to the conversation list.
  const welcome = hydrated && environments.length === 0;
  useEffect(() => {
    if (welcome) setStack([]);
  }, [welcome]);

  useEffect(() => {
    setSessionScope(DEFAULT_SESSION_SCOPE);
  }, [connection.environmentId]);

  const push = useCallback((route: Route) => setStack((prev) => [...prev, route]), []);
  const pop = useCallback(() => setStack((prev) => prev.slice(0, -1)), []);
  const openChat = useCallback(() => {
    setNewConversation(null);
    setStack(['chat']);
  }, []);
  const openNewChat = useCallback((cwd?: string) => {
    setNewConversation({ cwd });
    setStack(['chat']);
  }, []);
  const finishNewChat = useCallback((draft: NewConversationDraft) => {
    setNewConversation((current) => current === draft ? null : current);
  }, []);

  // Android back walks the stack before leaving the app. Screens that show an inner page register their own
  // handler later, and later handlers run first.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (stack.length === 0) return false;
      pop();
      return true;
    });
    return () => sub.remove();
  }, [stack.length, pop]);

  // Support opening pidesktop://pair?... links directly into the app
  useEffect(() => {
    let cancelled = false;
    const handleUrl = (url: string | null) => {
      if (cancelled || !url) return;
      const parsed = parseRemotePairingUrl(url);
      if (!parsed) return;
      const target = parsed.label ? `${parsed.label}\n${parsed.endpointUrl}` : parsed.endpointUrl;
      Alert.alert(t('hosts.pairConfirmTitle'), t('hosts.pairConfirmBody', { name: target }), [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('hosts.pairConfirm'),
          onPress: () => {
            void pairHost({ pairingUrlOrAddress: url })
              .then(() => setStack([]))
              .catch((err) => Alert.alert(t('hosts.pairFailed'), err instanceof Error ? err.message : String(err)));
          },
        },
      ]);
    };
    void Linking.getInitialURL().then(handleUrl).catch(() => {});
    const sub = Linking.addEventListener('url', ({ url }) => handleUrl(url));
    return () => {
      cancelled = true;
      sub.remove();
    };
  }, [pairHost]);

  const top = stack[stack.length - 1];
  // The file browser is a child of chat. Keep that chat mounted underneath it
  // so returning does not discard its composer draft, attachments or settings.
  const showChat = hydrated && !welcome && stack.includes('chat');
  let page: React.ReactNode = null;
  if (!hydrated) {
    page = null;
  } else if (welcome) {
    page = <EnvironmentsScreen onPaired={() => setStack([])} />;
  } else if (top === 'chat') {
    page = null;
  } else if (top === 'files') {
    page = <WorkspaceScreen onBack={pop} />;
  } else if (top === 'hosts') {
    page = <EnvironmentsScreen onBack={pop} onPaired={() => setStack([])} />;
  } else {
    page = (
      <SessionsScreen
        scope={sessionScope}
        onSelectScope={setSessionScope}
        onOpenChat={openChat}
        onNewChat={openNewChat}
        onOpenHosts={() => push('hosts')}
      />
    );
  }

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      <StatusBar style={theme.dark ? 'light' : 'dark'} backgroundColor={theme.bg} />
      {connection.phase === 'connecting' || connection.phase === 'reconnecting' ? (
        <View accessibilityLiveRegion="polite" style={[styles.connection, { backgroundColor: theme.brandSoft }]}>
          <ActivityIndicator size="small" color={theme.brand} />
          <Text style={[styles.connectionText, { color: theme.textSubtle }]}>{t('conn.connecting')}</Text>
        </View>
      ) : null}
      <View style={styles.content}>
        {showChat ? <View style={top === 'chat' ? styles.content : styles.hidden}>
          <ChatScreen active={top === 'chat'} onBack={pop} onOpenFiles={() => push('files')} newConversation={newConversation} onFirstPromptSent={finishNewChat} />
        </View> : null}
        {page}
      </View>
    </SafeAreaView>
  );
}

export default function App() {
  // Android release builds check GitHub Releases quietly; the header pill is the only notice.
  useEffect(() => {
    void checkForAppUpdate();
    const subscription = watchAppUpdateOnResume();
    return () => subscription.remove();
  }, []);

  return (
    <SafeAreaProvider>
      <RemoteProvider>
        <MobileShell />
      </RemoteProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { flex: 1 },
  hidden: { display: 'none' },
  connection: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: space.sm,
    paddingVertical: space.xs,
  },
  connectionText: { fontSize: font.small },
});
