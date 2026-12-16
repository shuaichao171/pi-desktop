// Prepare without launching: node tests/fixtures/session-loading/scenarios.mjs --check
// Run built renderer: node tests/fixtures/model-settings/run.mjs --run --scenario=../session-loading/scenarios.mjs
// Every navigation stage is released explicitly so a transient reset must paint.
function installSessionLoadingFixture() {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const clone = value => structuredClone(value);
  const cwd = 'C:/session-loading/project';
  const turnCount = id => id === 'long' ? 32 : 4;
  const sessions = ['first', 'second', 'long'].map((id, index) => ({
    id, path: cwd + '/' + id + '.jsonl', name: ['第一段历史对话', '第二段历史对话', '较长的历史对话'][index],
    firstMessage: '历史内容：' + id, messageCount: turnCount(id) * 2, modified: '2026-09-27T00:00:00Z',
  }));
  const state = window.__sessionLoadingReview = { cwd, sessions, phase: 'idle', gates: {}, samples: [], sampling: false };
  // Both sessions share the first turn's entry ids, like sessions forked from
  // the same history. The reader's disclosure choice must not cross that boundary.
  const messages = id => Array.from({ length: turnCount(id) }, (_, index) => [
    { id: index ? id + '-user-' + index : 'shared-user', order: index * 3, role: 'user', text: id + ' 的第 ' + (index + 1) + ' 个问题', status: 'done' },
    { id: index ? id + '-assistant-' + index : 'shared-answer', order: index * 3 + 2, role: 'assistant', text: `**${id}** 的历史回复。\n\n` + '切换时输入框应保持在底部，已经显示的正文不应该重新挂载。\n\n'.repeat(8), status: 'done' },
  ]).flat();
  const content = id => ({
    messages: messages(id),
    activities: [{ id: 'shared-tool', order: 1, tool: 'read', title: 'read(test.txt)', detail: 'Process from ' + id, status: 'done' }],
    runs: [], fileChanges: [], historyTotal: turnCount(id) * 2 + 1,
  });
  const setSnapshot = session => Object.assign(fixture.snapshot, {
    cwd, sessionId: session.id, sessionPath: session.path, ...content(session.id),
    queuedCount: 0, queuedMessages: [], status: 'idle', error: null,
  });
  const gate = name => {
    if (!state.gates[name]) {
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      state.gates[name] = { promise, resolve };
    }
    return state.gates[name].promise;
  };
  state.release = name => {
    if (!state.gates[name]) throw new Error('Navigation has not reached gate: ' + name);
    state.gates[name].resolve();
    delete state.gates[name];
  };
  state.beginSamples = () => {
    state.samples = [];
    state.sampling = true;
    const sample = () => {
      if (!state.sampling) return;
      const rect = document.querySelector('.pd-composer-shell')?.getBoundingClientRect();
      if (rect) state.samples.push({ phase: state.phase, top: rect.top, bottom: rect.bottom, width: rect.width,
        centered: Boolean(document.querySelector('.pd-main.is-empty')), context: Boolean(document.querySelector('.pd-composer-context')) });
      requestAnimationFrame(sample);
    };
    sample();
  };
  const navigate = async session => {
    state.phase = 'before-reset';
    await gate('reset');
    state.phase = 'reset';
    fixture.emitAgent({ type: 'reset', cwd });
    fixture.emitAgent({ type: 'status', status: 'starting' });
    await gate('ready');
    state.phase = 'ready';
    setSnapshot(session);
    state.holdRefresh = true;
    fixture.emitAgent({ ...clone(fixture.snapshot), type: 'ready' });
    fixture.emitAgent({ type: 'status', status: 'idle' });
  };
  bridge.getDefaultWorkspace = async () => 'C:/session-loading/home';
  bridge.listWorkspaces = async () => [cwd];
  bridge.listConversationWorkspaces = async () => [];
  bridge.listPinnedWorkspaces = async () => [];
  bridge.listSessionGroups = async () => [];
  bridge.listSessions = async () => {
    if (state.holdRefresh) {
      state.phase = 'refresh';
      await gate('refresh');
      state.holdRefresh = false;
      state.phase = 'complete';
    }
    return clone(sessions);
  };
  bridge.peekSession = async (_workspace, path) => {
    const session = sessions.find(item => item.path === path);
    if (!session) return null;
    await gate('peek');
    return content(session.id);
  };
  bridge.switchSession = async path => {
    const session = sessions.find(item => item.path === path);
    if (!session) throw new Error('Unknown fixture session: ' + path);
    await navigate(session);
  };
  bridge.getWorkspaceBranches = async () => ({ isRepository: false, current: null, detached: false, branches: [] });
  bridge.getWorkspaceGitStatus = async () => ({ isRepository: false, branch: null, entries: [], truncated: false });
  setSnapshot(sessions[0]);
}

