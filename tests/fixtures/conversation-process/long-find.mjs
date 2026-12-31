// Use the real CSS Highlight registry in Chromium, including a Markdown token boundary.
export default async function longFind(review) {
  await review.reloadWithFixture(`Object.assign(window.__modelReview.snapshot, {
    status: 'idle', error: null, activities: [], runs: [], historyTotal: 2,
    messages: [
      { id: 'large', role: 'user', order: 0, status: 'done', text: 'x '.repeat(160000) },
      { id: 'tokens', role: 'assistant', order: 1, status: 'done', text: '**ab**cd ab\`cd\`' },
    ],
  })`);
  await review.waitFor('Boolean(document.querySelector("[data-message-id=large] [data-message-body]"))');
  await review.key('f', { ctrl: true });
  const input = '.pd-transcript-find-input';
  const count = 'document.querySelector(".pd-transcript-find-count")?.textContent';
  const active = '[...CSS.highlights.get("pd-find-current")][0]';
  await review.fill(input, 'x');
  await review.waitFor(count + ' === "1/160000"');
  await review.assert('CSS.highlights.get("pd-find-all").size === 2000 && ' + active + '?.startOffset === 0', 'DOM decorations are bounded independently of the full occurrence count');
  await review.evaluate('window.__modelReview.emitAgent({type:"status",status:"busy"})');
  await review.waitFor('CSS.highlights.get("pd-find-all").size === 128 && ' + count + ' === "1/160000"');
  await review.key('Enter', { shift: true });
  await review.waitFor(count + ' === "160000/160000" && ' + active + '?.startOffset === 319998');
  await review.key('Enter');
  await review.waitFor(count + ' === "1/160000" && ' + active + '?.startOffset === 0');
  await review.evaluate('window.__modelReview.emitAgent({type:"status",status:"idle"})');
  await review.waitFor('CSS.highlights.get("pd-find-all").size === 2000 && ' + active + '?.startOffset === 0');
  await review.fill(input, 'abcd');
  await review.waitFor(count + ' === "1/2"');
  await review.assert('[...CSS.highlights.get("pd-find-all")].every(range => range.toString() === "abcd") && CSS.highlights.get("pd-find-all").size === 2', 'A match can start or end inside a formatted token');
  await review.key('Escape');
  await review.waitFor('CSS.highlights.get("pd-find-all").size === 0');
}
