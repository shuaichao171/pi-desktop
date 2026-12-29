// Run the built renderer with --scenario=../conversation-process/streaming-dense.mjs.
function prepare() {
  const fixture = window.__modelReview;
  const send = event => fixture.emitAgent(event);
  const state = window.denseReply = {
    start(id, text) {
      const run = this.run = { id: 'run-' + id, startedAt: Date.now(), finishedAt: null, status: 'running' };
      this.id = id;
      this.text = '';
      send({ ...fixture.snapshot, messages: [], activities: [], runs: [run], historyTotal: 0, type: 'ready' });
      send({ type: 'status', status: 'busy' });
      send({ type: 'user-message', runId: run.id, id: 'question-' + id, order: 0, text: '生成测试内容。' });
      send({ type: 'assistant-start', runId: run.id, id, order: 1 });
      this.append(text);
    },
    append(delta) {
      this.text += delta;
      send({ type: 'assistant-delta', id: this.id, delta });
    },
    finish(text = this.text) {
      send({ type: 'assistant-end', id: this.id, text });
      send({ type: 'run', run: { ...this.run, status: 'completed', finishedAt: Date.now() } });
      send({ type: 'status', status: 'idle' });
    },
    find(part) { return document.querySelector('[data-message-id="' + this.id + '"] ' + part); },
    code: Array.from({ length: 2400 }, (_, i) => 'const item' + i + ' = "<示例>&";').join('\n') + '\n\n',
    rows: Array.from({ length: 73 }, (_, i) => '| ' + i + ' | src/item-' + i + '.ts |\n'),
  };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { state.copied = text; } } });
  state.start('dense-code', '示例。\n\n~~~ts\n' + state.code + '\n');
}

export default async function streamingDense(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.reducedMotion(true);
  await review.evaluate('(' + prepare.toString() + ')()');
  const block = '[data-message-id="dense-code"] .pd-code-block';
  await review.waitFor('denseReply.find(".pd-code-block")?.classList.contains("is-collapsed")');
  await review.click(block + ' .pd-code-block-summary');
  const exact = 'denseReply.find("pre code")?.textContent === denseReply.code';
  await review.waitFor(exact);
  await review.click(block + ' .pd-code-block-actions button:last-child');
  await review.assert('denseReply.copied === denseReply.code', 'Live copy preserves special characters and trailing blank lines');
  await review.evaluate('denseReply.focus = document.activeElement; denseReply.original = denseReply.find("pre"); denseReply.copied = null; denseReply.append("~~~\\n")');
  await review.settle();
  await review.assert(exact, 'Closing a large fence keeps its literal text');
  await review.evaluate('denseReply.finish()');
  await review.waitFor('!!denseReply.find(".hljs-keyword") && !!denseReply.find("pre")?.closest(".pd-turn-answer")');
  await review.assert('denseReply.original === denseReply.find("pre") && denseReply.focus === document.activeElement && ' + exact, 'Highlighting preserves the expanded block and keyboard focus on completion');
  await review.click(block + ' .pd-code-block-actions button:last-child');
  await review.assert('denseReply.copied === denseReply.code', 'Worker highlighting does not alter the copied text');
  await review.screenshot('dense-highlight');

  await review.evaluate('denseReply.start("dense-table", "| 编号 | 文件 |\\n| --- | --- |\\n" + denseReply.rows.slice(0, 38).join(""))');
  await review.waitFor('denseReply.find("table")?.rows.length === 39');
  await review.evaluate('denseReply.first = denseReply.find("td"); denseReply.append(denseReply.rows.slice(38).join(""))');
  await review.waitFor('denseReply.find("table")?.rows.length === 74');
  await review.evaluate('denseReply.finish()');
  await review.waitFor('!!denseReply.find("table")?.closest(".pd-turn-answer")');
  await review.assert('denseReply.first === denseReply.find("td") && denseReply.find("table").tBodies.length === 1', 'Rows keep their identity in a single table');
  await review.click('[data-message-id="dense-table"] .pd-md-table-actions button:first-child');
  await review.assert('denseReply.copied === denseReply.text.trimEnd()', 'Copied Markdown has all rows and a single header');

  await review.evaluate('denseReply.start("dense-prose", "一段很长的内容。".repeat(1200))');
  await review.waitFor('denseReply.find("p")?.textContent === denseReply.text');
  await review.evaluate('denseReply.node = denseReply.find("p").firstChild; denseReply.append("附加内容。")');
  await review.waitFor('denseReply.find("p")?.textContent === denseReply.text');
  await review.assert('denseReply.node === denseReply.find("p").firstChild', 'A long plain paragraph grows in place');
  await review.evaluate('denseReply.append(" **重点**")');
  await review.waitFor('denseReply.find("strong")?.textContent === "重点"');
  await review.evaluate('denseReply.finish("最终内容。".repeat(2000))');
  await review.waitFor('!!denseReply.find("p")?.closest(".pd-turn-answer")');
  await review.assert('denseReply.find("p").textContent === "最终内容。".repeat(2000)', 'The final replacement wins over a streamed prefix');
}
