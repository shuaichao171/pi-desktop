// Exercise actual browser highlights and restore the reader's disclosure choices.
export default async function findDisclosure(review) {
  const diagram = '```mermaid\nflowchart LR\nstart --> finish\n```';
  await review.reloadWithFixture(`Object.assign(window.__modelReview.snapshot, {
    status: 'idle', error: null, activities: [], historyTotal: 3,
    runs: [{ id: 'done', startedAt: 1000, finishedAt: 4000, status: 'completed' }],
    messages: [
      { id: 'prompt', runId: 'done', role: 'user', order: 0, text: '检查执行流程', status: 'done' },
      { id: 'step', runId: 'done', role: 'assistant', order: 1, text: '正在检查 **第一** 个步骤。', status: 'done' },
      { id: 'answer', runId: 'done', role: 'assistant', order: 2, text: ${JSON.stringify(diagram)}, status: 'done' },
    ],
  })`);
  const folded = 'document.querySelector("[data-run-id=done] .pd-turn-summary")?.getAttribute("aria-expanded") === "false"';
  const chart = 'Boolean(document.querySelector(".pd-mermaid-body"))';
  const highlighted = text => `(() => {
    const range = [...(CSS.highlights.get("pd-find-current") ?? [])][0];
    return range?.toString() === ${JSON.stringify(text)} && range.getBoundingClientRect().height > 0;
  })()`;
  await review.waitFor(folded + ' && ' + chart);
  await review.key('f', { ctrl: true });
  await review.fill('.pd-transcript-find-input', '检查 第一 个步骤');
  await review.waitFor(highlighted('检查 第一 个步骤'));
  await review.screenshot('find-process-text');
  await review.fill('.pd-transcript-find-input', 'start -->');
  await review.waitFor(folded + ' && ' + highlighted('start -->'));
  await review.screenshot('find-diagram-source');
  await review.key('Escape');
  await review.waitFor(folded + ' && ' + chart);
}
