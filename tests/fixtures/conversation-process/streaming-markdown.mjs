// Run after build with --scenario=../conversation-process/streaming-markdown.mjs.
export default async function streamingMarkdown(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.reducedMotion(true);
  const selector = '[data-message-id="stream-code"] .pd-code-block';
  await review.evaluate(`(() => {
    const fixture = window.__modelReview;
    const send = event => fixture.emitAgent(event);
    const run = { id: 'markdown-run', startedAt: Date.now(), finishedAt: null, status: 'running' };
    send({ ...fixture.snapshot, messages: [], activities: [], runs: [run], historyTotal: 0, type: 'ready' });
    send({ type: 'status', status: 'busy' });
    send({ type: 'user-message', runId: run.id, id: 'question', order: 0, text: '生成示例并保留代码中的特殊字符。' });
    const id = 'stream-code';
    send({ type: 'assistant-start', runId: run.id, id, order: 1 });
    const state = window.__codeReview = {
      block: () => document.querySelector(${JSON.stringify(selector)}),
      code: Array.from({ length: 14 }, (_, i) => 'const value' + i + ' = ' + i + ';').join('\\n'),
      header: '以下是示例代码。\\n\\n~~~ts\\n',
      append: delta => send({ type: 'assistant-delta', id, delta }),
      finish() {
        send({ type: 'assistant-end', id, text: this.header + this.code + this.closing });
        send({ type: 'run', run: { ...run, status: 'completed', finishedAt: Date.now() } });
        send({ type: 'status', status: 'idle' });
      },
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { state.copied = text; } } });
    state.append(state.header + state.code + '\\n');
  })()`);
  const code = 'window.__codeReview';
  const exact = `${code}.block()?.querySelector('pre code')?.textContent === ${code}.code`;
  await review.waitFor(`${code}.block()?.classList.contains('is-collapsed')`);
  await review.click(selector + ' .pd-code-block-summary');
  await review.waitFor(exact);
  await review.evaluate(`(() => {
    const state = window.__codeReview;
    state.original = state.block();
    const line = 'const label = "<sample>&";';
    state.code += '\\n' + line + '\\n';
    state.append(line + '\\n\\n');
  })()`);
  await review.waitFor(exact);
  await review.assert(`${code}.block() === ${code}.original`, 'An expanded fence keeps its DOM as code arrives');
  await review.click(selector + ' .pd-code-block-actions button:last-child');
  await review.assert(`${code}.copied === ${code}.code`, 'Live copy preserves literal angle brackets and a trailing blank line');
  await review.evaluate(`(() => {
    const state = window.__codeReview;
    state.closing = '\\n~~~\\n\\n以上代码保留了末尾空行。';
    state.append(state.closing.slice(1));
    state.copied = null;
  })()`);
  const highlighted = `Boolean(${code}.block()?.querySelector('pre code .hljs-keyword'))`;
  await review.waitFor(highlighted);
  await review.assert(`${code}.block() === ${code}.original && ${exact}`, 'Closing the fence highlights the same expanded block');
  await review.evaluate(code + '.finish()');
  await review.waitFor(`Boolean(${code}.block()?.closest('.pd-turn-answer'))`);
  if (await review.evaluate(`${code}.block().classList.contains('is-collapsed')`)) await review.click(selector + ' .pd-code-block-summary');
  await review.waitFor(highlighted);
  await review.click(selector + ' .pd-code-block-actions button:last-child');
  await review.assert(`${code}.copied === ${code}.code && ${exact}`, 'Settled copy returns the highlighted code exactly once');
  await review.screenshot('streaming-markdown');
}
