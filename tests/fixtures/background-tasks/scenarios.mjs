// Background tasks in the conversation summary (docked rail on wide panes,
// popover on narrow ones): running tasks are listed with live status, rows
// expand to command details, completion/failure update in place, multiple tasks
// each get a row with a stop action, settled tasks dismiss, a task that settles
// while the summary is closed is still listed when it reopens, and old history
// stays hidden. The composer footer no longer renders a task strip.
// node tests/fixtures/model-settings/run.mjs --run --theme=dark --scenario=../background-tasks/scenarios.mjs
// node tests/fixtures/model-settings/run.mjs --run --theme=light --scenario=../background-tasks/scenarios.mjs
import assert from 'node:assert/strict';

function seedIdleConversationWithOneRunningTask() {
	const fixture = window.__modelReview;
	const now = Date.now();
	fixture.stoppedTasks = [];
	fixture.taskPolicy = { mode: 'auto', maxWakes: 20 };
	fixture.taskReads = 0;
	window.piDesktop.backgroundTaskPolicy = async (_scope, change) => {
		if (change) fixture.taskPolicy = change;
		return fixture.taskPolicy;
	};
	window.piDesktop.readBackgroundTaskLog = async ({ taskId }) => ({
		text: taskId + ' · 10 packages\n[build] desktop\n[build] ui\n日志片段 ' + ++fixture.taskReads, bytes: 90000, truncated: true,
	});
	window.piDesktop.openBackgroundTaskLog = async ({ taskId }) => { fixture.openedTask = taskId; };
	Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
		writeText: async (text) => { fixture.copiedTask = text; },
	} });
	window.piDesktop.stopBackgroundTask = async (taskId) => {
		fixture.stoppedTasks.push(taskId);
		return true;
	};
	Object.assign(fixture.snapshot, {
		status: 'idle',
		sessionId: 'bg-ui-session',
		sessionPath: 'C:\\renderer-review\\bg-ui-session.jsonl',
		historyTotal: 2,
		runs: [{ id: 'bg-run-1', status: 'completed', startedAt: now - 30000, finishedAt: now - 15000 }],
		messages: [
			{ id: 'bg-u1', runId: 'bg-run-1', order: 0, role: 'user', text: '请在后台跑一下全量构建和测试', status: 'done' },
			{ id: 'bg-a1', runId: 'bg-run-1', order: 1, role: 'assistant', text: '已在后台启动构建任务，完成后会自动继续处理结果。', status: 'done' },
		],
		activities: [],
		backgroundTasks: [],
	});
	fixture.emitAgent({ ...structuredClone(fixture.snapshot), type: 'ready' });
	fixture.emitAgent({ type: 'status', status: 'idle' });
	fixture.emitAgent({
		type: 'background-tasks',
		sessionId: fixture.snapshot.sessionId,
		sessionPath: fixture.snapshot.sessionPath,
		tasks: [
			{
				taskId: 'bg-build01',
				command: 'pnpm --filter @pidesktop/desktop build && pnpm test',
				note: '构建桌面端并运行测试',
				pid: 24680,
				logFile: 'C:\\Users\\review\\.pi\\agent\\sessions\\project\\.pi-desktop-background-tasks\\bg-build01.log',
				startedAt: now - 18000,
				status: 'running',
			},
		],
	});
}

const emitTasks = (tasks, status) => `(() => {
	const f = window.__modelReview;
	const now = Date.now();
	f.emitAgent({ type: 'status', status: ${JSON.stringify(status)} });
	f.emitAgent({
		type: 'background-tasks',
		sessionId: f.snapshot.sessionId,
		sessionPath: f.snapshot.sessionPath,
		tasks: (${tasks.toString()})(now),
	});
})()`;

