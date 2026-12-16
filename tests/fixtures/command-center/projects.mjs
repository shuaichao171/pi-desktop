// node tests/fixtures/model-settings/run.mjs --run --scenario=../command-center/projects.mjs
// Real renderer, isolated workspace registry and in-memory navigation.
function installProjectSearch() {
	const fixture = window.__modelReview, bridge = window.piDesktop;
	const paths = ['C:/开发/桌面应用', 'C:/官网/组件库', 'D:/运营后台/组件库', 'D:/设计/studio', 'D:/研究/跨平台数据可视化与交互设计实验室'];
	const temporary = [fixture.snapshot.cwd, 'C:/临时会话/组件库'];
	const state = window.__projectSearch = { paths, switches: [], failNext: false };
	const titles = ['整理设置选项', '精简导航菜单', '调整表格列宽', '星图配色方案'];
	const sessions = Object.fromEntries(titles.map((name, index) => [paths[index], {
		id: 'session-' + index, path: paths[index] + '/saved.jsonl', name, firstMessage: name,
		modified: new Date(Date.now() - (index + 1) * 60000).toISOString(), messageCount: 1,
	}]));
	bridge.getDefaultWorkspace = async () => temporary[0];
	bridge.listConversationWorkspaces = async () => temporary;
	bridge.listWorkspaces = async () => [...paths, ...temporary];
	bridge.listSessions = async cwd => sessions[cwd] ? [structuredClone(sessions[cwd])] : [];
	bridge.getProjectNickname = async cwd => ({ nickname: cwd === paths[3] ? '星图设计工作室' : null, hasWorkspaceFile: false });
	bridge.searchSessionsPage = async ({ query }) => {
		const rows = query === '星图' ? [{ ...sessions[paths[3]], cwd: paths[3] }] : [];
		return { sessions: rows, total: rows.length, truncated: false };
	};
	function restore(cwd) {
		const { id, path, name } = sessions[cwd];
		const messages = [{ id, role: 'user', text: name, order: 0, status: 'done' }];
		Object.assign(fixture.snapshot, { cwd, sessionId: id, sessionPath: path, messages, historyTotal: 1 });
	}
	restore(paths[0]);
	bridge.switchWorkspace = async (cwd, options) => {
		state.switches.push({ cwd, fresh: Boolean(options?.fresh) });
		if (state.failNext) { state.failNext = false; throw new Error('项目目录暂时不可用'); }
		restore(cwd);
		fixture.emitAgent({ type: 'reset', cwd });
		fixture.emitAgent({ ...structuredClone(fixture.snapshot), type: 'ready' });
		fixture.emitAgent({ type: 'status', status: 'idle' });
	};
}

export default async function projectSearchScenario(review) {
	const state = 'window.__projectSearch', fixture = `(${installProjectSearch.toString()})()`;
	const input = '.pd-search-input', projects = '.pd-search-scopes [data-segment-key=projects]';
	const rows = `[...document.querySelectorAll('.pd-search-result[data-search-project]')]`;
	const active = `document.querySelector('${projects}')?.getAttribute('aria-pressed') === 'true'`;
	const open = async () => {
		await review.key('k', { ctrl: true });
		await review.waitFor(`document.activeElement === document.querySelector('${input}')`);
	};
	await review.viewport(1360, 880);
	await review.reducedMotion(true);
	await review.reloadWithFixture(fixture);
	await open();
	await review.fill(input, '星图');
	await review.waitFor(`${rows}.length === 1 && document.querySelector('.pd-search-results').textContent.includes('星图配色方案')`);
	await review.assert(`${rows}[0].dataset.searchProject === ${state}.paths[3] && ${rows}[0].textContent.includes('星图设计工作室')`, 'All results include a nickname-only project match alongside matching conversations');
	await review.screenshot('project-search-mixed');
	await review.fill(input, '');
	await review.click(projects);
	await review.waitFor(`${active} && ${rows}.length === ${state}.paths.length`);
	await review.assert(`${state}.paths.every(path => ${rows}.some(row => row.dataset.searchProject === path))`, 'The empty Projects tab lists each registered project including the empty one and excludes temporary conversations');
	await review.assert(`${rows}.every(row => row.textContent.includes(row.dataset.searchProject))`, 'Namesakes show distinct full paths');
	await review.screenshot('project-search-all');
	await review.click('.pd-search-scopes [data-segment-key=sessions]');
	await review.fill(input, '：组件库 后台');
	await review.assert(`${active} && ${rows}.length === 1 && ${rows}[0].dataset.searchProject === ${state}.paths[2]`, 'A full-width colon overrides the current scope and matches terms across directory and parent');
	await review.key('Escape');

	await review.click('.pd-activity-automations');
	await open();
	await review.fill(input, ':组件库');
	await review.assert(`${active} && ${rows}.length === 2`, 'The ASCII prefix lists both matching projects from another page');
	await review.key('ArrowDown');
	await review.key('ArrowUp');
	await review.assert(`${rows}[0].getAttribute('aria-selected') === 'true'`, 'ArrowUp returns to the first project');
	await review.key('ArrowDown');
	const index = await review.evaluate(`${state}.paths.indexOf(${rows}[1].dataset.searchProject)`);
	await review.evaluate(`${state}.failNext = true`);
	await review.key('Enter');
	await review.waitFor(`document.querySelector('.pd-search-error')?.textContent.includes('项目目录暂时不可用')`);
	await review.assert(`document.activeElement.matches('${input}') && document.activeElement.value === ':组件库' && window.__modelReview.snapshot.cwd === ${state}.paths[0]`, 'Failure preserves the current project and the focused query for retry');
	await review.key('Enter');
	await review.waitFor(`!document.querySelector('.pd-search-dialog') && Boolean(document.querySelector('.pd-chat-view-host:not([hidden]) [data-message-id="session-${index}"]'))`);
	await review.assert(`${state}.switches.length === 2 && ${state}.switches.every(item => item.cwd === ${state}.paths[${index}] && !item.fresh)`, 'Retry opens the selected namesake and resumes its saved conversation without requesting a fresh one');
	await review.assert('window.__modelReview.unexpected.length === 0 && window.__modelReview.errors.length === 0', 'Project switching uses only the mocked bridge calls');

	await review.viewport(400, 760);
	await review.reloadWithFixture(`localStorage.setItem('pi-desktop.theme', 'light'); localStorage.removeItem('pi-desktop.search-history.v1'); ${fixture}`);
	await open();
	await review.click(projects);
	await review.waitFor(`${rows}.length === 5 && ${rows}.some(row => row.textContent.includes('星图设计工作室'))`);
	await review.assert(`[...document.querySelectorAll('.pd-search-panel,.pd-search-scopes,.pd-search-results')].every(node => {
		const r = node.getBoundingClientRect();
		return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && node.scrollWidth <= node.clientWidth + 1;
	})`, 'Scopes and long project paths fit a 400px window without horizontal scrolling');
	await review.screenshot('project-search-narrow-light');
}
