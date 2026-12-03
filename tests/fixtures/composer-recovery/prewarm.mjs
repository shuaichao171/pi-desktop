export default async function draftPrewarmScenarios(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.reducedMotion(true);
  await review.evaluate(`(() => {
    const fixture = window.__modelReview;
    const state = window.__prewarmReview = { calls: [] };
    window.piDesktop.prewarmSession = async scope => { state.calls.push({ scope, agentId: fixture.snapshot.agent?.id }); };
    state.ready = (path, agentId = 'prewarm-a') => {
      const agent = { id: agentId, kind: 'acp', displayName: 'Warmup agent', accentColor: '#D97757', models: [], options: [], capabilities: { streamsThinking: true, interrupt: true, steer: false, thinkingLevels: false, slashCommands: false, extensions: false, images: false, session: { branch: false, fork: false, editUserMessage: false, rewind: false } } };
      Object.assign(fixture.snapshot, { agent, sessionId: path, sessionPath: path, messages: [], activities: [], error: null, historyTotal: 0 });
      fixture.emitAgent({ ...fixture.snapshot, type: 'ready' });
      fixture.emitAgent({ type: 'status', status: 'idle' });
    };
    state.type = text => {
      const editor = document.querySelector('.pd-composer-shell textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(editor, text);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    };
    state.ready('prewarm-typing');
  })()`);
  await review.settle();
  await review.fill('.pd-composer-shell textarea', '   ');
  await review.evaluate('new Promise(resolve => setTimeout(resolve, 400))');
  await review.assert('window.__prewarmReview.calls.length === 0', 'Whitespace does not prewarm an empty conversation');
  await review.evaluate(`new Promise(resolve => {
    const state = window.__prewarmReview;
    state.type('First');
    setTimeout(() => state.type('First input'), 100);
    setTimeout(() => state.type('First input keeps'), 200);
    setTimeout(() => state.type('First input keeps growing'), 300);
    setTimeout(resolve, 650);
  })`);
  await review.assert('window.__prewarmReview.calls.length === 1 && window.__prewarmReview.calls[0].scope.sessionId === "prewarm-typing" && window.__prewarmReview.calls[0].scope.sessionPath === "prewarm-typing" && window.__prewarmReview.calls[0].scope.cwd === window.__modelReview.snapshot.cwd', 'Continuous typing prepares the correct conversation once');
  await review.evaluate('window.__prewarmReview.ready("prewarm-cancelled")');
  await review.settle();
  await review.evaluate(`new Promise(resolve => {
    window.__prewarmReview.type('Pending input');
    setTimeout(() => window.__prewarmReview.ready('prewarm-after-cancel'), 80);
    setTimeout(resolve, 500);
  })`);
  await review.assert('window.__prewarmReview.calls.length === 1 && document.querySelector(".pd-composer-shell textarea").value === ""', 'Switching conversations cancels the pending warmup and does not reuse the old draft in the new scope');
  await review.evaluate('window.__prewarmReview.ready("prewarm-agent-switch", "prewarm-a")');
  await review.settle();
  await review.evaluate(`new Promise(resolve => {
    window.__prewarmReview.type('Prepare the selected agent');
    setTimeout(() => window.__prewarmReview.ready('prewarm-agent-switch', 'prewarm-b'), 80);
    setTimeout(resolve, 600);
  })`);
  await review.assert('window.__prewarmReview.calls.length === 2 && window.__prewarmReview.calls[1].scope.sessionId === "prewarm-agent-switch" && window.__prewarmReview.calls[1].agentId === "prewarm-b"', 'Changing the selected agent cancels its old timer and only prepares the replacement agent');
}
