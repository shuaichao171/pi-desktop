import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const uiRequire = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const desktopRequire = createRequire(new URL('../packages/desktop/package.json', import.meta.url));

test('RemoteAccessPanel renders cleanly and is indexed by Settings search (zh-CN + en-US)', async () => {
  const { createServer } = await import(pathToFileURL(desktopRequire.resolve('vite')).href);
  const { createElement } = await import(pathToFileURL(uiRequire.resolve('react')).href);
  const { renderToStaticMarkup } = await import(pathToFileURL(uiRequire.resolve('react-dom/server')).href);

  const server = await createServer({
    root: fileURLToPath(new URL('../packages/ui', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  });
  try {
    const { RemoteAccessPanel } = await server.ssrLoadModule('/src/components/RemoteAccessPanel.tsx');
    const { searchSettings } = await server.ssrLoadModule('/src/settingsSearch.ts');
    const { translate } = await server.ssrLoadModule('/src/i18n.ts');

    const html = renderToStaticMarkup(createElement(RemoteAccessPanel));
    assert.ok(html.includes('data-setting="remote-access"'));
    assert.ok(html.includes(translate('settings.remote.title')));
    assert.ok(html.includes('data-setting="remote-directory"'));
    assert.ok(html.includes(translate('settings.remote.directoryTitle')));
    assert.ok(html.includes(translate('settings.remote.directoryTrafficHint')));
    assert.equal(html.includes('data-setting="remote-relay"'), false, 'WSS controls are hidden in the default directory mode');
    assert.equal(html.includes('data-setting="remote-webrtc"'), false, 'WebRTC controls require an explicit legacy config');
    // Directory mode still offers the way back to the legacy carriers; the legacy hint only appears once switched.
    assert.ok(html.includes('data-action="remote-use-legacy"') && html.includes(translate('settings.remote.useLegacyMode')), 'directory mode exposes the switch back to legacy routes');
    assert.equal(html.includes('data-role="legacy-switch-hint"'), false, 'the legacy-mode hint is not shown in directory mode');
    assert.ok(html.includes(translate('settings.remote.tailscaleTitle')));
    assert.ok(html.includes(translate('settings.remote.cloudflareTitle')));
    assert.ok(html.includes(translate('settings.remote.generateQr')));

    const zhHits = searchSettings('远程访问', (k) => translate(k, undefined, 'zh-CN'), ['general', 'remote', 'debug'], {
      paiMode: false,
      windows: true,
      desktopSettings: true,
    });
    assert.equal(zhHits.some((r) => r.page === 'remote'), true);

    const enHits = searchSettings('Cloudflare', (k) => translate(k, undefined, 'en-US'), ['general', 'remote', 'debug'], {
      paiMode: false,
      windows: true,
      desktopSettings: true,
    });
    assert.equal(enHits.some((r) => r.page === 'remote'), true);
    for (const locale of ['zh-CN', 'en-US']) {
      for (const key of ['directoryTitle', 'directoryDescription', 'directoryUrl', 'directoryToken', 'directoryTokenSaved',
        'directoryClearToken', 'directoryTrafficHint', 'directoryTunnelHint', 'directoryStatus.off',
        'directoryStatus.publishing', 'directoryStatus.online', 'directoryStatus.error', 'useLegacyMode', 'legacySwitchHint']) {
        assert.notEqual(translate(`settings.remote.${key}`, undefined, locale), `settings.remote.${key}`);
      }
      const hits = searchSettings(translate('settings.remote.directoryTitle', undefined, locale),
        (key) => translate(key, undefined, locale), ['general', 'remote', 'debug'], { paiMode: false, windows: true, desktopSettings: true });
      assert.ok(hits.some((hit) => hit.selector === '[data-setting="remote-directory"]'));
      const legacyHits = searchSettings(translate('settings.remote.useLegacyMode', undefined, locale),
        (key) => translate(key, undefined, locale), ['general', 'remote', 'debug'], { paiMode: false, windows: true, desktopSettings: true });
      assert.ok(legacyHits.some((hit) => hit.selector === '[data-setting="remote-directory"]'), 'searching for the legacy routes finds the directory row that holds the switch');
    }
  } finally {
    await server.close();
  }
});

test('Activity bar 手机远控 entry and the remote-control page layout (SSR)', async () => {
  const { createServer } = await import(pathToFileURL(desktopRequire.resolve('vite')).href);
  const { createElement } = await import(pathToFileURL(uiRequire.resolve('react')).href);
  const { renderToStaticMarkup } = await import(pathToFileURL(uiRequire.resolve('react-dom/server')).href);
  const server = await createServer({
    root: fileURLToPath(new URL('../packages/ui', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  });
  try {
    const { ActivityBar } = await server.ssrLoadModule('/src/components/ActivityBar.tsx');
    const { TopBar } = await server.ssrLoadModule('/src/components/TopBar.tsx');
    const { RemoteControlPage } = await server.ssrLoadModule('/src/components/RemoteControlPage.tsx');
    const { RemoteAccessPanel } = await server.ssrLoadModule('/src/components/RemoteAccessPanel.tsx');
    const { translate } = await server.ssrLoadModule('/src/i18n.ts');
    const noop = () => {};
    const bar = (props) => renderToStaticMarkup(createElement(ActivityBar, {
      mainView: 'chat', onOpenView: noop, onOpenSettings: noop, ...props,
    }));
    const topBar = (props) => renderToStaticMarkup(createElement(TopBar, {
      history: { canGoBack: false, canGoForward: false, navigating: false, onGoBack: noop, onGoForward: noop },
      searchOpen: false, searchButtonRef: { current: null }, onOpenSearch: noop, isWindows: false,
      mainView: 'chat', sidebarOpen: true, sidebarAvailable: true, onToggleSidebar: noop,
      navigationPending: false, onNewSession: noop, ...props,
    }));
    const railOrder = (html) => [...html.matchAll(/pd-activity-item (pd-activity-[a-z-]+)/g)].map((match) => match[1]);

    assert.deepEqual(railOrder(bar({ showRemote: true })).slice(0, 4), ['pd-activity-home', 'pd-activity-remote', 'pd-activity-automations', 'pd-activity-plugins'], 'Home leads the rail, followed by feature pages');
    assert.doesNotMatch(bar({}), /pd-activity-sessions|pd-activity-new-session/, 'The rail does not duplicate the top-bar layout or new-conversation controls');
    const chatTopBar = topBar({});
    assert.match(chatTopBar, /pd-activity-new-session"[^>]*aria-keyshortcuts="Ctrl\+N"/, 'The top bar keeps the new-conversation shortcut');
    assert.ok(chatTopBar.indexOf('pd-top-bar-new-session') < chatTopBar.indexOf('pd-sidebar-search-trigger'), 'New conversation precedes search in the top bar');
    assert.match(topBar({ navigationPending: true }), /<button\b[^>]*pd-top-bar-new-session[^>]*\sdisabled(?:=""|(?=[\s>]))/, 'New conversation stays disabled while navigation is pending');
    assert.doesNotMatch(chatTopBar, /pd-brand-mark|<img\b/, 'The top bar no longer displays the app logo');
    assert.match(chatTopBar, /<header\b[^>]*><button\b[^>]*pd-top-bar-sidebar-toggle[^>]*aria-controls="pd-chat-navigation"[^>]*aria-expanded="true"/, 'The sidebar toggle is the first top-bar control and exposes its pane state');
    assert.equal(bar({}).includes('pd-activity-remote'), false, 'pai windows and split panes (showRemote off) get no phone button');
    const active = bar({ showRemote: true, mainView: 'remote' });
    assert.match(active, /pd-activity-remote is-active" aria-label="手机远控" aria-current="page"/);
    assert.deepEqual(railOrder(active), railOrder(bar({ showRemote: true })), 'Entering remote control preserves every rail button and its order');
    const remoteSidebarToggle = topBar({ mainView: 'remote', sidebarOpen: true }).match(/<button\b[^>]*class="[^"]*pd-activity-sessions[^"]*"[^>]*>/)?.[0] ?? '';
    assert.doesNotMatch(remoteSidebarToggle, /\sdisabled(?:=""|(?=[\s>]))/, 'Remote exposes its device sidebar through the top-bar toggle');
    assert.ok(remoteSidebarToggle.includes(`aria-label="${translate('activity.collapseNavigation', { name: translate('settings.remote.groupDevices') })}"`));
    assert.match(remoteSidebarToggle, /aria-controls="pd-remote-navigation"[^>]*aria-expanded="true"/, 'The remote toggle announces its own device sidebar');

    const page = renderToStaticMarkup(createElement(RemoteControlPage));
    assert.match(page, /<aside\b[^>]*id="pd-remote-navigation"[^>]*class="pd-remote-sidebar/);
    assert.ok(page.includes(translate('remote.page.devicesLoading')), 'The device sidebar distinguishes loading from an empty paired-device list');
    const collapsedPage = renderToStaticMarkup(createElement(RemoteControlPage, { navigationOpen: false, narrow: true }));
    assert.match(collapsedPage, /<aside\b[^>]*id="pd-remote-navigation"[^>]*class="pd-remote-sidebar is-narrow"[^>]*hidden=""/, 'Remote supports the shared temporary drawer layout');
    assert.ok(page.includes('data-view="remote"'));
    assert.ok(page.includes(translate('remote.page.title')));
    assert.ok(page.includes('data-remote-variant="page"'));
    assert.equal(page.includes('data-setting="remote-access"'), false, 'the page is not indexed as the Settings panel');
    assert.equal(page.includes('data-setting="remote-access-enabled"'), false, 'page switches do not duplicate Settings data-setting hooks');
    assert.equal(page.includes('data-setting="remote-tailscale"'), false);
    const groups = (html) => [...html.matchAll(/<section class="pd-settings-group" aria-label="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(groups(page), ['remote.page.groupApp', 'settings.remote.groupPairing', 'settings.remote.groupDevices', 'remote.page.groupNetwork', 'settings.remote.groupTunnels'].map((key) => translate(key)));
    assert.match(page, /class="pd-remote-overview[^\"]*"[^>]*data-remote-status="loading"/, 'before the state arrives, the overview reports loading rather than an off server');
    assert.ok(page.includes('pd-remote-metrics'), 'the overview exposes connection and device metrics');
    assert.match(page, /<details class="pd-remote-advanced"[^>]*>/, 'advanced network settings are available in a disclosure');
    assert.doesNotMatch(page, /<details class="pd-remote-advanced"[^>]*\sopen(?:=|[ >])/, 'advanced settings begin collapsed');
    const sidebar = page.match(/<aside\b[\s\S]*?<\/aside>/)?.[0] ?? '';
    assert.match(sidebar, /pd-remote-sidebar-app[\s\S]*data-testid="remote-app-download"/, 'installation is in the device sidebar');
    assert.equal((page.match(/data-testid="remote-app-download"/g) ?? []).length, 1, 'the sidebar owns the only download card');
    assert.equal((collapsedPage.match(/data-testid="remote-app-download"/g) ?? []).length, 1, 'collapsing the sidebar preserves its download card');
    assert.match(page, /<div class="pd-remote-connect"><section class="pd-settings-group" aria-label="手机配对">/, 'the main connection section contains pairing only');
    assert.doesNotMatch(page.slice(page.indexOf('pd-remote-page-scroll')), /data-testid="remote-app-download"/, 'the main pane no longer renders a second installation card');
    const settingsHtml = renderToStaticMarkup(createElement(RemoteAccessPanel));
    assert.deepEqual(groups(settingsHtml), ['settings.remote.groupService', 'settings.remote.groupTunnels', 'settings.remote.groupPairing', 'settings.remote.groupDevices'].map((key) => translate(key)), 'Settings keeps its original order');
    assert.equal(settingsHtml.includes('remote-app-download'), false, 'the download card is only on the 手机远控 page');

    // Download card (SSR renders the store's initial state: no app version yet). The version → URL
    // mapping is covered by the mobileAppDownload test in mobile-release-signing.test.mjs.
    const card = (html) => html.match(/data-testid="remote-app-download"[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.match(card(page), /<svg role="img" aria-label="Pi Desktop Remote 下载二维码"/);
    assert.ok(card(page).includes('Android · 最新版本'), 'no app version yet → latest release');
    assert.ok(card(page).includes('data-action="copy-app-download"') && card(page).includes('data-action="open-app-download"'));

    for (const key of ['activity.remoteView', 'remote.page.eyebrow', 'remote.page.title', 'remote.page.description', 'remote.page.groupStatus', 'remote.page.groupNetwork', 'remote.page.groupNetworkDesc', 'settings.remote.pairNeedsServer', 'remote.page.groupApp', 'remote.page.groupAppDesc', 'remote.page.appQrAlt', 'remote.page.appVersion', 'remote.page.appLatest', 'remote.page.appUnavailable', 'remote.page.appScanHint', 'remote.page.appCopyLink', 'remote.page.appOpenPage', 'settings.remote.unreachableLocalOnly', 'settings.remote.unreachableNoLan', 'settings.remote.useLan']) {
      assert.notEqual(translate(key, undefined, 'zh-CN'), key);
      assert.notEqual(translate(key, undefined, 'en-US'), key);
    }
  } finally {
    await server.close();
  }
});
