// Isolated Chromium regression checks; no user profile, real IPC, or visible window.
// node tests/fixtures/html-preview/native.mjs [--built] [--html <animation.html>]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const desktopRequire = createRequire(join(root, 'packages/desktop/package.json'));
const args = process.argv.slice(2);
const delay = ms => new Promise(done => setTimeout(done, ms));

if (!process.versions.electron) {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(desktopRequire('electron'), [fileURLToPath(import.meta.url), ...args], {
    cwd: root, env, windowsHide: true, stdio: 'inherit',
  });
  process.exitCode = await new Promise((done, fail) => {
    child.once('error', fail); child.once('exit', code => done(code ?? 1));
  });
} else {
  // Electron must finish evaluating its entry module before app.ready can fire.
  // In particular, awaiting app.whenReady() at module top level deadlocks startup.
  void (async () => {
  const { app, BrowserWindow, session } = desktopRequire('electron');
  mkdirSync(join(root, '_ai_work'), { recursive: true });
  const directory = mkdtempSync(join(root, '_ai_work/html-preview-native-'));
  const profile = join(directory, 'profile'); mkdirSync(profile);
  app.setPath('userData', profile);
  app.disableHardwareAcceleration();
  // Let finally report failures and choose the exit code before Electron quits.
  app.on('window-all-closed', () => {});
  const report = { status: 'running', built: args.includes('--built'), checks: [], screenshots: [] };
  const timer = setTimeout(() => { console.error('HTML preview regression deadline exceeded'); app.exit(1); }, 45000);
  const stage = message => console.log(`HTML preview: ${message}`);
  let win;
  try {
    stage('preparing isolated fixture');
    const renderer = join(root, 'packages/desktop', args.includes('--built') ? 'out/renderer' : 'src/renderer');
    const mainHtml = await readFile(join(renderer, 'index.html'), 'utf8');
    const csp = mainHtml.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i)?.[1];
    assert(csp, 'The real renderer CSP must be present');
    assert(!/script-src[^;]*unsafe-inline/.test(csp), 'The packaged main renderer stays strict');
    const shell = pathToFileURL(join(renderer, 'html-preview.html')).href;
    await readFile(fileURLToPath(shell), 'utf8');
    const secret = join(directory, 'unreadable.txt');
    await writeFile(secret, 'PREVIEW_MUST_NOT_READ_THIS');
    const secretUrl = pathToFileURL(secret).href;
    const host = join(directory, 'host.html');
    await writeFile(host, `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>html,body{margin:0;height:100%;background:#eee}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><iframe id="preview" title="HTML preview" sandbox="allow-scripts" referrerpolicy="no-referrer" src="${shell}"></iframe></body></html>`);
    stage('waiting for Electron ready');
    await app.whenReady();
    stage('Electron ready; creating hidden window');
    const unexpectedRequests = [];
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'file:///*'] }, (details, done) => {
      const disallowed = /^https?:/.test(details.url) || details.url === secretUrl;
      if (disallowed) unexpectedRequests.push(details.url);
      done({ cancel: disallowed });
    });
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    win = new BrowserWindow({
      width: 1280, height: 900, show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const evaluate = expression => win.webContents.executeJavaScript(expression, true);
    const wait = async (check, message) => {
      const end = Date.now() + 7000;
      while (Date.now() < end) { if (await check()) return; await delay(40); }
      throw new Error(`Timed out: ${message}`);
    };
    const load = async html => {
      stage('loading host and preview shell');
      await win.loadFile(host);
      if (!win.webContents.debugger.isAttached()) win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
      });
      await wait(() => Promise.resolve(win.webContents.mainFrame.frames.some(frame => frame.url === shell)), 'preview shell frame');
      await evaluate(`window.piDesktop = { marker: 'parent-only' }; document.getElementById('preview').contentWindow.postMessage(${JSON.stringify({ type: 'pi-desktop:html-preview', html })}, '*'); true`);
      stage('delivered HTML to preview shell');
      return win.webContents.mainFrame.frames.find(frame => frame.url === shell);
    };
    const screenshot = async name => {
      const file = join(directory, `${name}.png`);
      await writeFile(file, (await win.webContents.capturePage()).toPNG());
      report.screenshots.push(file);
    };
    const synthetic = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>body{margin:40px;font:20px sans-serif;background:#f3f3db;color:#234}svg{display:block;width:420px;height:180px}button,input{margin:12px}</style></head><body><h1>鹈鹕 · 动画回归</h1><svg viewBox="0 0 420 180"><g id="wheel" transform="rotate(0 90 90)"><circle cx="90" cy="90" r="60" fill="none" stroke="teal" stroke-width="8"/><path d="M30 90h120M90 30v120" stroke="orange" stroke-width="5"/></g></svg><button id="play-toggle">暂停</button><input id="speed" type="range" min="0.5" max="2" step="0.1" value="1"><output id="speed-value">1.0×</output><script>
      const state = window.__previewState = { ticks: 0, playing: true, speed: 1, violations: [], errors: [], blocked: {} };
      addEventListener('error', event => state.errors.push(event.message));
      document.addEventListener('securitypolicyviolation', event => state.violations.push({ directive: event.effectiveDirective, blocked: event.blockedURI }));
      try { parent.document.body; state.blocked.parentDom = false; } catch { state.blocked.parentDom = true; }
      try { parent.piDesktop; state.blocked.parentBridge = false; } catch { state.blocked.parentBridge = true; }
      try { localStorage.getItem('secret'); state.blocked.storage = false; } catch { state.blocked.storage = true; }
      state.blocked.node = typeof require === 'undefined' && typeof process === 'undefined';
      state.blocked.ownBridge = typeof window.piDesktop === 'undefined';
      function frame() { if (state.playing) { state.ticks++; document.getElementById('wheel').setAttribute('transform', 'rotate(' + state.ticks * state.speed + ' 90 90)'); } requestAnimationFrame(frame); }
      requestAnimationFrame(frame);
      document.getElementById('play-toggle').onclick = () => { state.playing = !state.playing; };
      document.getElementById('speed').oninput = event => { state.speed = Number(event.target.value); document.getElementById('speed-value').value = state.speed.toFixed(1) + '×'; };
      Promise.all([${JSON.stringify(secretUrl)}, 'https://preview.invalid/fetch'].map(url => fetch(url).then(() => false, () => true))).then(values => state.fetchBlocked = values);
      const script = document.createElement('script'); script.src = 'https://preview.invalid/blocked.js'; document.body.append(script);
      const nested = document.createElement('iframe'); nested.src = 'https://preview.invalid/frame'; document.body.append(nested);
    </script></body></html>`;
    let frame = await load(synthetic);
    let child = expression => frame.executeJavaScript(expression, true);
    await wait(() => child('Boolean(window.__previewState?.ticks > 3 && window.__previewState?.fetchBlocked)'), 'inline script and animation frames');
    stage('synthetic animation started; checking isolation');
    const security = await child('window.__previewState');
    assert.deepEqual(security.blocked, { parentDom: true, parentBridge: true, storage: true, node: true, ownBridge: true });
    assert.deepEqual(security.fetchBlocked, [true, true]);
    await wait(async () => (await child('window.__previewState.violations')).some(item => item.directive === 'frame-src'), 'nested frame CSP violation');
    const violations = await child('window.__previewState.violations');
    assert(violations.filter(item => item.directive === 'connect-src').length >= 2, 'Both file and network fetches are denied by the document CSP');
    assert(violations.some(item => item.directive === 'script-src-elem' || item.directive === 'script-src'), 'External scripts remain blocked after document.write');
    assert.deepEqual(unexpectedRequests, [], 'Blocked resources never reach the session request handler');
    report.checks.push('Inline JavaScript, requestAnimationFrame and Chinese SVG render under the real production parent CSP');
    report.checks.push('Opaque iframe blocks parent DOM, application bridge, Node globals and localStorage');
    report.checks.push('Preview CSP survives document.write and blocks file/network fetch, external scripts and nested frames');
    await child(`document.getElementById('play-toggle').click(); true`);
    const stopped = await child('window.__previewState.ticks'); await delay(180);
    assert.equal(await child('window.__previewState.ticks'), stopped);
    await child(`document.getElementById('play-toggle').click(); document.getElementById('speed').value = '1.7'; document.getElementById('speed').dispatchEvent(new Event('input', { bubbles: true })); true`);
    await wait(async () => (await child('window.__previewState.ticks')) > stopped + 3, 'resumed animation');
    assert.equal(await child(`document.getElementById('speed-value').value`), '1.7×');
    assert.deepEqual(await child('window.__previewState.errors'), []);
    report.checks.push('Pause, resume and speed controls work');
    await evaluate(`const probe = document.createElement('script'); probe.textContent = 'window.__inlineHostRan = true'; document.body.append(probe); true`);
    assert.equal(await evaluate('Boolean(window.__inlineHostRan)'), false, 'Main renderer inline JavaScript stays blocked');
    report.checks.push('Main renderer inline scripts are still prohibited');
    await screenshot('synthetic-preview');

    const htmlIndex = args.indexOf('--html');
    if (htmlIndex !== -1) {
      stage('checking supplied HTML animation');
      assert(args[htmlIndex + 1], '--html requires a file path');
      frame = await load(await readFile(resolve(args[htmlIndex + 1]), 'utf8'));
      child = expression => frame.executeJavaScript(expression, true);
      await wait(() => child(`Boolean(document.getElementById('rear-spokes')?.getAttribute('transform'))`), 'example inline SVG animation');
      assert.equal(await child('document.hidden'), false, 'The hidden test window must still expose an active document');
      const first = await child(`document.getElementById('rear-spokes').getAttribute('transform')`);
      await delay(180);
      assert.notEqual(await child(`document.getElementById('rear-spokes').getAttribute('transform')`), first);
      await child(`document.getElementById('play-toggle').click(); true`);
      const paused = await child(`document.getElementById('rear-spokes').getAttribute('transform')`);
      await delay(180);
      assert.equal(await child(`document.getElementById('rear-spokes').getAttribute('transform')`), paused);
      assert.equal(await child(`document.getElementById('play-toggle').getAttribute('aria-pressed')`), 'true');
      await child(`document.getElementById('speed').value = '1.8'; document.getElementById('speed').dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('play-toggle').click(); true`);
      await wait(async () => (await child(`document.getElementById('rear-spokes').getAttribute('transform')`)) !== paused, 'example resumed animation');
      assert.equal(await child(`document.getElementById('speed-value').value`), '1.8×');
      await screenshot('example-animation');
      report.checks.push('Provided pelican example animates, pauses, resumes and updates its speed');
    }
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed'; report.error = error.stack ?? String(error); process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    await writeFile(join(directory, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, directory }, null, 2));
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(process.exitCode ?? 0);
  }
  })().catch(error => {
    console.error(error.stack ?? error);
    desktopRequire('electron').app.exit(1);
  });
}