export default async function sessionLoadingScenarios(review) {
  const state = 'window.__sessionLoadingReview';
  const q = JSON.stringify;
  const row = id => `.pd-session-item[data-session-path="C:/session-loading/project/${id}.jsonl"] .pd-session-row`;
  const ready = id => `window.__modelReview.snapshot.sessionId === ${q(id)} && !document.querySelector('.pd-session-loading') && document.querySelector(${q(row('first'))})?.disabled === false`;
  const bottomLayout = `!document.querySelector('.pd-main.is-empty') && !document.querySelector('.pd-composer-context')`;
  const answer = id => `document.querySelector(${q(`[data-message-id="${id}-assistant-3"] [data-message-body] strong`)})`;
  const summary = `document.querySelector('.pd-conversation-turn button.pd-turn-summary')`;
  const scroll = `document.querySelector('.pd-transcript')`;
  async function advance(name, nextPhase) {
    await review.evaluate(`${state}.release(${q(name)})`);
    await review.waitFor(`${state}.phase === ${q(nextPhase)}`);
    await review.settle();
  }
  async function assertBottom(stage) {
    await review.assert(`${bottomLayout} && (() => { const samples=${state}.samples; return samples.length > 0 && samples.every(sample => !sample.centered && !sample.context) && Math.max(...samples.map(sample => sample.top)) - Math.min(...samples.map(sample => sample.top)) <= 1; })()`, stage);
  }
  await review.waitFor('window.__modelReview?.ready === true');
  await review.viewport(1440, 1000);
  await review.reducedMotion(true);
  await review.reloadWithFixture(`(${installSessionLoadingFixture.toString()})()`);
  await review.waitFor(`document.querySelector('[data-message-id="first-assistant-3"]') && ${ready('first')}`);
  await review.waitFor(`Boolean(document.querySelector(${q(row('second'))}))`);
  await review.screenshot('session-loading-history-before');
  await review.click('.pd-conversation-turn button.pd-turn-summary');
  await review.assert(`${summary}?.getAttribute('aria-expanded') === 'true'`, 'The source turn is explicitly expanded');
  await review.evaluate(`(() => {
    const transcript = ${scroll};
    const anchor = document.querySelector('[data-message-id="first-user-2"]');
    transcript.scrollTop += anchor.getBoundingClientRect().top - transcript.getBoundingClientRect().top - 24;
    transcript.dispatchEvent(new Event('scroll'));
    ${state}.anchorOffset = anchor.getBoundingClientRect().top - transcript.getBoundingClientRect().top;
    ${state}.sourceNode = ${answer('first')};
  })()`);

  // First pass: cold switch (no cached preview) — instant selection while the
  // previous conversation stays painted (keep-over) under the slim switching bar.
  // Second pass: warm switch-back — keep-warm preview paints the target instantly.
  for (const [width, target, mode] of [[1440, 'second', 'cold'], [900, 'first', 'warm']]) {
    const painted = mode === 'cold' ? 'first' : target;
    await review.viewport(width, 1000);
    await review.evaluate(`${state}.beginSamples()`);
    await review.click(row(target));
    await review.waitFor(`${state}.phase === 'before-reset'`);
    await review.assert(`document.querySelector(${q(row(target))})?.getAttribute('aria-current') === 'page'`, `zcode instant selection: the ${mode} switch highlights ${target} the moment the click lands`);
    if (mode === 'cold') {
      await review.assert(`!document.querySelector('.pd-session-loading') && Boolean(document.querySelector('.pd-message-row')) && Boolean(document.querySelector('.pd-session-switching'))`, `a cold swap keeps the previous conversation under the slim switching bar before reset at ${width}px`);
    } else {
      await review.assert(`!document.querySelector('.pd-session-loading') && Boolean(document.querySelector('.pd-message-row')) && Boolean(document.querySelector('.pd-session-switching'))`, `a warm switch-back paints the cached conversation instantly with the slim switching bar at ${width}px`);
    }
    await review.assert(`${answer(painted)} !== null`, `The ${mode} switch paints the expected transcript before reset`);
    if (mode === 'cold') await review.assert(`${answer(painted)} === ${state}.sourceNode`, 'Changing the cold selection reuses the previous Markdown DOM');
    if (mode === 'warm') await review.assert(`Math.abs(document.querySelector('[data-message-id="first-user-2"]').getBoundingClientRect().top - ${scroll}.getBoundingClientRect().top - ${state}.anchorOffset) <= 2`, 'A warm preview restores the remembered reading row');
    await review.evaluate(`${state}.paintedNode = ${answer(painted)}; ${state}.paintedScrollTop = ${scroll}.scrollTop;`);
    await assertBottom(`Composer remains at the bottom before reset at ${width}px`);
    await advance('reset', 'reset');
    if (mode === 'cold') {
      await review.assert(`!document.querySelector('.pd-session-loading') && Boolean(document.querySelector('.pd-session-switching')) && document.querySelector(${q(row(target))})?.getAttribute('aria-current') === 'page'`, `the delayed reset keeps the switching bar and the optimistic selection at ${width}px`);
    } else {
      await review.assert(`!document.querySelector('.pd-session-loading') && Boolean(document.querySelector('.pd-message-row'))`, `the delayed reset keeps the painted preview at ${width}px`);
    }
    await review.assert(`${answer(painted)} === ${state}.paintedNode`, `A delayed ${mode} reset keeps the already painted Markdown DOM`);
    await review.assert(`Math.abs(${scroll}.scrollTop - ${state}.paintedScrollTop) <= 2`, `A delayed ${mode} reset leaves the painted reading position alone`);
    if (mode === 'cold') await review.assert(`${summary}?.getAttribute('aria-expanded') === 'true'`, 'Cold keep-over preserves the source turn disclosure across reset');
    await assertBottom(`Reset never centers the composer or adds the new-conversation project header at ${width}px`);
    await review.screenshot(`session-loading-${mode}-reset-${width}`);
    if (mode === 'cold') {
      await review.evaluate(`${state}.release('peek')`);
      await review.waitFor(`Boolean(${answer(target)})`);
      await review.settle();
      await review.assert(`${summary}?.getAttribute('aria-expanded') === 'false'`, 'The target preview does not inherit disclosure state for shared turn ids');
      await review.evaluate(`${state}.paintedNode = ${answer(target)}; ${state}.paintedScrollTop = ${scroll}.scrollTop;`);
    }
    await advance('ready', 'refresh');
    await review.assert(`${answer(target)} === ${state}.paintedNode && !document.querySelector('.pd-session-loading')`, `The matching ${mode} ready reuses the target Markdown DOM`);
    await review.assert(`Math.abs(${scroll}.scrollTop - ${state}.paintedScrollTop) <= 2`, `The matching ${mode} ready does not restore the same position twice`);
    await assertBottom(`Ready history keeps the same composer position while sidebar refresh is pending at ${width}px`);
    await advance('refresh', 'complete');
    await review.waitFor(ready(target));
    await review.settle();
    await review.evaluate(`${state}.sampling = false`);
    await assertBottom(`Every painted frame remains at the same bottom composer position across history navigation at ${width}px`);
    await review.record(`session-loading-history-frames-${width}`, `${state}.samples`);
    await review.screenshot(`session-loading-ready-${width}`);
  }

  // A medium-length session is windowed on its first cold paint, not just
  // after loading several more pages. Its offscreen reading anchor still restores.
  // The docked summary reserves 300px. Leave the transcript its 52px left
  // gutter so the conversation rail is present for the offscreen jump.
  await review.viewport(1680, 1000);
  const endOfLong = `document.querySelector('[data-message-id="long-assistant-31"]')`;
  await review.click(row('long'));
  await review.waitFor(`${state}.phase === 'before-reset'`);
  await advance('reset', 'reset');
  await advance('ready', 'refresh');
  await review.waitFor(`Boolean(${endOfLong})`);
  await advance('refresh', 'complete');
  await review.waitFor(ready('long'));
  await review.evaluate(`${state}.release('peek')`);
  await review.assert(`document.querySelectorAll('.pd-virtual-row').length > 0 && !document.querySelector('[data-message-id="shared-user"]')`, 'Opening a 32-turn session mounts only nearby transcript rows');
  const anchorSelector = '[data-message-id="long-user-13"]';
  const anchor = `document.querySelector(${q(anchorSelector)})`;
  const anchorOffset = `${anchor}.getBoundingClientRect().top - ${scroll}.getBoundingClientRect().top`;
  await review.click('[data-rail-id="long-user-13"]');
  await review.waitFor(`Boolean(${anchor})`);
  await review.evaluate(`(() => { ${scroll}.scrollTop += (${anchorOffset}) - 24; ${scroll}.dispatchEvent(new Event('scroll')); })()`);
  await review.settle();
  await review.evaluate(`${state}.longOffset = ${anchorOffset}`);

  for (const id of ['first', 'long']) {
    await review.click(row(id));
    await review.waitFor(`${state}.phase === 'before-reset'`);
    if (id === 'long') {
      await review.waitFor(`Boolean(${anchor}) && Math.abs((${anchorOffset}) - ${state}.longOffset) <= 2`);
      await review.evaluate(`void (${state}.longNode = ${anchor})`);
    }
    await advance('reset', 'reset');
    await advance('ready', 'refresh');
    await advance('refresh', 'complete');
    await review.waitFor(ready(id));
  }
  await review.assert(`${anchor} === ${state}.longNode && Math.abs((${anchorOffset}) - ${state}.longOffset) <= 2`, 'Switching back restores the long conversation anchor, and ready preserves both its DOM node and offset');
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; };
  await sessionLoadingScenarios({
    evaluate: async expression => compile(expression), waitFor: async expression => compile(expression),
    assert: async expression => compile(expression), record: async (_name, expression) => compile(expression),
    reloadWithFixture: async expression => compile(expression), click: async () => {},
    settle: async () => {}, screenshot: async () => {}, viewport: async () => {}, reducedMotion: async () => {},
  });
  console.log(`Prepared ${count} session-loading expressions; no browser launched.`);
}
