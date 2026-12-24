// Regression: file links inside assistant text must open around conversation completion.
// The first settle of a new conversation assigns its session file path (null -> path) and
// relocates the settled reply; the preview dialog survives that resync, and a click pressed
// just before the swap still opens (press rescue).
// Run after the renderer build: node tests/fixtures/model-settings/run.mjs --run --scenario=../file-changes/resultFileLinks.mjs
export default async function linkRepro(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  // Install bridge methods the fixture lacks (previewResultFile/openResultFile/revealResultFile).
  await review.reloadWithFixture(`
    const real = window.piDesktop;
    const getInfo = real.getAppInfo.bind(real);
    real.getAppInfo = async () => ({ ...await getInfo(), windowMode: 'pane' });
    const previews = window.__linkPreviews = { calls: [] };
    window.piDesktop = new Proxy(real, {
      get(target, key) {
        if (key === 'previewResultFile') return async (t) => {
          previews.calls.push({ path: t.path, line: t.line, cwd: t.cwd });
          return { kind: 'text', path: 'C:\\\\renderer-review\\\\project\\\\' + t.path.replace(/\\\\/g, '/'), name: (t.path.split('/').at(-1) ?? t.path), size: 128, text: Array.from({ length: 80 }, (_, i) => 'line ' + (i + 1)).join('\\n'), truncated: false };
        };
        if (key === 'openResultFile' || key === 'revealResultFile') return async () => {};
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
  `);
  await review.evaluate(`(() => {
    const fixture = window.__modelReview;
    const state = window.__repro = {};
    state.startRun = () => {
      const now = Date.now();
      const run = { id: 'run-1', startedAt: now, finishedAt: null, status: 'running' };
      Object.assign(fixture.snapshot, {
        sessionId: 'link-session', status: 'busy',
        messages: [
          { id: 'u1', order: 0, runId: run.id, role: 'user', status: 'done', text: '帮我看看这些文件' },
          { id: 'a1', order: 1, runId: run.id, role: 'assistant', status: 'streaming', text: '我查看了 src/engine.ts:42 和 \\\`lib/utils.js\\\` 的内容，问题在函数入口。' },
        ],
        activities: [], runs: [run], fileChanges: [], fileChangeTurns: [], fileChangeActiveRunId: null, historyTotal: 2, error: null,
      });
      fixture.emitAgent({ ...structuredClone(fixture.snapshot), type: 'ready' });
      fixture.emitAgent({ type: 'status', status: 'busy' });
    };
    state.settle = () => {
      const now = Date.now();
      const run = { id: 'run-1', startedAt: now - 30000, finishedAt: now, status: 'completed' };
      Object.assign(fixture.snapshot, {
        sessionPath: 'C:\\\\renderer-review\\\\link-session.jsonl', status: 'idle',
        messages: [
          { id: 'u1', order: 0, runId: run.id, role: 'user', status: 'done', text: '帮我看看这些文件' },
          { id: 'a1-persisted', order: 1, runId: run.id, role: 'assistant', status: 'done', text: '我查看了 src/engine.ts:42 和 \\\`lib/utils.js\\\` 的内容，问题在函数入口。' },
        ],
        runs: [run], fileChangeActiveRunId: null,
      });
      fixture.emitAgent({ ...structuredClone(fixture.snapshot), type: 'ready' });
      fixture.emitAgent({ type: 'status', status: 'idle' });
    };
    fixture.snapshot.sessionPath = null; // brand-new conversation: no session file yet
    state.startRun();
  })()`);
  const link = '.pd-result-file-link[data-result-file="src/engine.ts"]';
  const preview = 'dialog.pd-result-file-preview[open]';
  const ready = `Boolean(document.querySelector('${preview} [data-location-line="42"]'))`;
  const close = async () => {
    await review.key('Escape');
    await review.waitFor(`!document.querySelector('${preview}')`);
  };
  await review.waitFor(`Boolean(document.querySelector('${link}'))`);

  // 1) Open the preview DURING the run, then the run settles (sessionPath appears for the first time).
  await review.click(link);
  await review.waitFor(ready);
  await review.evaluate(`window.__repro.first = document.querySelector('${preview}'); window.__repro.settle()`);
  await review.settle();
  await review.assert(`${ready} && document.querySelector('${preview}') === window.__repro.first && window.__repro.first.contains(document.activeElement) && window.__linkPreviews.calls.length === 1`, 'The first session file assignment keeps the active dialog, focused control and line 42 without rereading');
  await review.screenshot('result-file-link-first-settle');

  // 2) Escape still closes the preview and a fresh click reopens it.
  await close();
  await review.click(link);
  await review.waitFor(ready);
  await review.assert('window.__linkPreviews.calls.length === 2', 'Reopening the settled link reads the file again');
  await close();

  // 3) Click racing the settle itself: mousedown on the link, settle fires, mouseup.
  await review.evaluate('window.__modelReview.snapshot.sessionPath = null; window.__repro.startRun()');
  await review.settle();
  await review.waitFor(`Boolean(document.querySelector('${link}'))`);
  const point = await review.evaluate(`(() => { const e = document.querySelector('${link}'); window.__repro.pressed = e; const b = e.getBoundingClientRect(); return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }; })()`);
  await review.mouseDown(point.x, point.y);
  await review.evaluate('window.__repro.settle()');
  await review.settle();
  await review.assert(`!window.__repro.pressed.isConnected && Boolean(document.querySelector('${link}'))`, 'Settlement replaces the pressed anchor before pointer release');
  await review.mouseUp();
  await review.waitFor(ready);
  await review.assert('window.__linkPreviews.calls.length === 3', 'A press split across first settlement opens exactly one preview');
  await close();

  // 4) Later settlement in the same session must not disturb the preview either.
  await review.evaluate('window.__repro.startRun()');
  await review.settle();
  await review.click(link);
  await review.waitFor(ready);
  await review.evaluate(`window.__repro.last = document.querySelector('${preview}'); window.__repro.settle()`);
  await review.settle();
  await review.assert(`${ready} && document.querySelector('${preview}') === window.__repro.last && window.__linkPreviews.calls.length === 4 && window.__linkPreviews.calls.every(call => call.path === 'src/engine.ts' && call.line === 42 && call.cwd === window.__modelReview.snapshot.cwd)`, 'The later settle preserves the same file, workspace and location without extra calls');
  await close();
}
