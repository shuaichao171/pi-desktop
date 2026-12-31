// After building, run the isolated model-settings renderer with --scenario=../composer-recovery/partial-drafts.mjs.
export default async function partialDrafts(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.reducedMotion(true);
  await review.evaluate(`(() => {
    const fixture = window.__modelReview, bridge = window.piDesktop;
    const state = window.__partialDrafts = { repaired: false, saves: 0 };
    const ref = id => ({ id, name: id + '.txt', kind: 'text', mimeType: 'text/plain', version: 1, size: 8 });
    bridge.getInputDraft = async ({ sessionPath: path }) => {
      const repaired = path === 'repair' && state.repaired;
      return {
        text: (repaired ? 'new ' : 'draft ') + path,
        version: repaired ? 2 : 1,
        attachments: [ref('readable'), ref('missing'), ...(path === 'duplicate' ? [ref('missing')] : [])],
        missing: repaired ? [] : ['missing'],
      };
    };
    bridge.readInputAttachment = async ({ sessionPath }, id) => {
      if (id === 'missing' && !(state.repaired && sessionPath === 'repair')) throw new Error('Test attachment missing');
      return { kind: 'text', name: id + '.txt', mimeType: 'text/plain', text: 'test' };
    };
    bridge.saveInputDraft = async () => { state.saves++; throw new Error('Unexpected autosave'); };
    state.visit = path => {
      Object.assign(fixture.snapshot, { sessionId: path, sessionPath: path, messages: [], activities: [], error: null, historyTotal: 0 });
      fixture.emitAgent({ ...fixture.snapshot, type: 'ready' });
      fixture.emitAgent({ type: 'status', status: 'idle' });
    };
  })()`);
  const editor = '.pd-composer-shell textarea';
  const visit = async (path, expected = 'draft ' + path) => {
    await review.evaluate('__partialDrafts.visit(' + JSON.stringify(path) + ')');
    await review.waitFor(`document.querySelector('${editor}')?.value === ${JSON.stringify(expected)}`);
    await review.settle();
  };
  const alerts = "document.querySelectorAll('.pd-composer-error button').length";
  await visit('repair');
  await visit('edit');
  await review.fill(editor, 'local changes');
  await visit('duplicate');
  await review.assert(alerts + ' === 2', 'Two occurrences must be visible');
  await review.evaluate("document.querySelector('.pd-composer-error button').click()");
  await review.settle();
  await review.assert(alerts + ' === 1', 'Remove one occurrence at a time');
  for (let i = 0; i < 16; i++) await visit('other-' + i);
  await review.evaluate('__partialDrafts.repaired = true');
  await visit('repair', 'new repair');
  await review.assert(alerts + ' === 0', 'A cold draft must see a repaired attachment');
  await visit('edit', 'local changes');
  await visit('duplicate');
  await review.assert(alerts + ' === 1 && __partialDrafts.saves === 0', 'Retain the partial removal without overwriting the host');
}
