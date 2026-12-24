// Dedicated headless renderer regression; all endpoints and credentials are fixtures.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../remote-access/relay.mjs
// node tests/fixtures/model-settings/run.mjs --run --locale=en-US --theme=light --scenario=../remote-access/relay.mjs
async function installRelayFixture() {
  const bridge = window.piDesktop;
  const base = await bridge.getRemoteAccessState();
  const room = '1'.repeat(32);
  const origin = `https://${room}.relay.invalid`;
  const loopback = { id: 'loopback', kind: 'loopback', label: 'Loopback', httpBaseUrl: 'http://127.0.0.1:47910',
    wsBaseUrl: 'ws://127.0.0.1:47910', isHttps: false };
  const legacy = { id: 'legacy', kind: 'webrtc', label: 'WebRTC', httpBaseUrl: `https://${room}.webrtc.invalid`,
    wsBaseUrl: `wss://${room}.webrtc.invalid`, isHttps: true, isDefault: true };
  const state = {
    ...base,
    config: { ...base.config, enabled: true, remoteMode: 'legacy', exposureMode: 'local-only', relayUrl: '',
      webRtcSignalingUrl: 'wss://legacy.example.invalid/webrtc', hasWebRtcRegistrationToken: true },
    running: true, bindHost: '127.0.0.1', port: 47910, endpoints: [legacy, loopback],
    relay: { status: 'off', error: null }, webRtc: { status: 'online', error: null },
  };
  const calls = [];
  const publish = () => window.__modelReview.emit('onRemoteAccessChanged', structuredClone(state));
  window.__relayReview = { state, calls, publish, origin };
  bridge.getRemoteAccessState = async () => structuredClone(state);
  bridge.refreshRemoteNetwork = async () => structuredClone(state);
  bridge.setRemoteAccessConfig = async patch => {
    calls.push({ action: 'config', patch: structuredClone(patch) });
    const { relayRegistrationToken, ...publicPatch } = patch;
    Object.assign(state.config, publicPatch);
    if (relayRegistrationToken) state.config.hasRelayRegistrationToken = true;
    if (patch.relayUrl) {
      state.relay = { status: 'connecting', error: null };
    }
    if (patch.webRtcSignalingUrl === '') {
      state.webRtc = { status: 'off', error: null };
      state.endpoints = state.endpoints.filter(endpoint => endpoint.kind !== 'webrtc');
    }
    publish();
    return structuredClone(state);
  };
  bridge.createRemotePairing = async input => {
    calls.push({ action: 'pair', input: structuredClone(input) });
    const grant = { id: 'relay-grant', label: 'Fixture phone', role: input.role, scopes: ['chat:read', 'chat:operate'],
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString(), consumedAt: null };
    const parameters = new URLSearchParams({ url: input.endpointUrl, code: 'fixture-code', env: state.environmentId,
      relay: state.config.relayUrl, key: '2'.repeat(64), pub: '3'.repeat(64) });
    state.pairingGrants.push(grant);
    publish();
    return { grant, code: 'fixture-code', endpointUrl: input.endpointUrl, pairingUrl: `pidesktop://pair?${parameters}` };
  };
}

