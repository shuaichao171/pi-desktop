// node tests/fixtures/model-settings/run.mjs --run --scenario=../conversation-completion-scroll/virtual-stream.mjs
// A partially rendered table can shrink before the virtualizer has measured the next code block.
async function stream(n) {
	const fixture = window.__modelReview;
	const send = event => fixture.emitAgent(event);
	const frame = () => new Promise(requestAnimationFrame);
	const now = Date.now();
	const messages = [], runs = [];
	for (let i = 0; i < 40; i++) {
		const runId = 'past-' + n + '-' + i;
		runs.push({ id: runId, startedAt: now - 300000 + 4000 * i, finishedAt: now - 297000 + 4000 * i, status: 'completed' });
		messages.push({ id: 'u-' + runId, order: 2 * i, runId, role: 'user', text: '历史任务 ' + i, status: 'done' });
		messages.push({ id: 'a-' + runId, order: 2 * i + 1, runId, role: 'assistant', text: '核对项目内容。'.repeat(18), status: 'done' });
	}
	const run = { id: 'live-' + n, startedAt: now, finishedAt: null, status: 'running' };
	const id = 'response-' + n;
	send({ ...fixture.snapshot, type: 'ready', sessionId: id, sessionPath: id + '.jsonl', messages, runs: [...runs, run],
		activities: [], status: 'idle', historyTotal: messages.length, historyOffset: 0, error: null });
	send({ type: 'status', status: 'busy' });
	send({ type: 'user-message', runId: run.id, id: 'request-' + n, order: 80, text: '请列出明细表和示例。' });
	send({ type: 'assistant-start', runId: run.id, id, order: 81 });
	const parts = ['### 汇总\n\n', '输出内容\n\n', '| 编号 | 内容 | 数量 |\n', '| --- | --- | ---: |\n'];
	for (let i = 1; i <= 24; i++) parts.push('| ' + i + ' | 测试 | ' + i + ' |\n');
	parts.push('\n\n~~~ts\n');
	for (let i = 0; i < 96; i++) parts.push('const item' + i + ' = ' + i + ';\n');
	parts.push('~~~\n\n', '- 已载入。\n', '- 已完成。\n\n', '测试末尾');
	for (const [i, delta] of parts.entries()) {
		send({ type: 'assistant-delta', id, delta });
		if (i % 16 === 0) await frame();
	}
	send({ type: 'assistant-end', id, text: parts.join('') });
	send({ type: 'run', run: { ...run, status: 'completed', finishedAt: Date.now() } });
	send({ type: 'status', status: 'idle' });
}

export default async function virtualStream(review) {
	await review.waitFor('window.__modelReview?.ready === true');
	await review.reducedMotion(true);
	await review.viewport(1440, 1000);
	const gap = '(() => { const t = document.querySelector(".pd-transcript"); return t.scrollHeight - t.scrollTop - t.clientHeight; })()';
	for (let i = 1; i <= 4; i++) {
		await review.evaluate('(' + stream.toString() + ')(' + i + ')');
		await review.waitFor('document.querySelector(".pd-virtual-row [data-message-id=response-' + i + ']")?.textContent.includes("测试末尾")');
		await review.settle();
		await review.settle();
		await review.record('virtual-stream-gap-' + i, gap);
		await review.assert(gap + ' <= 24', 'A streamed table and code block keep the final reply visible');
	}

	// An actual wheel gesture must still pause following during the next update.
	const point = await review.evaluate(`(() => {
		const r = document.querySelector('.pd-transcript').getBoundingClientRect();
		return { x: r.left + 60, y: r.top + 120 };
	})()`);
	await review.wheel(point.x, point.y, -400);
	await review.waitFor(gap + ' > 250');
	await review.settle();
	const anchor = 'document.querySelector("[data-message-id=response-4]").getBoundingClientRect().top';
	const before = await review.evaluate(anchor);
	await review.evaluate(`(() => {
		const send = event => window.__modelReview.emitAgent(event);
		send({ type: 'status', status: 'busy' });
		send({ type: 'run', run: { id: 'next', startedAt: Date.now(), finishedAt: null, status: 'running' } });
		send({ type: 'user-message', runId: 'next', id: 'follow-up', order: 82, text: '请继续。' });
		send({ type: 'assistant-start', runId: 'next', id: 'later', order: 83 });
		send({ type: 'assistant-delta', id: 'later', delta: '新增内容。'.repeat(200) });
	})()`);
	await review.waitFor('Boolean(document.querySelector("[data-message-id=later]"))');
	await review.settle();
	await review.assert(`Math.abs(${anchor} - ${before}) < 8 && ${gap} > 250`, 'A reader scrolling up retains their place during streaming');
	await review.click('.pd-back-to-bottom');
	await review.waitFor(gap + ' <= 24');
	await review.evaluate(`window.__modelReview.emitAgent({ type: 'assistant-delta', id: 'later', delta: '继续输出。'.repeat(200) })`);
	await review.waitFor('document.querySelector("[data-message-id=later]")?.textContent.includes("继续输出")');
	await review.settle();
	await review.assert(gap + ' <= 24', 'Returning to the bottom resumes following subsequent updates');
}
