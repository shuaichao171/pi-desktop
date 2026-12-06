// Activity bar 手机远控: Home leads the rail; the phone button sits between Home and Automations,
// opens the remote-control page (sidebar installation; overview → pairing → devices → network settings) and
// keeps its page on a second click; Home returns to the preserved chat.
// node tests/fixtures/model-settings/run.mjs --run --theme=dark --scenario=../remote-access/page.mjs
// node tests/fixtures/model-settings/run.mjs --run --theme=light --scenario=../remote-access/page.mjs
async function installRunningRemoteAccess() {
  const bridge = window.piDesktop;
  const base = await bridge.getRemoteAccessState();
  const now = Date.now();
  const state = {
    ...base,
    config: { ...base.config, enabled: true },
    running: true,
    bindHost: '0.0.0.0',
    port: 47910,
    endpoints: [
      { id: 'lan-0', kind: 'lan', label: '局域网 (Wi-Fi)', httpBaseUrl: 'http://192.168.1.23:47910', wsBaseUrl: 'ws://192.168.1.23:47910', isHttps: false, isDefault: true },
      { id: 'lo', kind: 'loopback', label: '本机回环', httpBaseUrl: 'http://127.0.0.1:47910', wsBaseUrl: 'ws://127.0.0.1:47910', isHttps: false },
    ],
    sessions: [{
      sessionId: 'phone-1', label: 'Pixel 9', deviceType: 'mobile', os: 'android', role: 'full', scopes: ['chat:read', 'chat:operate', 'workspace:read'],
      createdAt: new Date(now - 86400000).toISOString(), lastSeenAt: new Date(now - 60000).toISOString(), expiresAt: new Date(now + 29 * 86400000).toISOString(),
      connected: true, connectedAt: new Date(now - 600000).toISOString(), remoteAddress: '192.168.1.40',
    }, {
      sessionId: 'phone-2', label: '备用手机', deviceType: 'mobile', os: 'android', role: 'read-only', scopes: ['chat:read', 'workspace:read'],
      createdAt: new Date(now - 86400000).toISOString(), lastSeenAt: new Date(now - 3600000).toISOString(), expiresAt: new Date(now + 29 * 86400000).toISOString(),
      connected: false, connectedAt: null, remoteAddress: null,
    }],
  };
  // Deliberately put the offline session first; the view should prioritize online phones.
  state.sessions.reverse();
  const calls = [];
  const publish = () => window.__modelReview.emit('onRemoteAccessChanged', structuredClone(state));
  window.__remoteReview = { state, calls, publish };
  const lan = state.endpoints[0];
  const loopback = state.endpoints[1];
  bridge.getRemoteAccessState = async () => structuredClone(state);
  bridge.setRemoteAccessConfig = async patch => {
    calls.push({ action: 'config', patch: structuredClone(patch) });
    Object.assign(state.config, patch);
    if (patch.enabled !== undefined) {
      state.running = patch.enabled;
      state.endpoints = patch.enabled ? [lan, loopback] : [];
      if (!patch.enabled) state.sessions = state.sessions.map(session => ({ ...session, connected: false, connectedAt: null }));
    }
    if (patch.exposureMode === 'lan') state.endpoints = [lan, loopback];
    publish();
    return structuredClone(state);
  };
  const create = bridge.createRemotePairing;
  bridge.createRemotePairing = async input => {
    calls.push({ action: 'pair', input: structuredClone(input) });
    const base = await create(input);
    const created = {
      ...base, grant: { ...base.grant, id: 'grant-' + calls.length, role: input.role }, endpointUrl: input.endpointUrl,
      pairingUrl: 'pidesktop://pair?url=' + encodeURIComponent(input.endpointUrl) + '&code=fixture-code',
    };
    state.pairingGrants.push(created.grant);
    publish();
    return created;
  };
  bridge.revokeRemoteSession = async sessionId => {
    calls.push({ action: 'revoke', sessionId });
    state.sessions = state.sessions.filter(session => session.sessionId !== sessionId);
    publish();
    return structuredClone(state);
  };
  bridge.refreshRemoteNetwork = async () => structuredClone(state);
}

const railOrder =`[...document.querySelectorAll('.pd-activity-bar-top .pd-activity-item')].map((button) => [...button.classList].find((name) => name.startsWith('pd-activity-') && name !== 'pd-activity-item')).join(',')`;

