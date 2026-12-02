// Hidden, isolated Electron check of the actual HTML container and preload.
// Run after pnpm build: node tests/fixtures/result-files/html-container-smoke.cjs
// Optional PI_HTML_PREVIEW_SAMPLE points to a private, self-contained sample.
const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const { mkdirSync } = require('node:fs');
const { mkdir, mkdtemp, readFile, writeFile, rm } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { dirname, join, resolve, relative, sep } = require('node:path');
const { promisify } = require('node:util');
const root = resolve(__dirname, '../../..');
const delay = ms => new Promise(done => setTimeout(done, ms));

async function launch() {
  const desktopRequire = createRequire(join(root, 'packages/desktop/package.json'));
  const viteRequire = createRequire(desktopRequire.resolve('vite'));
  const esbuild = viteRequire('esbuild');
  const outputRoot = join(root, 'out/review/html-container');
  await mkdir(outputRoot, { recursive: true });
  const directory = await mkdtemp(join(outputRoot, 'run-'));
  const profile = join(directory, 'profile');
  const html = await readFile(join(root, 'packages/desktop/src/renderer/index.html'), 'utf8');
  const csp = html.match(/content="(default-src[^\"]+)"/)[1];
  await writeFile(join(directory, 'html-preview.html'), await readFile(join(root, 'packages/desktop/src/renderer/html-preview.html')));
  await writeFile(join(directory, 'probe.js'), 'window.externalScriptExecuted = true;');
  await writeFile(join(directory, 'index.html'), `<!doctype html><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>html,body,#root { margin:0;width:100%;height:100% } iframe { display:block;width:100%;height:100%;border:0 }</style><div id="root"></div><script type="module" src="./harness.js"></script>`);
  const entry = join(directory, 'harness.tsx');
  await writeFile(entry, `import React from ${JSON.stringify(desktopRequire.resolve('react'))};
    import { createRoot } from ${JSON.stringify(desktopRequire.resolve('react-dom/client'))};
    import { HtmlFilePreview } from ${JSON.stringify(join(root, 'packages/ui/src/components/HtmlFilePreview.tsx'))};
    const root = createRoot(document.getElementById('root'));
    window.renderPreview = (html, key = 'preview') => root.render(<HtmlFilePreview key={key} html={html} title="Preview smoke" />);
    window.previewMessages = [];
    addEventListener('message', event => window.previewMessages.push(event.data));`);
  await esbuild.build({ entryPoints: [entry], outfile: join(directory, 'harness.js'), bundle: true, platform: 'browser', format: 'esm', jsx: 'automatic', jsxImportSource: 'react', nodePaths: [join(root, 'packages/ui/node_modules')], logLevel: 'silent' });
  await esbuild.build({ entryPoints: [join(root, 'packages/desktop/src/main/externalLinks.ts')], outfile: join(directory, 'externalLinks.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' });
  const env = { ...process.env, PI_HTML_CONTAINER_ROOT: directory }; delete env.ELECTRON_RUN_AS_NODE;
  let child, timeout, timedOut = false;
  try {
    child = spawn(desktopRequire('electron'), [__filename, '--disable-gpu', `--user-data-dir=${profile}`, `--disk-cache-dir=${join(profile, 'cache')}`], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', chunk => process.stdout.write(chunk));
    child.stderr.on('data', chunk => process.stderr.write(chunk));
    const closed = new Promise((done, reject) => { child.once('error', reject); child.once('close', code => done(code)); });
    timeout = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') void promisify(execFile)('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).catch(() => {});
      else child.kill('SIGKILL');
    }, 35_000);
    assert.equal(await closed, 0, 'Hidden HTML container smoke failed');
    assert(!timedOut, 'Hidden HTML container smoke timed out');
    console.log(JSON.stringify({ outputDirectory: relative(root, directory), profileRemoved: true }));
  } finally {
    clearTimeout(timeout);
    const target = resolve(profile);
    assert.equal(dirname(target), directory);
    assert(relative(outputRoot, directory).startsWith('run-') && !relative(outputRoot, directory).includes(sep));
    await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

async function smoke() {
  const { app, BrowserWindow, shell, session } = require('electron');
  const directory = process.env.PI_HTML_CONTAINER_ROOT;
  assert(directory, 'Start this fixture with Node');
  mkdirSync(join(directory, 'profile'), { recursive: true });
  app.setPath('userData', join(directory, 'profile'));
  app.setPath('sessionData', join(directory, 'profile'));
  app.disableHardwareAcceleration();
  let win, exitCode = 1;
  const report = { checks: {}, externalCalls: [], outboundRequests: [], consoleErrors: [] };
  const originalOpen = shell.openExternal;
  shell.openExternal = async url => { report.externalCalls.push(url); };
  const waitFor = async (fn, label) => {
    const end = Date.now() + 6000;
    while (Date.now() < end) { try { if (await Promise.race([fn(), delay(500).then(() => false)])) return; } catch {} await delay(30); }
    throw new Error(`Timed out: ${label}`);
  };
  const childFrame = () => win.webContents.mainFrame.frames[0];
  try {
    await app.whenReady();
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const remote = /^https?:/.test(details.url);
      if (remote) report.outboundRequests.push(details.url);
      callback({ cancel: remote });
    });
    win = new BrowserWindow({ show: false, width: 1100, height: 900, webPreferences: {
      preload: join(root, 'packages/desktop/out/preload/index.mjs'), contextIsolation: true, sandbox: false, nodeIntegration: false, backgroundThrottling: false, offscreen: true,
    } });
    win.webContents.on('console-message', event => { if (event.level === 'error') report.consoleErrors.push(event.message); });
    require(join(directory, 'externalLinks.cjs')).guardExternalNavigation(win.webContents);
    await win.loadFile(join(directory, 'index.html'));
    console.log('html smoke: host loaded');
    await waitFor(() => win.webContents.executeJavaScript('typeof renderPreview === "function"'), 'React harness');
    assert.equal(await win.webContents.executeJavaScript('typeof piDesktop.previewResultFile'), 'function');
    const payload = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src * data: blob: 'unsafe-inline' 'unsafe-eval'"></head><body><canvas id="canvas" width="60" height="60"></canvas><script>
      window.probe = { bridge: typeof window.piDesktop, require: typeof require, process: typeof process, frames: 0, violations: [] };
      document.addEventListener('securitypolicyviolation', event => probe.violations.push(event.violatedDirective));
      try { probe.parentBridge = typeof parent.piDesktop; } catch { probe.parentBlocked = true; }
      try { top.location.href = 'https://example.invalid/top'; } catch { probe.topBlocked = true; }
      probe.popupBlocked = window.open('https://example.invalid/popup') === null;
      fetch('https://example.invalid/fetch').then(() => probe.fetchAllowed = true).catch(() => probe.fetchBlocked = true);
      const image = new Image(); image.src = 'https://example.invalid/image';
      const script = document.createElement('script'); script.src = './probe.js'; document.head.append(script);
      const ctx = document.getElementById('canvas').getContext('2d'); ctx.fillStyle = 'red'; ctx.fillRect(0,0,60,60);
      probe.pixel = Array.from(ctx.getImageData(0,0,1,1).data);
      function animate() { probe.frames++; requestAnimationFrame(animate); } requestAnimationFrame(animate);
    </script></body></html>`;
    await win.webContents.executeJavaScript(`renderPreview(${JSON.stringify(payload)})`);
    console.log('html smoke: probe mounted');
    await waitFor(() => childFrame()?.executeJavaScript('window.probe?.frames > 2 && window.probe?.fetchBlocked'), 'script/canvas in sandbox');
    await delay(150);
    const result = await childFrame().executeJavaScript('({...probe, externalScriptExecuted: window.externalScriptExecuted === true, origin: origin})');
    assert.equal(result.bridge, 'undefined'); assert.equal(result.require, 'undefined'); assert.equal(result.process, 'undefined');
    assert.equal(result.parentBlocked, true); assert.equal(result.topBlocked, true); assert.equal(result.popupBlocked, true);
    assert.equal(result.origin, 'null'); assert.deepEqual(result.pixel, [255, 0, 0, 255]);
    assert.equal(result.externalScriptExecuted, false);
    assert.equal(result.fetchBlocked, true); assert.deepEqual(report.outboundRequests, []); assert.deepEqual(report.externalCalls, []);
    report.checks.isolation = result;
    const containerUrl = childFrame().url;
    await childFrame().executeJavaScript('location.href = "https://example.invalid/self-navigation"; true');
    await delay(100);
    assert.equal(childFrame().url, containerUrl, 'the HTML document must remain inside its container');
    assert.deepEqual(report.outboundRequests, []);
    assert.deepEqual(report.externalCalls, []);
    report.checks.selfNavigationBlocked = true;
    // A new React key is the caller's supported reload contract.
    await win.webContents.executeJavaScript(`renderPreview('<h1 id="fresh">Refreshed</h1>', 'refresh')`);
    await waitFor(() => childFrame()?.executeJavaScript('document.getElementById("fresh")?.textContent === "Refreshed"'), 'refresh');
    report.checks.refresh = true;
    if (process.env.PI_HTML_PREVIEW_SAMPLE) {
      const sample = await readFile(process.env.PI_HTML_PREVIEW_SAMPLE, 'utf8');
      await win.webContents.executeJavaScript(`renderPreview(${JSON.stringify(sample)}, 'sample')`);
      await waitFor(() => childFrame()?.executeJavaScript('Boolean(document.getElementById("rear-spokes")?.getAttribute("transform"))'), 'sample SVG animation');
      const first = await childFrame().executeJavaScript('document.getElementById("rear-spokes").getAttribute("transform")');
      await delay(150);
      const second = await childFrame().executeJavaScript('document.getElementById("rear-spokes").getAttribute("transform")');
      assert.notEqual(first, second, 'Sample spokes must animate');
      await childFrame().executeJavaScript('document.getElementById("play-toggle").click()');
      const paused = await childFrame().executeJavaScript('document.getElementById("rear-spokes").getAttribute("transform")');
      await delay(150);
      assert.equal(await childFrame().executeJavaScript('document.getElementById("rear-spokes").getAttribute("transform")'), paused);
      const screenshot = await win.webContents.capturePage();
      const bitmap = screenshot.toBitmap();
      assert(bitmap.some((value, index) => index % 4 !== 3 && value < 220), 'Screenshot must contain rendered content');
      await writeFile(join(directory, 'sample.png'), screenshot.toPNG());
      report.checks.sampleAnimationAndPause = true;
    }
    assert.equal(win.isVisible(), false);
    report.checks.hiddenWindow = true;
    report.status = 'passed'; exitCode = 0;
    console.log(JSON.stringify({ status: report.status, checks: report.checks }));
  } catch (error) {
    report.status = 'failed'; report.error = String(error); console.error(error);
  } finally {
    await writeFile(join(directory, 'report.json'), JSON.stringify(report, null, 2));
    if (win && !win.isDestroyed()) win.destroy();
    shell.openExternal = originalOpen;
    app.exit(exitCode);
  }
}
if (process.versions.electron) void smoke().catch(error => { console.error(error); require('electron').app.exit(1); });
else void launch().catch(error => { console.error(error); process.exitCode = 1; });