export default async function relayScenarios(review) {
  await review.waitFor('window.__modelReview?.ready === true && Boolean(document.querySelector(".pd-activity-bar"))');
  const english = await review.evaluate("localStorage.getItem('pi-desktop.locale') === 'en-US'");
  const locale = english ? 'en' : 'zh';
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  await review.evaluate(`(${installRelayFixture.toString()})()`);
  await review.click('.pd-activity-remote');
  await review.waitFor("Boolean(document.querySelector('.pd-remote-page [data-setting=remote-relay]'))");
  await review.click('.pd-remote-advanced > summary');
  await review.assert(`document.querySelector('[data-setting=remote-relay] input[type=url]').getAttribute('aria-label') === ${JSON.stringify(english ? 'Relay URL' : '中继地址')}`, 'Relay URL control uses the requested language');
  await review.assert(`document.querySelector('[data-setting=remote-relay] input[type=password]').getAttribute('aria-label') === ${JSON.stringify(english ? 'Registration key (optional for public servers)' : '注册密钥（公开服务可留空）')}`, 'Registration credential is localized and uses a password input');
  await review.assert("Boolean(document.querySelector('[data-setting=remote-webrtc]')) && !document.querySelector('[data-setting=remote-webrtc]').closest('details').open", 'An existing WebRTC configuration remains available in a collapsed compatibility section');
  await review.click('.pd-remote-advanced details:has([data-setting=remote-webrtc]) > summary');
  await review.assert("document.querySelector('[data-setting=remote-webrtc] input[type=url]').value === 'wss://legacy.example.invalid/webrtc'", 'Expanding the compatibility section retains the original WebRTC address');
  await review.evaluate("document.querySelector('[data-setting=remote-relay]').scrollIntoView({block:'center'})");
  await review.screenshot(`relay-legacy-${locale}`);

  const address = 'wss://relay.example.invalid/relay';
  const credential = 'fixture-registration-key-1234567890';
  await review.fill('[data-setting=remote-relay] input[type=url]', address);
  await review.fill('[data-setting=remote-relay] input[type=password]', credential);
  await review.click('[data-setting=remote-relay] button.is-primary');
  await review.waitFor("window.__relayReview.calls.some(call => call.action === 'config') && window.__relayReview.state.relay.status === 'connecting'");
  await review.assert(`(() => { const calls=window.__relayReview.calls.filter(call => call.action==='config'); return calls.length===1 && calls[0].patch.relayUrl===${JSON.stringify(address)} && calls[0].patch.relayRegistrationToken===${JSON.stringify(credential)}; })()`, 'Apply saves exactly the entered relay address and registration credential');
  await review.assert("document.querySelector('[data-setting=remote-relay] input[type=password]').value === '' && !('relayRegistrationToken' in window.__relayReview.state.config)", 'The credential draft is cleared and never returned in public state');
  await review.assert("window.__relayReview.state.webRtc.status === 'online' && document.querySelector('[data-setting=remote-webrtc] input[type=url]').value === 'wss://legacy.example.invalid/webrtc'", 'Connecting relay retains the active legacy route and its controls');
  const guidance = english
    ? ['Keep signaling enabled for background P2P', 'When relay and signaling are online, generate a new WSS pairing QR', 'Clearing the signaling URL disables P2P']
    : ['保留信令连接以支持后台 P2P', '中继和信令都在线后，生成新的 WSS 二维码配对', '清空信令地址会关闭 P2P'];
  await review.assert(`${JSON.stringify(guidance)}.every(text => document.querySelector('[data-setting=remote-webrtc]').closest('.pd-settings-row').textContent.includes(text))`, 'Migration guidance explains when to pair over WSS and why signaling stays enabled for background P2P');
  await review.evaluate("window.__relayReview.state.relay = { status: 'error', error: 'Fixture relay unavailable' }; window.__relayReview.publish()");
  await review.settle();
  await review.assert("Boolean(document.querySelector('[data-setting=remote-webrtc]')) && window.__relayReview.state.webRtc.status === 'online' && document.querySelector('.pd-remote-pair-field.is-endpoint select').selectedOptions[0].textContent === 'WebRTC'", 'A failed relay keeps legacy controls and the WebRTC pairing route available');
  await review.evaluate("(() => { const { state, origin, publish } = window.__relayReview; state.relay = { status: 'online', error: null }; state.endpoints = [{ id: 'relay', kind: 'relay', label: 'WSS relay', httpBaseUrl: origin, wsBaseUrl: origin.replace('https:', 'wss:'), isHttps: true, isDefault: true }, ...state.endpoints.map(endpoint => ({ ...endpoint, isDefault: false }))]; publish(); })()");
  await review.settle();
  await review.assert("Boolean(document.querySelector('[data-setting=remote-webrtc]')) && window.__relayReview.state.webRtc.status === 'online'", 'An online relay also preserves legacy controls and the active WebRTC route');
  await review.assert(`document.querySelector('[data-setting=remote-relay]').closest('.pd-settings-row').textContent.includes(${JSON.stringify(english ? 'Relay connected. Ready to pair.' : '中继已连接，可扫码配对。')})`, 'Online relay state explains that pairing is ready');
  await review.evaluate("document.querySelector('[data-setting=remote-relay]').scrollIntoView({block:'center'})");
  await review.screenshot(`relay-online-${locale}`);

  await review.viewport(600, 900);
  await review.evaluate("document.querySelector('[data-setting=remote-relay]').scrollIntoView({block:'center'})");
  await review.assert("document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.pd-remote-page-content, .pd-remote-advanced, [data-setting=remote-relay]')].every(node => node.scrollWidth <= node.clientWidth + 1)", 'Narrow relay settings fit without horizontal overflow');
  await review.assert("(() => { const controls=[...document.querySelectorAll('[data-setting=remote-relay] input, [data-setting=remote-relay] button')]; return controls.every(node => { const box=node.getBoundingClientRect(); return box.left>=0 && box.right<=innerWidth+1 && box.width>40 && box.height>=28; }); })()", 'Narrow URL, password and Apply controls stay fully within the viewport');
  await review.screenshot(`relay-narrow-${locale}`);

  await review.viewport(1440, 1000);
  await review.click('.pd-remote-advanced > summary');
  await review.assert("document.querySelector('.pd-remote-pair-field.is-endpoint select').value === window.__relayReview.origin && document.querySelector('.pd-remote-pair-field.is-endpoint select').selectedOptions[0].textContent === 'WSS relay'", 'Online relay is the default pairing route without exposing its synthetic URL in the label');
  await review.click('[data-action=create-remote-pairing]');
  await review.waitFor("Boolean(document.querySelector('[data-testid=remote-pairing-qr] svg'))");
  await review.assert("window.__relayReview.calls.some(call => call.action==='pair' && call.input.endpointUrl===window.__relayReview.origin)", 'Generate QR uses the selected relay route');
  await review.assert(`!document.querySelector('.pd-remote-page').textContent.includes(${JSON.stringify(credential)})`, 'The registration credential does not appear in pairing UI');
  await review.evaluate("document.querySelector('[data-testid=remote-pairing-qr]').scrollIntoView({block:'center'})");
  await review.screenshot(`relay-pairing-${locale}`);
  await review.record('relay-saved-and-paired', "({ relayUrl: window.__relayReview.state.config.relayUrl, route: document.querySelector('.pd-remote-pair-field.is-endpoint select').selectedOptions[0].textContent, status: window.__relayReview.state.relay.status, credentialInputCleared: document.querySelector('[data-setting=remote-relay] input[type=password]').value === '' })");

  await review.click('.pd-remote-advanced > summary');
  await review.fill('[data-setting=remote-webrtc] input[type=url]', '');
  await review.click('[data-setting=remote-webrtc] button.is-primary');
  await review.waitFor("window.__relayReview.state.webRtc.status === 'off'");
  await review.assert(`(() => { const { state, calls } = window.__relayReview; const patch = calls.filter(call => call.action === 'config').at(-1).patch; return patch.webRtcSignalingUrl === '' && !('relayUrl' in patch) && state.config.relayUrl === ${JSON.stringify(address)} && state.relay.status === 'online' && state.endpoints.some(endpoint => endpoint.kind === 'relay'); })()`, 'The user can explicitly disable WebRTC while leaving the verified relay enabled');
}