export default async function remoteControlPageScenarios(review) {
  await review.waitFor('window.__modelReview?.ready === true && Boolean(document.querySelector(".pd-activity-bar"))');
  await review.viewport(1440, 1000);
  await review.reducedMotion(true);
  await review.evaluate(`(${installRunningRemoteAccess.toString()})()`);

  const remoteSidebar = 'document.querySelector(".pd-remote-sidebar")';
  const sidebarDevices = `document.querySelectorAll('.pd-remote-sidebar [data-remote-device-id]')`;
  await review.assert(`${railOrder} === 'pd-activity-home,pd-activity-remote,pd-activity-automations,pd-activity-plugins'`, 'Home leads the rail and the phone button sits between Home and Automations');
  await review.assert("document.querySelector('.pd-activity-remote')?.getAttribute('aria-label') === '手机远控'", 'The phone button is labelled 手机远控');
  await review.assert("document.querySelector('.pd-sidebar').classList.contains('is-open')", 'The wide chat starts with its conversation sidebar open');
  await review.click('.pd-activity-remote');
  await review.waitFor("Boolean(document.querySelector('.pd-remote-page [data-remote-variant=page] .pd-remote-status-card'))");
  await review.assert("document.querySelector('.pd-activity-remote').classList.contains('is-active') && document.querySelector('.pd-chat-view-host').hidden", 'The remote view replaces the chat and marks the rail entry active');
  await review.assert("document.querySelectorAll('.pd-activity-bar [aria-current=page]').length === 1 && document.querySelectorAll('.pd-activity-bar .is-active').length === 1 && document.querySelector('.pd-top-bar .pd-top-bar-sidebar-toggle')?.disabled === false && Boolean(document.querySelector('.pd-top-bar .pd-activity-new-session'))", 'Remote is the sole current page and keeps its sidebar and new-conversation controls in the top bar');
  await review.assert(`${railOrder} === 'pd-activity-home,pd-activity-remote,pd-activity-automations,pd-activity-plugins'`, 'Opening remote control preserves the rail button order');
  await review.assert("(() => { const toggle = document.querySelector('.pd-activity-sessions'); return toggle.getAttribute('aria-controls') === 'pd-remote-navigation' && toggle.getAttribute('aria-expanded') === 'true' && !document.querySelector('.pd-remote-sidebar').hidden; })()", 'The top-bar toggle controls the paired-device sidebar');
  await review.waitFor(`${sidebarDevices}.length === 2`);
  await review.assert(`[...${sidebarDevices}].map(node => node.dataset.remoteDeviceId).join(',') === 'phone-1,phone-2' && ${remoteSidebar}.querySelector('[data-remote-device-id="phone-1"]').dataset.connected === 'true' && ${remoteSidebar}.querySelector('[data-remote-device-id="phone-2"]').dataset.connected === 'false'`, 'The sidebar lists all paired phones with online phones first');
  await review.assert(`${remoteSidebar}.textContent.includes('Pixel 9') && ${remoteSidebar}.textContent.includes('备用手机') && ${remoteSidebar}.textContent.includes('离线') && !${remoteSidebar}.textContent.includes('192.168.')`, 'The device sidebar presents names and presence without network addresses');
  await review.assert("[...document.querySelectorAll('.pd-remote-page .pd-settings-group > .pd-settings-group-head h3')].map((h) => h.textContent).join(',') === '安装手机 App,手机配对,已配对设备,网络设置,私网与公网穿透'", 'Installation lives in the sidebar while pairing and devices lead the main pane');
  await review.assert("document.querySelector('.pd-remote-overview')?.getAttribute('data-remote-status') === 'connected' && Boolean(document.querySelector('.pd-remote-metrics'))", 'The overview identifies an active phone connection and shows its metrics');
  await review.assert("!document.querySelector('.pd-remote-advanced').open && !document.querySelector('.pd-remote-app-download') && !document.querySelector('.pd-remote-pairing-empty')", 'Only advanced network settings remain collapsed; installation is available in the sidebar');
  await review.assert("[...document.querySelectorAll('.pd-remote-page [data-session-id]')].map(node => node.dataset.sessionId).join(',') === 'phone-1,phone-2' && document.querySelector('[data-session-id=phone-2]').textContent.includes('离线')", 'The device list explicitly distinguishes online and offline phones');
  await review.assert("document.querySelector('.pd-sidebar')?.getBoundingClientRect().width <= 1", 'The remote overview does not compete with the conversation sidebar');
  await review.assert("!document.querySelector('.pd-remote-page [data-role=pairing-needs-server]')", 'No “turn on the service” hint while the service runs');
  await review.assert("!document.querySelector('.pd-remote-page [data-role=unreachable-note]')", 'No reachability warning while a LAN address is advertised');
  await review.assert("Boolean(document.querySelector('.pd-remote-page [data-testid=remote-app-download] svg[aria-label=\"Pi Desktop Remote 下载二维码\"]'))", 'The download card shows its QR');
  await review.assert("document.querySelector('.pd-remote-page [data-testid=remote-app-download]').textContent.includes('Android · 最新版本')", 'A non-release build points at the latest release');
  await review.assert("document.querySelector('.pd-remote-connect').children.length === 1", 'Paired users keep the pairing controls in a single focused column');
  await review.assert("document.querySelector('.pd-remote-pairing-fields .is-device input').getBoundingClientRect().height <= 44", 'The device note remains a single-line input on a wide page');
  await review.screenshot('remote-page-top');
  await review.assert("document.querySelectorAll('[data-testid=remote-app-download]').length === 1 && Boolean(document.querySelector('.pd-remote-sidebar-app [data-testid=remote-app-download]')) && !document.querySelector('.pd-remote-page-content [data-testid=remote-app-download]')", 'The single installation card belongs to the sidebar, not the main pane');
  await review.viewport(1440, 600);
  await review.settle();
  await review.evaluate("document.querySelector('.pd-remote-sidebar [data-action=open-app-download]').scrollIntoView({ block: 'nearest' })");
  await review.assert("(() => { const sidebar=document.querySelector('.pd-remote-sidebar'), button=sidebar.querySelector('[data-action=open-app-download]'), s=sidebar.getBoundingClientRect(), b=button.getBoundingClientRect(); return b.top>=s.top && b.bottom<=s.bottom+1 && sidebar.scrollWidth<=sidebar.clientWidth+1; })()", 'A short window can scroll to the installation buttons without clipping or horizontal overflow');
  await review.screenshot('remote-page-short-sidebar');
  await review.viewport(1440, 1000);
  await review.settle();
  await review.evaluate("document.querySelector('.pd-remote-sidebar').scrollTop=0");

  // Presence, service stops and revocation reuse the panel's live state.
  await review.evaluate("(() => { const r=window.__remoteReview; r.originalSessions=structuredClone(r.state.sessions); r.state.sessions=r.state.sessions.map(s=>({...s,connected:s.sessionId==='phone-2'})); r.publish(); })()");
  await review.waitFor(`[...${sidebarDevices}].map(node => node.dataset.remoteDeviceId).join(',') === 'phone-2,phone-1' && ${remoteSidebar}.querySelector('[data-remote-device-id="phone-1"]').dataset.connected === 'false'`);
  await review.evaluate("window.__remoteReview.state.running=false; window.__remoteReview.publish()");
  await review.waitFor(`[...${sidebarDevices}].every(node => node.dataset.connected === 'false')`);
  await review.evaluate("window.__remoteReview.state.running=true; window.__remoteReview.state.sessions=structuredClone(window.__remoteReview.originalSessions); window.__remoteReview.publish()");
  await review.waitFor(`${remoteSidebar}.querySelector('[data-remote-device-id="phone-1"]').dataset.connected === 'true'`);
  await review.click('.pd-remote-page [data-session-id="phone-2"] button');
  await review.waitFor(`${sidebarDevices}.length === 1 && !${remoteSidebar}.querySelector('[data-remote-device-id="phone-2"]')`);
  await review.assert("window.__remoteReview.calls.some(call=>call.action==='revoke' && call.sessionId==='phone-2')", 'Revoking a paired phone removes it from the sidebar immediately');
  await review.evaluate("window.__remoteReview.state.sessions=structuredClone(window.__remoteReview.originalSessions); window.__remoteReview.publish(); document.querySelector('.pd-remote-page-scroll').scrollTop=0");
  await review.waitFor(`${sidebarDevices}.length === 2`);

  await review.click('.pd-remote-page [data-action=create-remote-pairing]');
  await review.waitFor("Boolean(document.querySelector('.pd-remote-page [data-testid=remote-pairing-qr] svg'))");
  await review.assert("!document.querySelector('.pd-remote-pairing-empty') && !document.querySelector('.pd-remote-pairing-link').open", 'The generated QR replaces its empty state and keeps the raw pairing URL collapsed');
  await review.evaluate("document.querySelector('.pd-remote-page [data-testid=remote-pairing-qr]').scrollIntoView({ block: 'center' })");
  await review.screenshot('remote-page-qr');

  await review.click('.pd-remote-advanced > summary');
  await review.assert("document.querySelector('.pd-remote-advanced').open && Boolean(document.querySelector('.pd-remote-advanced input[aria-label=\"主机名称\"]'))", 'Advanced settings can be expanded to edit the machine and network');
  await review.evaluate("document.querySelector('.pd-remote-page-scroll').scrollTop = 1e6");
  await review.screenshot('remote-page-settings');
  await review.click('.pd-remote-advanced > summary');

  await review.viewport(680, 900);
  await review.settle();
  await review.evaluate("document.querySelector('.pd-remote-page-scroll').scrollTop = 0");
  await review.assert("document.querySelectorAll('.pd-remote-sidebar [data-testid=remote-app-download]').length === 1 && !document.querySelector('.pd-remote-page-content [data-testid=remote-app-download]')", 'A narrow page keeps one installation card in its device drawer');
  await review.assert("document.querySelector('.pd-remote-pairing-fields .is-device input').getBoundingClientRect().height <= 44", 'The device note does not inherit a tall flex basis in a narrow layout');
  await review.assert("document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.pd-remote-page-content, .pd-remote-overview, .pd-remote-connect')].every(node => node.scrollWidth <= node.clientWidth + 1)", 'The overview and connection cards fit a narrow window without horizontal overflow');
  await review.screenshot('remote-page-narrow');
  await review.assert(`${remoteSidebar}.hidden`, 'Remote starts with its temporary device drawer closed in a narrow window');
  await review.click('.pd-activity-sessions');
  await review.waitFor(`!${remoteSidebar}.hidden && document.querySelector('.pd-sidebar-scrim').classList.contains('is-open')`);
  await review.assert(`(() => { const p=${remoteSidebar}.getBoundingClientRect(),t=document.querySelector('.pd-top-bar').getBoundingClientRect(); return Math.abs(p.top-t.bottom)<2 && p.left>=48 && p.bottom<=innerHeight+1 && p.height>700 && document.documentElement.scrollWidth<=innerWidth; })()`, 'The device drawer fits below the top bar without horizontal overflow');
  await review.screenshot('remote-page-device-drawer');
  const dismiss = await review.evaluate(`(() => { const p=${remoteSidebar}.getBoundingClientRect(); return {x:(p.right+innerWidth)/2,y:innerHeight/2}; })()`);
  await review.mouseDown(dismiss.x, dismiss.y);
  await review.mouseUp();
  await review.waitFor(`${remoteSidebar}.hidden && !document.querySelector('.pd-sidebar-scrim').classList.contains('is-open')`);
  await review.key('b', { ctrl: true });
  await review.waitFor(`!${remoteSidebar}.hidden`);
  await review.key('Escape');
  await review.waitFor(`${remoteSidebar}.hidden`);
  await review.click('.pd-activity-sessions');
  await review.waitFor(`!${remoteSidebar}.hidden`);
  await review.evaluate("document.querySelector('.pd-remote-sidebar [data-action=open-app-download]').scrollIntoView({ block: 'nearest' })");
  await review.screenshot('remote-page-narrow-connect');
  await review.key('Escape');
  await review.viewport(1440, 1000);
  await review.settle();
  await review.assert(`!${remoteSidebar}.hidden`, 'Closing a temporary drawer preserves the open desktop device sidebar');

  // Loopback only: the status card says why a phone cannot connect and offers the fix.
  await review.evaluate("(() => { const s = window.__remoteReview.state; s.config = { ...s.config, exposureMode: 'local-only' }; s.bindHost = '127.0.0.1'; s.endpoints = s.endpoints.filter((ep) => ep.kind === 'loopback'); s.sessions = s.sessions.map(session => ({ ...session, connected: false, connectedAt: null })); window.__remoteReview.publish(); })()");
  await review.waitFor("Boolean(document.querySelector('.pd-remote-page [data-role=unreachable-note] [data-action=remote-use-lan]'))");
  await review.assert("document.querySelector('.pd-remote-overview').dataset.remoteStatus === 'unreachable'", 'A running loopback-only server is not presented as phone-ready');
  await review.evaluate("document.querySelector('.pd-remote-page-scroll').scrollTop = 0");
  await review.screenshot('remote-page-local-only');
  await review.click('.pd-remote-page [data-action=create-remote-pairing]');
  await review.waitFor("document.querySelector('.pd-remote-page .pd-remote-code-box')?.textContent.includes('127.0.0.1')");
  await review.click('.pd-remote-page [data-action=remote-use-lan]');
  await review.waitFor("!document.querySelector('.pd-remote-page [data-testid=remote-pairing-qr]')");
  await review.assert("document.querySelector('.pd-remote-overview').dataset.remoteStatus === 'ready'", 'A reachable server with no connected phone is ready to pair');
  await review.click('.pd-remote-page [data-action=create-remote-pairing]');
  await review.waitFor("document.querySelector('.pd-remote-page .pd-remote-code-box')?.textContent.includes('192.168.1.23')");
  await review.evaluate("window.__remoteReview.state.pairingGrants = []; window.__remoteReview.publish()");
  await review.waitFor("!document.querySelector('[data-testid=remote-pairing-qr]') && !document.querySelector('[data-action=create-remote-pairing]').disabled");
  await review.click('.pd-remote-page [data-action=create-remote-pairing]');
  await review.waitFor("Boolean(document.querySelector('[data-testid=remote-pairing-qr]'))");

  // Service off: pairing explains what to do first.
  await review.evaluate("(() => { const s = window.__remoteReview.state; s.running = false; s.config = { ...s.config, enabled: false }; s.endpoints = []; s.sessions = []; window.__modelReview.emit('onRemoteAccessChanged', structuredClone(s)); })()");
  await review.waitFor("document.querySelector('.pd-remote-overview').dataset.remoteStatus === 'off' && !document.querySelector('.pd-remote-page [data-testid=remote-pairing-qr]')");
  await review.waitFor(`${sidebarDevices}.length === 0 && ${remoteSidebar}.textContent.includes('还没有已配对的手机设备')`);
  await review.assert("!document.querySelector('.pd-remote-page [data-role=pairing-needs-server]') && !document.querySelector('.pd-remote-pairing-empty')", 'The service-off guidance appears once in the status card');
  await review.assert("document.querySelector('.pd-remote-overview').dataset.remoteStatus === 'off' && document.querySelector('[data-action=create-remote-pairing]').disabled", 'An off server clearly disables pairing');
  await review.assert("!document.querySelector('.pd-remote-page [data-testid=remote-pairing-qr]')", 'Stopping the service drops the QR generated earlier');
  await review.evaluate("document.querySelector('.pd-remote-page-scroll').scrollTop = 0");
  await review.screenshot('remote-page-stopped');

  await review.evaluate("window.__remoteReview.state.config.enabled = true; window.__remoteReview.publish()");
  await review.waitFor("document.querySelector('.pd-remote-overview').dataset.remoteStatus === 'starting'");
  await review.evaluate("window.__remoteReview.state.error = '模拟端口被占用'; window.__remoteReview.publish()");
  await review.waitFor("document.querySelector('.pd-remote-overview').dataset.remoteStatus === 'error'");
  await review.assert("document.querySelector('.pd-remote-page [role=alert]').textContent.includes('模拟端口被占用')", 'Startup failure remains visible with its reason');
  await review.screenshot('remote-page-error');
  await review.evaluate("(() => { const s = window.__remoteReview.state; s.error = null; s.running = true; s.endpoints = [{ id: 'rtc', kind: 'webrtc', label: 'WebRTC', httpBaseUrl: 'webrtc://fixture', wsBaseUrl: 'webrtc://fixture', isHttps: false, isDefault: true }]; s.webRtc = { status: 'online', error: null }; s.cloudflare = { ...s.cloudflare, mode: 'quick', status: 'error', error: '模拟隧道连接失败' }; window.__remoteReview.publish(); })()");
  await review.waitFor("document.querySelector('.pd-remote-overview').dataset.remoteStatus === 'ready'");
  await review.assert("Boolean(document.querySelector('.pd-remote-network-warning')) && !document.querySelector('.pd-remote-advanced').open", 'Tunnel issues stay visible even when advanced settings are collapsed');
  await review.click('.pd-remote-advanced > summary');
  await review.assert("!document.querySelector('[data-role=plaintext-note]')", 'WebRTC is not incorrectly labelled as unencrypted HTTP');

  await review.click('.pd-activity-remote');
  await review.assert("document.querySelector('.pd-chat-view-host').hidden && document.querySelector('.pd-activity-remote').classList.contains('is-active')", 'Clicking the current remote entry keeps the remote page open');
  await review.key('b', { ctrl: true });
  await review.assert(`document.querySelector('.pd-chat-view-host').hidden && ${remoteSidebar}.hidden`, 'Ctrl+B collapses the device sidebar without leaving the remote page');
  await review.click('.pd-activity-home');
  await review.waitFor("!document.querySelector('.pd-chat-view-host').hidden");
  await review.assert("!document.querySelector('.pd-activity-remote').classList.contains('is-active') && document.querySelector('.pd-activity-home').getAttribute('aria-current') === 'page'", 'Home explicitly returns to the chat');
  await review.assert("document.querySelector('.pd-sidebar').classList.contains('is-open') && document.querySelector('.pd-sidebar').getBoundingClientRect().width > 1", 'Returning from the remote page restores the open conversation sidebar');
  await review.click('.pd-activity-sessions');
  await review.waitFor("!document.querySelector('.pd-sidebar').classList.contains('is-open')");
  await review.click('.pd-activity-remote');
  await review.waitFor("document.querySelector('.pd-chat-view-host').hidden");
  await review.assert(`${remoteSidebar}.hidden`, 'Remote remembers its own collapsed device sidebar after visiting Home');
  await review.key('b', { ctrl: true });
  await review.assert(`document.querySelector('.pd-chat-view-host').hidden && !${remoteSidebar}.hidden`, 'Ctrl+B restores Remote’s device sidebar independently of the collapsed chat sidebar');
  await review.click('.pd-activity-home');
  await review.waitFor("!document.querySelector('.pd-chat-view-host').hidden");
  await review.assert("!document.querySelector('.pd-sidebar').classList.contains('is-open') && document.querySelector('.pd-sidebar').getBoundingClientRect().width <= 1", 'A previously closed conversation sidebar stays closed after visiting the remote page');
  await review.click('.pd-activity-remote');
  await review.waitFor("document.querySelector('.pd-chat-view-host').hidden");
  await review.viewport(680, 900);
  await review.click('.pd-activity-home');
  await review.waitFor("!document.querySelector('.pd-chat-view-host').hidden");
  await review.assert("!document.querySelector('.pd-sidebar').classList.contains('is-open') && !document.querySelector('.pd-sidebar-scrim').classList.contains('is-open')", 'Home on a narrow window returns directly to the conversation without covering it with the sidebar');
  await review.viewport(1440, 1000);

  await review.reloadWithFixture(`(() => {
    const bridge = window.piDesktop, info = bridge.getAppInfo;
    bridge.getAppInfo = async () => ({ ...await info(), appVersion: '0.5.14', androidApkAvailable: false });
  })()`);
  await review.click('.pd-activity-remote');
  await review.waitFor("document.querySelector('[data-testid=remote-app-download]')?.textContent.includes('此版本未随附 Android 安装包')");
  await review.assert("!document.querySelector('[data-testid=remote-app-download] svg, [data-action=copy-app-download]') && Boolean(document.querySelector('[data-action=open-app-download]'))", 'A release without an APK offers its release page without an invalid QR or copy link');

  // A first-load failure must leave refresh usable even though there is no state yet.
  await review.reloadWithFixture(`(() => {
    const bridge = window.piDesktop, getState = bridge.getRemoteAccessState;
    const calls = window.__remoteRetryReview = { reads: 0, refreshes: 0 };
    bridge.getRemoteAccessState = async () => { calls.reads++; throw new Error('模拟首次状态读取失败'); };
    bridge.refreshRemoteNetwork = async () => { calls.refreshes++; return getState.call(bridge); };
  })()`);
  await review.click('.pd-activity-remote');
  await review.waitFor("document.querySelector('.pd-remote-overview')?.dataset.remoteStatus === 'error'");
  await review.assert("document.querySelector('.pd-remote-page [data-remote-variant=page] [role=alert]')?.textContent.includes('模拟首次状态读取失败') && !document.querySelector('.pd-remote-service-actions > button').disabled", 'An initial state-read error shows its reason and leaves refresh enabled');
  await review.waitFor(`${remoteSidebar}.querySelector('[role="alert"]')?.textContent.includes('无法读取已配对设备')`);
  await review.click('.pd-remote-service-actions > button');
  await review.waitFor("document.querySelector('.pd-remote-overview')?.dataset.remoteStatus === 'off'");
  await review.waitFor(`!${remoteSidebar}.querySelector('[role="alert"]') && ${remoteSidebar}.textContent.includes('还没有已配对的手机设备')`);
  await review.assert("window.__remoteRetryReview.reads > 0 && window.__remoteRetryReview.refreshes === 1 && !document.querySelector('.pd-remote-page [role=alert]') && !document.querySelector('.pd-remote-enable-control [role=switch]').disabled", 'Refresh recovers the initial failure, clears its alert and enables the service switch');
}
