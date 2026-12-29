// After pnpm build, run with the project's isolated renderer harness:
// node tests/fixtures/model-settings/run.mjs --run --scenario=../conversation-rail/streaming.mjs
// Timings are recorded for comparison on the same machine. Correctness checks
// do not depend on the refresh rate or the speed of the test runner.
function installHistory(turns) {
  const fixture = window.__modelReview;
  const messages = Array.from({ length: turns }, (_, index) => [
    { id: 'question-' + index, order: index * 2, role: 'user', text: '请求 ' + index + ' 复查工作进度并报告当前状态', status: 'done' },
    { id: 'reply-' + index, order: index * 2 + 1, role: 'assistant',
      text: '第 ' + index + ' 轮任务已完成。\n\n确认每一轮对话都保留原有记录，支持继续追问。', status: 'done' },
  ]).flat();
  Object.assign(fixture.snapshot, {
    sessionId: 'stress-' + turns, sessionPath: 'project/stress-' + turns + '.jsonl',
    messages, activities: [], runs: [], historyTotal: messages.length, error: null, status: 'idle',
  });
  window.piDesktop.listSessions = async () => [];
  fixture.emitAgent({ ...structuredClone(fixture.snapshot), type: 'ready' });
  fixture.emitAgent({ type: 'status', status: 'busy' });
  fixture.emitAgent({ type: 'user-message', id: 'last-request', text: '最终统计', order: messages.length });
  fixture.emitAgent({ type: 'assistant-start', id: 'last-answer', order: messages.length + 1 });
  fixture.emitAgent({ type: 'assistant-delta', id: 'last-answer', delta: '开始统计。' });
}

async function streamReply(turns) {
  const fixture = window.__modelReview;
  const frame = () => new Promise(done => requestAnimationFrame(done));
  const times = [];
  let expected = '开始统计。';
  let previous = await frame();
  for (let i = 0; i < 70; i++) {
    for (let j = 0; j < 8; j++) {
      const delta = j === 7 ? '完成' + i + '。' : '字';
      expected += delta;
      fixture.emitAgent({ type: 'assistant-delta', id: 'last-answer', delta });
    }
    const end = await frame();
    times.push(end - previous);
    previous = end;
  }
  await frame();
  await frame();
  const transcript = document.querySelector('.pd-transcript');
  times.sort((a, b) => a - b);
  window.__streamStats = {
    turns, frames: times.length, deltas: times.length * 8,
    medianMs: times[Math.floor(times.length / 2)], p95Ms: times[Math.floor(times.length * 0.95)],
    longestMs: times.at(-1), over34Ms: times.filter(ms => ms > 34).length,
    mounted: transcript.querySelectorAll('[data-message-id]').length,
    gap: transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop,
  };
  window.__expectedReply = expected;
}

export default async function streamingRail(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.viewport(1620, 960);
  await review.reducedMotion(true);
  for (const turns of [200, 2000, 5000]) {
    await review.evaluate(`(${installHistory.toString()})(${turns})`);
    await review.waitFor('Boolean(document.querySelector(".pd-conversation-summary-btn"))');
    if (await review.evaluate('document.querySelector(".pd-conversation-summary-btn").getAttribute("aria-expanded") === "true"')) {
      await review.click('.pd-conversation-summary-btn');
    }
    await review.waitFor(`document.querySelectorAll('[data-rail-id]').length === ${turns + 1}`);
    await review.waitFor(`document.querySelector('[data-message-id=last-answer]')?.textContent.includes('开始统计')`);
    await review.settle();
    await review.evaluate(`(${streamReply.toString()})(${turns})`);
    await review.waitFor(`document.querySelector('[data-message-id=last-answer]')?.textContent.includes(window.__expectedReply)`);
    await review.record('streaming-' + turns, 'window.__streamStats');
    await review.assert('window.__streamStats.mounted < 100 && Math.abs(window.__streamStats.gap) < 2',
      'The transcript stays virtualized and follows the latest answer at ' + turns + ' turns');
    await review.evaluate(`document.querySelector('[data-rail-id=last-request]').focus()`);
    await review.waitFor(`document.querySelector('.pd-conv-rail-preview-body')?.textContent === window.__expectedReply`);
    await review.evaluate(`window.__modelReview.emitAgent({ type: 'assistant-delta', id: 'last-answer', delta: '最新进度' })`);
    await review.waitFor(`document.querySelector('.pd-conv-rail-preview-body')?.textContent.endsWith('最新进度')`);
    await review.evaluate(`(() => {
      document.activeElement.blur();
      window.__modelReview.emitAgent({ type: 'assistant-end', id: 'last-answer', text: '已完成本轮统计。' });
      window.__modelReview.emitAgent({ type: 'status', status: 'idle' });
    })()`);
    await review.waitFor(`document.querySelector('[data-message-id=last-answer]')?.textContent.includes('已完成本轮统计')`);
  }
  await review.screenshot('streaming-long-history');
}