const twoRunningTasks = (now) => [
	{ taskId: 'bg-t1', command: 'pnpm --filter @pidesktop/ui build', note: '构建界面包', pid: 30001, logFile: 'C:\\logs\\bg-t1.log', startedAt: now - 42000, status: 'running' },
	{ taskId: 'bg-t2', command: 'node scripts/run-tests.mjs tests/background-tasks.test.mjs', pid: 30002, logFile: 'C:\\logs\\bg-t2.log', startedAt: now - 12000, status: 'running' },
];

export default async function backgroundTasksScenarios(review) {
	await review.waitFor('window.__modelReview?.ready === true && Boolean(document.querySelector(".pd-composer-shell"))');
	await review.viewport(1800, 1000);
	await review.reducedMotion(true);
	const theme = await review.evaluate('document.documentElement.dataset.theme === "light" ? "light" : "dark"');
	const section = '.pd-summary-tasks';
	const trigger = '.pd-conversation-summary-btn';
	const hasDot = `document.querySelector('${trigger}')?.classList.contains('has-running-tasks') === true`;
	const sectionText = `document.querySelector('${section}')?.textContent ?? ""`;
	// Hovering the section holds the completion notice, so screenshots and
	// assertions never race the user's auto-dismiss timeout.
	const hoverSection = async () => {
		const point = await review.evaluate(`(() => { const r = document.querySelector('${section}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
		await review.mouseMove(point.x, point.y);
	};
	// 1. Reply finished (idle) with 1 running background task: the docked summary lists it.
	// Blank drafts intentionally start centered. Populate the conversation
	// before checking the wide summary rail.
	await review.evaluate(`(${seedIdleConversationWithOneRunningTask.toString()})()`);
	await review.waitFor('Boolean(document.querySelector(".pd-summary-dock:not([hidden]) .pd-summary-card"))');
	await review.waitFor(`document.querySelector('${section}')?.dataset.bgState === "running"`);
	await review.assert('!document.querySelector(".pd-bg-tasks")', 'The composer footer no longer renders a background task strip');
	await review.assert(`document.querySelector('${section}').closest('.pd-summary-dock') !== null`, 'Background tasks render inside the docked summary rail');
	await review.assert(`!${hasDot}`, 'A visible summary lists the task itself instead of marking its trigger');

	const singleText = await review.evaluate(sectionText);
	assert.ok(singleText.includes('构建桌面端并运行测试'), 'shows task name');
	assert.ok(singleText.includes('运行中'), 'shows running status');
	assert.ok(singleText.includes('完成后自动继续'), 'shows idle auto-resume hint');
	assert.ok(await review.evaluate(`document.querySelector('${section} .pd-summary-task-name').getBoundingClientRect().width >= 96`), 'the task name keeps a readable share of the row');
	await review.screenshot(`bgtasks-01-single-running-${theme}`);

	// 2. Click the task row to expand its command/PID/log detail.
	await review.click(`${section} .pd-summary-task-toggle`);
	await review.waitFor(`Boolean(document.querySelector('${section} .pd-summary-task-detail'))`);
	const detailText = await review.evaluate(`document.querySelector('${section} .pd-summary-task-detail')?.textContent ?? ""`);
	assert.ok(detailText.includes('pnpm --filter @pidesktop/desktop build'));
	assert.ok(detailText.includes('bg-build01'));
	await review.waitFor('document.querySelector(".pd-task-log-output")?.textContent.includes("日志片段")');
	await review.waitFor('window.__modelReview.taskReads > 1');
	await review.click('.pd-task-log input[type="checkbox"]');
	await review.fill('.pd-task-log input[type="search"]', '[build]');
	await review.waitFor('document.querySelector(".pd-task-log mark")?.textContent === "[build]" && document.querySelector(".pd-task-log").textContent.includes("1/2")');
	await review.click('.pd-task-log button[aria-label="下一个匹配"]');
	await review.waitFor('document.querySelector(".pd-task-log").textContent.includes("2/2")');
	await review.evaluate('Array.from(document.querySelectorAll(".pd-task-log button")).filter(b => ["复制片段", "打开完整日志"].includes(b.textContent)).forEach(b => b.click())');
	await review.assert('window.__modelReview.openedTask === "bg-build01" && window.__modelReview.copiedTask.includes("[build] ui")', 'Log copy and open stay bound to the expanded task');
	await review.screenshot(`bgtasks-02-single-expanded-${theme}`);
	await review.click(`${section} .pd-summary-task-toggle`);
	await review.waitFor(`!document.querySelector('${section} .pd-summary-task-detail')`);
	await review.click('.pd-task-settings summary');
	await review.fill('.pd-task-settings select', 'paused');
	await review.waitFor('window.__modelReview.taskPolicy.mode === "paused" && !document.querySelector(".pd-summary-tasks-hint")');
	await review.fill('.pd-task-settings select', 'auto');
	await review.waitFor('window.__modelReview.taskPolicy.mode === "auto" && !!document.querySelector(".pd-summary-tasks-hint")');
	await review.click('.pd-task-settings summary');

	// 3. Task completes and assistant wakes up (busy): the row updates in place to completed.
	await review.evaluate(emitTasks((now) => [{
		taskId: 'bg-build01',
		command: 'pnpm --filter @pidesktop/desktop build && pnpm test',
		note: '构建桌面端并运行测试',
		pid: 24680,
		logFile: 'C:\\Users\\review\\.pi\\agent\\sessions\\project\\.pi-desktop-background-tasks\\bg-build01.log',
		startedAt: now - 25000,
		endedAt: now - 1000,
		exitCode: 0,
		status: 'completed',
		delivered: true,
	}], 'busy'));
	await review.waitFor(`document.querySelector('${section}')?.dataset.bgState === "completed"`);
	await hoverSection();
	const doneText = await review.evaluate(sectionText);
	assert.ok(doneText.includes('已完成'), 'updates status to completed');
	assert.ok(await review.evaluate(`Boolean(document.querySelector('${section} .pd-summary-tasks-dismiss'))`), 'shows dismiss button when settled');
	await review.screenshot(`bgtasks-03-single-completed-${theme}`);

	// Dismiss settled notice.
	await review.click(`${section} .pd-summary-tasks-dismiss`);
	await review.waitFor(`!document.querySelector('${section}')`);

	// 4. Two concurrent running tasks after the reply finished: each task gets its own row.
	await review.evaluate(emitTasks(twoRunningTasks, 'idle'));
	await review.waitFor(`document.querySelectorAll('${section} .pd-summary-task').length === 2`);
	const multiRunningText = await review.evaluate(sectionText);
	assert.ok(multiRunningText.includes('构建界面包'));
	assert.ok(multiRunningText.includes('node scripts/run-tests.mjs'));
	assert.ok(multiRunningText.includes('2 个运行中'), 'the heading counts the running tasks');
	assert.ok(await review.evaluate(`document.querySelectorAll('${section} .pd-summary-task-stop').length === 2`), 'every running row offers a stop action');
	await review.screenshot(`bgtasks-04-multi-running-${theme}`);

	// Clicking Stop on the first task invokes stopBackgroundTask with its taskId.
	await review.click(`${section} .pd-summary-task[data-task-id="bg-t1"] .pd-summary-task-stop`);
	const stopped = await review.evaluate('window.__modelReview.stoppedTasks');
	assert.deepEqual(stopped, ['bg-t1']);

	// 5. First finishes, second fails with exit code 1 before delivery -> failed tone and pending tag.
	await review.evaluate(emitTasks((now) => [
		{ taskId: 'bg-t1', command: 'pnpm --filter @pidesktop/ui build', note: '构建界面包', pid: 30001, logFile: 'C:\\logs\\bg-t1.log', startedAt: now - 45000, endedAt: now - 5000, exitCode: 0, status: 'completed', delivered: true },
		{ taskId: 'bg-t2', command: 'node scripts/run-tests.mjs tests/background-tasks.test.mjs', pid: 30002, logFile: 'C:\\logs\\bg-t2.log', startedAt: now - 15000, endedAt: now - 1000, exitCode: 1, status: 'failed', delivered: false },
	], 'idle'));
	await review.waitFor(`document.querySelector('${section}')?.dataset.bgState === "failed"`);
	await hoverSection();
	const multiSettledText = await review.evaluate(sectionText);
	assert.ok(multiSettledText.includes('已完成'));
	assert.ok(multiSettledText.includes('失败 (退出码 1)'));
	assert.ok(multiSettledText.includes('结果待投递'));
	assert.ok(multiSettledText.includes('1 个已完成 · 1 个失败'), 'the heading summarises the settled mix');
	await review.screenshot(`bgtasks-05-multi-settled-${theme}`);
	await review.evaluate(emitTasks((now) => [
		{ taskId: 'bg-t1', command: 'pnpm build', pid: 30001, startedAt: now - 30000, endedAt: now, status: 'completed', delivered: false, notification: 'queued' },
		{ taskId: 'bg-t2', command: 'pnpm test', pid: 30002, startedAt: now - 15000, endedAt: now, status: 'failed', delivered: false, notification: 'cancelled' },
	], 'idle'));
	await review.waitFor(`(${sectionText}).includes("结果已排队，等待写入会话") && (${sectionText}).includes("已取消结果通知")`);
	await review.screenshot(`bgtasks-receipts-${theme}`);

	// 6. Narrow pane: the rail is gone, so the trigger carries a dot until the popover lists the tasks.
	await review.evaluate(emitTasks(twoRunningTasks, 'idle'));
	await review.waitFor(`document.querySelectorAll('${section} .pd-summary-task-stop').length === 2`);
	await review.viewport(680, 900);
	await review.waitFor('document.querySelector(".pd-summary-dock").hidden && !document.querySelector(".pd-summary-popover")');
	await review.assert(hasDot, 'Running background tasks mark the summary trigger while the summary is closed');
	await review.screenshot(`bgtasks-06-narrow-dot-${theme}`);
	await review.click(trigger);
	await review.waitFor(`Boolean(document.querySelector('.pd-summary-popover ${section}'))`);
	await review.assert(`!${hasDot}`, 'Opening the summary that lists the running tasks clears the dot');
	await review.assert(`document.querySelectorAll('.pd-summary-popover ${section} .pd-summary-task').length === 2`, 'The popover lists both running tasks');
	await review.screenshot(`bgtasks-07-narrow-popover-${theme}`);

	// 6b. Close the popover; a task settles and its result is delivered while nothing
	// is mounted. Nothing runs, so there is no dot, but reopening the summary must list
	// the outcome (with its log path) instead of dropping the task as old history.
	await review.click(trigger);
	await review.waitFor('!document.querySelector(".pd-summary-popover")');
	await review.evaluate(emitTasks((now) => [
		{ taskId: 'bg-t1', command: 'pnpm --filter @pidesktop/ui build', note: '构建界面包', pid: 30001, logFile: 'C:\\logs\\bg-t1.log', startedAt: now - 45000, endedAt: now - 5000, exitCode: 0, status: 'completed', delivered: true },
		{ taskId: 'bg-t2', command: 'node scripts/run-tests.mjs tests/background-tasks.test.mjs', pid: 30002, logFile: 'C:\\logs\\bg-t2.log', startedAt: now - 15000, endedAt: now - 1000, exitCode: 1, status: 'failed', delivered: true },
	], 'idle'));
	await review.assert(`!${hasDot}`, 'A settled task is not running, so the closed summary carries no dot');
	await review.click(trigger);
	await review.waitFor(`document.querySelector('.pd-summary-popover ${section}')?.dataset.bgState === "failed"`);
	await hoverSection();
	const reopenedText = await review.evaluate(sectionText);
	assert.ok(reopenedText.includes('失败 (退出码 1)'), 'reopening the summary lists the failure that happened while it was closed');
	assert.ok(reopenedText.includes('1 个已完成 · 1 个失败'), 'both settled tasks are listed');
	await review.click(`${section} .pd-summary-task[data-task-id="bg-t2"] .pd-summary-task-toggle`);
	await review.waitFor(`document.querySelector('${section} .pd-summary-task-detail')?.textContent.includes('bg-t2.log')`);
	await review.assert(`Boolean(document.querySelector('${section} .pd-summary-tasks-dismiss'))`, 'the reopened notice offers dismissal');
	await review.screenshot(`bgtasks-08-narrow-reopened-${theme}`);

	// 7. Back on the wide rail, a session with only historical completed+delivered tasks shows no section.
	await review.viewport(1800, 1000);
	await review.waitFor('Boolean(document.querySelector(".pd-summary-dock:not([hidden]) .pd-summary-card")) && !document.querySelector(".pd-summary-popover")');
	await review.evaluate(`(() => {
		const f = window.__modelReview;
		const now = Date.now();
		Object.assign(f.snapshot, { sessionId: 'bg-old-session', sessionPath: 'C:\\\\renderer-review\\\\bg-old-session.jsonl', backgroundTasks: [] });
		f.emitAgent({ ...structuredClone(f.snapshot), type: 'ready' });
		f.emitAgent({
			type: 'background-tasks',
			sessionId: 'bg-old-session',
			sessionPath: 'C:\\\\renderer-review\\\\bg-old-session.jsonl',
			tasks: [{ taskId: 'bg-ancient', command: 'echo old', note: '昨天的构建', pid: 99, logFile: 'C:\\\\logs\\\\old.log', startedAt: now - 3600000, endedAt: now - 3500000, exitCode: 0, status: 'completed', delivered: true }],
		});
	})()`);
	await review.waitFor(`!document.querySelector('${section}')`);
	await review.assert(`!${hasDot}`, 'Historical tasks never mark the summary trigger');
	await review.click('.pd-task-controls > button');
	await review.waitFor('document.querySelector(".pd-summary-task")?.dataset.taskId === "bg-ancient"');
	await review.click('.pd-task-controls > button');
	await review.waitFor('!document.querySelector(".pd-summary-task")');

	// 8. Wide rail dismissed while a task runs: the task settles meanwhile, and the
	// rail restored from the trigger lists the outcome instead of filtering it out.
	await review.evaluate(emitTasks((now) => [{ taskId: 'bg-fresh', command: 'pnpm test', note: '运行测试', pid: 30003, logFile: 'C:\\logs\\bg-fresh.log', startedAt: now - 1000, status: 'running' }], 'idle'));
	await review.waitFor(`document.querySelector('${section}')?.dataset.bgState === "running"`);
	await review.click(trigger);
	await review.waitFor('document.querySelector(".pd-summary-dock").hidden');
	await review.evaluate(emitTasks((now) => [{ taskId: 'bg-fresh', command: 'pnpm test', note: '运行测试', pid: 30003, logFile: 'C:\\logs\\bg-fresh.log', startedAt: now - 30000, endedAt: now - 1000, exitCode: 2, status: 'failed', delivered: true }], 'idle'));
	await review.assert(`!${hasDot}`, 'Nothing runs any more, so the dismissed rail gets no dot');
	await review.click(trigger);
	await review.waitFor(`document.querySelector('${section}')?.dataset.bgState === "failed"`);
	await hoverSection();
	const restoredText = await review.evaluate(sectionText);
	assert.ok(restoredText.includes('运行测试'), 'the restored rail lists the task that settled while it was dismissed');
	assert.ok(restoredText.includes('失败 (退出码 2)'), 'with the failure that happened while it was dismissed');
	await review.screenshot(`bgtasks-09-rail-restored-${theme}`);
}
