// Split panes, side chats and the pai window have no conversation summary, so
// their background tasks are listed above the composer with a stop action.
// Run after build:
// node tests/fixtures/model-settings/run.mjs --run --width=460 --height=780 --scenario=../background-tasks/pane-scenarios.mjs
import assert from 'node:assert/strict';

const windows = {
	pane: { windowMode: 'pane' },
	'side-chat': { windowMode: 'pane', sideChat: true },
	pai: { windowMode: 'pai' },
};

export default async function paneBackgroundTasksScenarios(review) {
	await review.waitFor('window.__modelReview?.ready === true');
	await review.reducedMotion(true);
	const list = '.pd-compact-tasks';
	for (const [name, info] of Object.entries(windows)) {
		await review.reloadWithFixture(`
			const { getAppInfo } = window.piDesktop;
			window.piDesktop.getAppInfo = async () => ({ ...await getAppInfo(), ...${JSON.stringify(info)} });
		`);
		await review.waitFor('Boolean(document.querySelector(".pd-app-shell:is(.is-pane, .is-pai) .pd-composer-shell"))');
		await review.assert(`getComputedStyle(document.querySelector('${list}')).display === 'none'`, `${name}: nothing is shown without tasks`);
		await review.evaluate(`(() => {
			const f = window.__modelReview, now = Date.now(), path = 'C:\\\\renderer-review\\\\pane.jsonl';
			f.stopped = [];
			window.piDesktop.stopBackgroundTask = async id => { f.stopped.push(id); return true; };
			Object.assign(f.snapshot, { status: 'idle', sessionId: 'pane', sessionPath: path, historyTotal: 2, activities: [], backgroundTasks: [],
				runs: [{ id: 'r', status: 'completed', startedAt: now - 30000, finishedAt: now - 15000 }],
				messages: [{ id: 'u', runId: 'r', order: 0, role: 'user', text: '启动开发服务器', status: 'done' }, { id: 'a', runId: 'r', order: 1, role: 'assistant', text: '开发服务器已在后台运行。', status: 'done' }] });
			f.emitAgent({ ...structuredClone(f.snapshot), type: 'ready' });
			f.emitAgent({ type: 'background-tasks', sessionId: 'pane', sessionPath: path, tasks: [{ taskId: 'bg-dev', command: 'pnpm dev --host 127.0.0.1', note: '开发服务器', pid: 24680, logFile: 'C:\\\\logs\\\\bg-dev.log', startedAt: now - 18000, status: 'running' }] });
		})()`);
		await review.waitFor(`document.querySelector('${list} .pd-summary-tasks')?.dataset.bgState === 'running'`);
		await review.assert(`(() => {
			const box = document.querySelector('${list}').getBoundingClientRect(), composer = document.querySelector('.pd-composer-shell').getBoundingClientRect();
			return box.bottom <= composer.top + 1 && box.left >= 0 && box.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
		})()`, `${name}: the list fits above the composer`);
		await review.screenshot(`pane-tasks-${name}`);
		await review.click(`${list} .pd-summary-task-toggle`);
		await review.waitFor(`document.querySelector('${list} .pd-summary-task-detail')?.textContent.includes('bg-dev.log')`);
		await review.click(`${list} .pd-summary-task-stop`);
		assert.deepEqual(await review.evaluate('window.__modelReview.stopped'), ['bg-dev'], `${name}: the task can be stopped`);
	}
}
