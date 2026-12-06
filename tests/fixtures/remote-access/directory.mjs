// Dedicated headless renderer regression; all addresses and keys are fixtures.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../remote-access/directory.mjs
async function installDirectoryFixture() {
  const bridge = window.piDesktop;
  const base = await bridge.getRemoteAccessState();
  const state = {
    ...base,
    config: { ...base.config, enabled: true, remoteMode: 'directory', directoryUrl: 'https://directory.example.com',
      hasDirectoryRegistrationToken: true, cloudflareMode: 'off',
      relayUrl: 'wss://old.example.com/relay', webRtcSignalingUrl: 'wss://old.example.com/webrtc' },
    running: true, bindHost: '127.0.0.1', port: 47910,
    endpoints: [{ id: 'https', kind: 'cloudflare', label: 'Cloudflare', httpBaseUrl: 'https://desktop.example.com',
      wsBaseUrl: 'wss://desktop.example.com', isHttps: true, isDefault: true }],
    directory: { status: 'online', error: null, expiresAt: new Date(Date.now() + 120000).toISOString() },
    relay: { status: 'off', error: null }, webRtc: { status: 'off', error: null },
  };
  const calls = [];
  const publish = () => window.__modelReview.emit('onRemoteAccessChanged', structuredClone(state));
  window.__directoryReview = { state, calls, publish };
  bridge.getRemoteAccessState = async () => structuredClone(state);
  bridge.refreshRemoteNetwork = async () => structuredClone(state);
  bridge.setRemoteAccessConfig = async (patch) => {
    calls.push(structuredClone(patch));
    const { directoryRegistrationToken, ...publicPatch } = patch;
    Object.assign(state.config, publicPatch);
    if (directoryRegistrationToken !== undefined) state.config.hasDirectoryRegistrationToken = Boolean(directoryRegistrationToken);
    state.directory = { status: 'publishing', error: null, expiresAt: null };
    publish();
    return structuredClone(state);
  };
}

export default async function directoryScenarios(review) {
  await review.waitFor('window.__modelReview?.ready === true && Boolean(document.querySelector(".pd-activity-bar"))');
  const english = await review.evaluate("localStorage.getItem('pi-desktop.locale') === 'en-US'");
  const locale = english ? 'en' : 'zh';
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  await review.evaluate(`(${installDirectoryFixture.toString()})()`);
  await review.click('.pd-activity-remote');
  await review.waitFor("Boolean(document.querySelector('[data-setting=remote-directory]'))");
  await review.click('.pd-remote-advanced > summary');
  await review.assert("!document.querySelector('[data-setting=remote-relay]') && !document.querySelector('[data-setting=remote-webrtc]')", 'Directory mode hides legacy traffic controls even when old addresses are saved');
  await review.assert(`document.querySelector('[data-setting=remote-directory] input[type=url]').getAttribute('aria-label') === ${JSON.stringify(english ? 'Directory server URL' : '地址同步服务器')}`, 'Directory fields use the requested language');
  await review.assert("document.querySelector('[data-setting=remote-directory] input[type=password]').value === ''", 'Saved registration keys are never placed into the password field');
  await review.evaluate("document.querySelector('[data-setting=remote-directory]').scrollIntoView({block:'center'})");
  await review.screenshot(`directory-online-${locale}`);
  await review.click('[data-setting=remote-directory] button.is-primary');
  await review.waitFor('window.__directoryReview.calls.length === 1');
  await review.assert("!('directoryRegistrationToken' in window.__directoryReview.calls[0]) && window.__directoryReview.state.config.hasDirectoryRegistrationToken", 'Applying an empty secret draft preserves the saved registration key');
  await review.assert("window.__directoryReview.state.config.cloudflareMode === 'off' && !window.__directoryReview.calls.some(patch => 'cloudflareMode' in patch)", 'Applying directory settings does not start a tunnel or install software');
  await review.fill('[data-setting=remote-directory] input[type=password]', 'fixture-new-registration-key-12345678');
  await review.click('[data-setting=remote-directory] button.is-primary');
  await review.waitFor('window.__directoryReview.calls.length === 2');
  await review.assert("window.__directoryReview.calls[1].directoryRegistrationToken === 'fixture-new-registration-key-12345678' && document.querySelector('[data-setting=remote-directory] input[type=password]').value === '' && !('directoryRegistrationToken' in window.__directoryReview.state.config)", 'A replacement key is saved once and cleared from the draft');
  await review.click('[data-setting=remote-directory] button:last-child');
  await review.waitFor('window.__directoryReview.calls.length === 3');
  await review.assert("window.__directoryReview.calls[2].directoryRegistrationToken === '' && !window.__directoryReview.state.config.hasDirectoryRegistrationToken", 'Clearing a saved registration key requires the explicit clear action');
  await review.evaluate("window.__directoryReview.state.directory={status:'error',error:'Fixture directory unavailable',expiresAt:null};window.__directoryReview.publish()");
  await review.waitFor("document.querySelector('.pd-remote-advanced').textContent.includes('Fixture directory unavailable')");
  await review.viewport(760, 900);
  await review.evaluate("document.querySelector('[data-setting=remote-directory]').scrollIntoView({block:'center'})");
  await review.assert("document.documentElement.scrollWidth <= innerWidth && document.querySelector('[data-setting=remote-directory]').scrollWidth <= document.querySelector('[data-setting=remote-directory]').clientWidth + 1", 'Directory fields fit the narrow layout without horizontal overflow');
  await review.screenshot(`directory-error-narrow-${locale}`);
  // Directory mode keeps a visible way back to the legacy carriers; it only names the mode.
  await review.viewport(1440, 1000);
  await review.evaluate("document.querySelector('[data-setting=remote-directory]').scrollIntoView({block:'center'})");
  await review.assert("Boolean(document.querySelector('[data-role=directory-mode-switch] [data-action=remote-use-legacy]')) && !document.querySelector('[data-role=legacy-switch-hint]')", 'Directory mode exposes the switch back to legacy routes');
  await review.click('[data-role=directory-mode-switch] [data-action=remote-use-legacy]');
  await review.waitFor('window.__directoryReview.calls.length === 4');
  await review.assert("JSON.stringify(window.__directoryReview.calls[3]) === '{\"remoteMode\":\"legacy\"}'", 'The switch only names the mode; saved carrier settings stay untouched');
  await review.waitFor("Boolean(document.querySelector('[data-setting=remote-relay]')) && Boolean(document.querySelector('[data-setting=remote-webrtc]'))");
  await review.assert("!document.querySelector('[data-action=remote-use-legacy]') && Boolean(document.querySelector('[data-role=legacy-switch-hint]'))", 'Legacy mode hides the switch and explains what applying address sync will do');
  await review.evaluate("document.querySelector('[data-setting=remote-directory]').scrollIntoView({block:'center'})");
  await review.screenshot(`directory-legacy-${locale}`);
  await review.assert("!document.querySelector('[data-setting=remote-directory]').closest('.pd-settings-row').textContent.includes('WSS 流量中继未启用') && !document.querySelector('[data-setting=remote-directory]').closest('.pd-settings-row').textContent.includes('WSS traffic relay is disabled')", 'Legacy mode keeps its controls without claiming relaying is disabled');
}
