// node tests/fixtures/model-settings/run.mjs --run --scenario=../conversation-process/session-release.mjs
// Observe objects delivered to the app, after the bridge has cloned the fixture.
function install(preload) {
  const fixture = window.__modelReview;
  const bridge = window.piDesktop;
  const tracked = [];
  const data = n => {
    const sessionId = 'history-' + n;
    const messages = Array.from({ length: n % 2 ? 48 : 56 }, (_, i) => ({
      id: sessionId + '-' + i, order: i, role: i % 2 ? 'assistant' : 'user', status: 'done',
      text: '第 ' + i + ' 条内容' + (i === 47 ? '，查找标记' : ''),
    }));
    return { sessionId, sessionPath: sessionId + '.jsonl', messages, historyTotal: messages.length, status: 'idle', activities: [], runs: [] };
  };
  const remember = snapshot => {
    if (snapshot.sessionId?.startsWith('history-')) {
      tracked.push({ session: snapshot.sessionId, ref: new WeakRef(snapshot.messages[0]) });
    }
  };
  if (preload) Object.assign(fixture.snapshot, data(0));
  const snapshot = bridge.getAgentSnapshot;
  bridge.getAgentSnapshot = async (...args) => {
    const value = await snapshot(...args);
    remember(value);
    return value;
  };
  const subscribe = bridge.onAgentEvent;
  bridge.onAgentEvent = listener => subscribe(envelope => {
    if (envelope.event.type === 'ready') remember(envelope.event);
    return listener(envelope);
  });
  window.__historyRelease = {
    publish(n) {
      fixture.emitAgent({ ...fixture.snapshot, ...data(n), type: 'ready' });
      fixture.emitAgent({ type: 'status', status: 'idle' });
    },
    live: () => tracked.filter(row => row.ref.deref()).map(row => row.session),
  };
}

export default async function sessionRelease(review) {
  for (const preload of [false, true]) {
    await review.reloadWithFixture('(' + install.toString() + ')(' + preload + ');');
    await review.reducedMotion(true);
    for (let n = preload ? 0 : 1; n <= 8; n++) {
      if (n) await review.evaluate('__historyRelease.publish(' + n + ')');
      const last = n % 2 ? 47 : 55;
      await review.waitFor('!!document.querySelector("[data-message-id=history-' + n + '-' + last + ']")');
      if (n === 2) {
        await review.key('f', { ctrl: true });
        await review.fill('.pd-transcript-find-input', '查找标记');
        await review.waitFor('document.querySelector(".pd-transcript-find-count")?.textContent === "1/1"');
      }
      if (n === 3) await review.waitFor('!document.querySelector(".pd-transcript-find-input")');
      if (n === 4) {
        // Retain a not-yet-started Find callback the way a busy browser can.
        // The next navigation must cancel it, even with an empty query.
        await review.evaluate(`(() => {
          const request = window.requestIdleCallback.bind(window);
          const cancel = window.cancelIdleCallback.bind(window);
          const pending = new Map();
          let id = 0;
          window.requestIdleCallback = (run, options) => {
            if (options?.timeout) return request(run, options);
            pending.set(--id, run);
            return id;
          };
          window.cancelIdleCallback = key => { if (!pending.delete(key)) cancel(key); };
          __historyRelease.pending = pending;
          __historyRelease.restore = () => {
            window.requestIdleCallback = request;
            window.cancelIdleCallback = cancel;
          };
        })()`);
        await review.key('f', { ctrl: true });
        await review.waitFor('__historyRelease.pending.size === 1');
      }
      if (n === 5) {
        await review.waitFor('!document.querySelector(".pd-transcript-find-input") && !__historyRelease.pending.size');
        await review.evaluate('__historyRelease.restore()');
      }
      await review.settle();
    }
    await review.collectGarbage();
    await review.settle();
    await review.collectGarbage();
    await review.record('retained-history-' + preload, '__historyRelease.live()');
    await review.assert('__historyRelease.live().includes("history-8")', 'The test observes the active transcript');
    await review.assert('__historyRelease.live().every(id => id === "history-8")', 'Initial and closed-search transcripts are released');
  }
}
