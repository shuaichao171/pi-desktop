// 识别项目目录：未归属的空对话，第一条消息里写了目录时，在输入框上方弹出横幅；
// 选择「转移」后横幅立即消失、前台先把对话移入目标项目，后台等本轮回复结束再把记录复制到项目并删除临时会话。设置中默认开启，可关闭。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { AttachmentStore } from '../packages/agent/src/attachmentStore.ts';
import { detectMessageProject, normalizeProjectAutoAssign, projectPathCandidates, setProjectAutoAssignEnabled } from '../packages/ui/src/projectAutoAssign.ts';
import { backendWorkspaceForSession, displayWorkspaceForSession, useChatStore } from '../packages/ui/src/store.ts';
import { operationFeedback } from '../packages/ui/src/operationFeedback.ts';
import { sessionOpenMetrics } from '../packages/ui/src/sessionOpenMetrics.ts';

const projects = ['E:\\ai-work2\\pi_desttop', 'E:\\ai-work2\\other', 'D:\\code\\app', 'D:\\code\\app\\packages\\web', '/home/me/site'];

test('preference is on by default and only an explicit false turns it off', () => {
	assert.equal(normalizeProjectAutoAssign(null), true);
	assert.equal(normalizeProjectAutoAssign(undefined), true);
	assert.equal(normalizeProjectAutoAssign('nope'), true);
	assert.equal(normalizeProjectAutoAssign(false), false);
});

test('a leading project path is recognized regardless of separators and case', () => {
	assert.equal(detectMessageProject('E:\\ai-work2\\pi_desttop 审查项目', projects), 'E:\\ai-work2\\pi_desttop');
	assert.equal(detectMessageProject('e:/AI-WORK2/pi_desttop/ 审查项目', projects), 'E:\\ai-work2\\pi_desttop');
	assert.equal(detectMessageProject('E:\\\\ai-work2\\\\pi_desttop', projects), 'E:\\ai-work2\\pi_desttop');
	assert.equal(detectMessageProject('E:\\ai-work2\\pi_desttop审查项目', projects), 'E:\\ai-work2\\pi_desttop');
});

test('paths inside a project, quoted paths and mid-sentence paths resolve to the deepest project', () => {
	assert.equal(detectMessageProject('请看 "D:\\code\\app\\src\\main.ts" 的报错', projects), 'D:\\code\\app');
	assert.equal(detectMessageProject('修改 D:\\code\\app\\packages\\web\\index.html。', projects), 'D:\\code\\app\\packages\\web');
	assert.equal(detectMessageProject('review /home/me/site/src please', projects), '/home/me/site');
});

test('similar names, roots, unknown paths and POSIX case differences do not match', () => {
	assert.equal(detectMessageProject('E:\\ai-work2\\pi_desttop2 审查', projects), null);
	assert.equal(detectMessageProject('E:\\ai-work2\\pi_desttop.v2 审查', projects), null);
	assert.equal(detectMessageProject('F:\\elsewhere 审查', projects), null);
	assert.equal(detectMessageProject('review /home/me/SITE', projects), null);
	assert.equal(detectMessageProject('审查一下这个项目', projects), null);
	assert.equal(detectMessageProject('C:\\ anything', ['C:\\', '/']), null);
	assert.equal(detectMessageProject('xE:\\ai-work2\\pi_desttop', projects), null);
});

test('several different projects only resolve when the message opens with one', () => {
	assert.equal(detectMessageProject('比较 E:\\ai-work2\\pi_desttop 和 E:\\ai-work2\\other', projects), null);
	assert.equal(detectMessageProject('E:\\ai-work2\\other 参考 E:\\ai-work2\\pi_desttop 的实现', projects), 'E:\\ai-work2\\other');
	assert.equal(detectMessageProject('E:\\ai-work2\\other\\a 与 E:\\ai-work2\\other\\b', projects), 'E:\\ai-work2\\other');
});

test('path candidates cover quoted paths, paths glued to Chinese text and UNC shares', () => {
	assert.deepEqual(projectPathCandidates('E:\\ai-work2\\pi_desttop 审查项目'), ['E:\\ai-work2\\pi_desttop']);
	assert.deepEqual(projectPathCandidates('E:\\ai-work2\\pi_desttop审查项目'), ['E:\\ai-work2\\pi_desttop审查项目', 'E:\\ai-work2\\pi_desttop']);
	assert.equal(projectPathCandidates('请看 "C:\\Program Files\\App\\x.txt" 报错')[0], 'C:\\Program Files\\App\\x.txt');
	assert.deepEqual(projectPathCandidates('review /home/me/site/src please.'), ['/home/me/site/src']);
	assert.deepEqual(projectPathCandidates('https://a.com/x and/or E:/x/y。'), ['E:/x/y']);
	assert.deepEqual(projectPathCandidates('\\\\server\\share\\dir 看看'), ['\\\\server\\share\\dir']);
	assert.deepEqual(projectPathCandidates('随便聊聊'), []);
});

// ---- store integration ----

const project = 'C:/projects/source';
const temporary = 'C:/conversations/temp';
const source = `${temporary}/current.jsonl`;
const from = { cwd: temporary, sessionPath: source };
const to = { cwd: project, sessionPath: `${project}/current.jsonl` };
const picture = { kind: 'image', name: 'next.png', mimeType: 'image/png', data: 'YQ==' };
const note = { kind: 'text', name: 'notes.txt', mimeType: 'text/plain', text: 'Pending details' };
function attachDraftStorage(t, bridge) {
	const root = mkdtempSync(join(tmpdir(), 'pi-move-draft-'));
	t.after(() => rmSync(root, { recursive: true }));
	const storage = new AttachmentStore(root);
	bridge.getInputDraft = async scope => storage.getDraft(scope);
	bridge.saveInputDraft = async request => storage.saveDraft(request);
	bridge.putInputAttachment = async (scope, file) => storage.put(scope, file);
	bridge.readInputAttachment = async (scope, id) => storage.read(scope, id);
	const attachmentIds = [picture, note].map(file => storage.put(from, file).id);
	storage.saveDraft({ ...from, expectedVersion: 0, text: 'Next turn', attachmentIds });
	return storage;
}
const tick = async () => { for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve)); };
function fixture({ cwd = temporary, messages = [], resolved = null, moveError = null, registerError = null, sessionLists = {} } = {}) {
	const calls = [], prompts = [];
	const knownWorkspaces = [project, temporary];
	const lists = {
		[temporary]: [{ path: `${temporary}/current.jsonl`, id: 'current', firstMessage: `${project} 审查项目`, modified: new Date().toISOString(), messageCount: 1 }],
		[project]: [],
		...sessionLists,
	};
	const bridge = {
		listWorkspaces: async () => [...knownWorkspaces],
		listConversationWorkspaces: async () => [temporary],
		getDefaultWorkspace: async () => temporary,
		getInputDraft: async () => ({ text: '', attachments: [], missing: [], version: 0 }),
		saveInputDraft: async request => ({ ...request, version: request.expectedVersion + 1 }),
		listSessions: async target => [...(lists[target] ?? [])],
		listSessionsPage: async target => ({ sessions: [...(lists[target] ?? [])], total: (lists[target] ?? []).length, hasMore: false, revision: 1 }),
		prompt: async text => { prompts.push(text); },
		resolveProjectDirectory: async candidates => { calls.push(['resolve', candidates]); return resolved; },
		registerProjectWorkspace: async target => {
			calls.push(['register', target]);
			if (registerError) throw new Error(registerError);
			if (!knownWorkspaces.includes(target)) knownWorkspaces.push(target);
			return target;
		},
		moveSessionToWorkspace: async (path, target) => {
			calls.push(['move', path, target]);
			if (moveError) throw new Error(moveError);
			if (!knownWorkspaces.includes(target)) knownWorkspaces.push(target);
			return { path: `${target}/current.jsonl`, cwd: target, moveId: 'move-test' };
		},
		switchWorkspace: async target => { calls.push(['switchWorkspace', target]); },
		removeWorkspace: async target => {
			calls.push(['removeWorkspace', target]);
			const idx = knownWorkspaces.indexOf(target);
			if (idx >= 0) knownWorkspaces.splice(idx, 1);
		},
		switchSession: async path => {
			calls.push(['switchSession', path]);
			const target = path.slice(0, path.lastIndexOf('/'));
			const id = path === source ? 'current' : path.endsWith('/other.jsonl') ? 'other' : 'moved';
			useChatStore.getState().handleEvent({ type: 'ready', cwd: target, sessionId: id, sessionPath: path, model: 'model', modelProvider: 'provider',
				thinkingLevel: 'off', availableThinkingLevels: ['off'], contextUsage: null, messages: [], activities: [], fileChanges: [] });
		},
		deleteSession: async path => { calls.push(['delete', path]); },
	};
	useChatStore.setState({ bridge, cwd, sessionId: 'current', sessionPath: `${cwd}/current.jsonl`, status: 'idle',
		workspaces: [...knownWorkspaces], conversationWorkspaces: [temporary], defaultWorkspace: temporary, messages,
		sessionsByWorkspace: { [temporary]: [...lists[temporary]], [project]: [...lists[project]] } });
	return { bridge, calls, prompts, lists, knownWorkspaces };
}

beforeEach(() => {
	sessionOpenMetrics.cancel();
	useChatStore.setState(useChatStore.getInitialState(), true);
	setProjectAutoAssignEnabled(true);
});

test('a message naming an opened project is sent where it is and offers a move', async () => {
	const host = fixture();
	await useChatStore.getState().send('C:\\projects\\source 审查项目');
	assert.deepEqual(host.prompts, ['C:\\projects\\source 审查项目'], 'the message is sent unchanged in the temporary conversation');
	await tick();
	assert.equal(useChatStore.getState().cwd, temporary);
	assert.deepEqual(useChatStore.getState().projectOffer, { sessionId: 'current', sourceCwd: temporary, sourcePath: source, directory: project, registered: true, state: 'offered' });
	assert.equal(host.calls.length, 0, 'opened projects match without asking the main process');
});

test('a late project lookup cannot offer the first message’s directory to another conversation', async () => {
	const host = fixture();
	const lookup = Promise.withResolvers();
	host.bridge.resolveProjectDirectory = () => lookup.promise;
	await useChatStore.getState().send('D:/new/app 审查项目');
	await useChatStore.getState().selectSession(temporary, temporary + '/other.jsonl');
	lookup.resolve('D:/new/app');
	await tick();
	assert.equal(useChatStore.getState().projectOffer, null);
	useChatStore.getState().acceptProjectOffer();
	await tick();
	assert.equal(host.calls.some(([kind]) => kind === 'move'), false);
});

test('accepting a stale offer cannot move a different transcript with the same id', async () => {
	const host = fixture();
	await useChatStore.getState().send(project + ' 审查项目');
	await tick();
	assert.ok(useChatStore.getState().projectOffer);
	useChatStore.setState({ sessionPath: temporary + '/copy.jsonl' });
	useChatStore.getState().acceptProjectOffer();
	await tick();
	assert.equal(host.calls.some(([kind]) => kind === 'move'), false);
});

test('a pending move follows its source path, not a different copy with the same id', async () => {
	const host = fixture();
	await useChatStore.getState().send(project + ' 审查项目');
	await tick();
	const state = useChatStore.getState;
	state().handleEvent({ type:'status', status:'busy' });
	state().acceptProjectOffer();
	const copy = temporary + '/copy.jsonl';
	useChatStore.setState({ sessionPath: copy });
	state().handleEvent({ type:'status', status:'idle' });
	await tick();
	assert.equal(host.calls.length, 0, 'the copy becoming idle cannot settle the source');
	assert.equal(displayWorkspaceForSession(state().pendingSessionMoves, temporary, copy, state().sessionId), temporary);
	state().handleEvent({type:'session-runtime', cwd:temporary, path:source, runtime:{phase:'idle'}});
	await tick();
	assert.deepEqual(host.calls, [['move', source, project], ['delete', source]]);
	assert.equal(state().sessionPath, copy);
});

for (const hosted of [false, true]) test('a settling move respects a newer selection during its window lookup (hosted=' + hosted + ')', async () => {
	const host = fixture(), gate = Promise.withResolvers();
	const state = useChatStore.getState, other = temporary + '/other.jsonl';
	host.bridge.focusHostedSession = async path => path === other ? gate.promise : false;
	await state().send(project + ' 审查项目');
	await tick();
	state().handleEvent({ type:'status', status:'busy' });
	state().acceptProjectOffer();
	const selection = state().selectSession(temporary, other);
	state().handleEvent({ type:'status', status:'idle' });
	await tick();
	const commandsWhileChecking = [...host.calls];
	gate.resolve(hosted);
	assert.equal(await selection, !hosted);
	await tick();
	assert.deepEqual(commandsWhileChecking, []);
	assert.equal(state().sessionPath, hosted ? to.sessionPath : other);
	assert.equal(state().pendingSessionMoves.length, 0);
	assert.deepEqual(host.calls.filter(c => c[0] === 'delete'), [['delete', source]]);
});

test('rolling back an unopened copy cannot supersede a newer user selection still checking its host', async () => {
	const host = fixture(), staged = Promise.withResolvers(), next = Promise.withResolvers();
	const state = useChatStore.getState, other = temporary + '/other.jsonl';
	host.bridge.focusHostedSession = async path => path === to.sessionPath ? staged.promise : path === other ? next.promise : false;
	await state().send(project + ' 审查项目');
	await tick();
	state().acceptProjectOffer();
	await tick();
	assert.equal(state().checkingHostedSelection(), true);
	const selection = state().selectSession(temporary, other);
	staged.resolve(false);
	await tick();
	next.resolve(false);
	assert.equal(await selection, true);
	await tick();
	assert.equal(state().sessionPath, other);
	assert.deepEqual(host.calls.filter(c => c[0] === 'switchSession'), [['switchSession', other]]);
	assert.deepEqual(host.calls.filter(c => c[0] === 'delete'), [['delete', to.sessionPath]]);
});

test('accepting during a reply dismisses the bar and moves the UI immediately, then relocates on disk once idle', async () => {
	const host = fixture();
	await useChatStore.getState().send(`${project} 审查项目`);
	await tick();
	useChatStore.getState().handleEvent({ type: 'status', status: 'busy' });
	useChatStore.getState().acceptProjectOffer();
	await tick();
	// Banner is gone immediately and UI already shows the conversation inside the target project.
	assert.equal(useChatStore.getState().projectOffer, null);
	assert.equal(useChatStore.getState().pendingSessionMoves.length, 1);
	assert.equal(useChatStore.getState().pendingSessionMoves[0].state, 'waiting');
	assert.equal(displayWorkspaceForSession(useChatStore.getState().pendingSessionMoves, useChatStore.getState().cwd, useChatStore.getState().sessionPath, useChatStore.getState().sessionId), project);
	assert.equal(useChatStore.getState().sessionsByWorkspace[temporary].some(s => s.path === source), false, 'removed from unassigned list immediately');
	assert.equal(useChatStore.getState().sessionsByWorkspace[project].some(s => s.path === source), true, 'placed into target project immediately');
	assert.equal(host.calls.length, 0, 'disk relocation waits while the reply is still running');
	// Refreshing either workspace while running keeps the optimistic placement intact.
	await useChatStore.getState().refreshWorkspaceSessions(temporary);
	await useChatStore.getState().refreshWorkspaceSessions(project);
	assert.equal(useChatStore.getState().sessionsByWorkspace[temporary].some(s => s.path === source), false);
	assert.equal(useChatStore.getState().sessionsByWorkspace[project].some(s => s.path === source), true);
	// Once the reply ends, backend relocates, opens the copy, transfers draft scope and deletes the source.
	const delivery = { id: 'delivery', tool: 'present', order: 1, runId: 'turn', status: 'done', presentedFiles: [{ path: 'report.md' }] };
	const changes = [{ path: 'report.md', added: 1, removed: 0 }];
	useChatStore.setState({ activities: [delivery], fileChanges: changes, fileChangeTurns: [{ runId: 'turn', items: changes }], fileChangeActiveRunId: 'turn' });
	const switchSession = host.bridge.switchSession;
	let preview, previewChanges;
	host.bridge.switchSession = async path => {
		preview = useChatStore.getState().activities[0]?.presentedFiles;
		const { fileChanges, fileChangeTurns, fileChangeActiveRunId } = useChatStore.getState();
		previewChanges = [fileChanges, fileChangeTurns, fileChangeActiveRunId];
		return switchSession(path);
	};
	useChatStore.getState().handleEvent({ type: 'status', status: 'idle' });
	await tick();
	assert.deepEqual(preview, [{ path: 'report.md', moved: true }], 'the temporary preview cannot open a same-named file in the target');
	assert.deepEqual(previewChanges, [[], [], null], 'a moved preview cannot offer source changes against destination files');
	assert.equal(delivery.presentedFiles[0].moved, undefined, 'a failed switch can still restore the original card');
	assert.deepEqual(host.calls.map(call => call[0]), ['move', 'switchWorkspace', 'switchSession', 'delete']);
	assert.deepEqual(host.calls[0], ['move', source, project]);
	assert.deepEqual(host.calls.at(-1), ['delete', source]);
	assert.equal(useChatStore.getState().cwd, project);
	assert.equal(useChatStore.getState().sessionPath, `${project}/current.jsonl`);
	assert.equal(useChatStore.getState().projectOffer, null);
	assert.equal(useChatStore.getState().pendingSessionMoves.length, 0);
	assert.equal(useChatStore.getState().backgroundDraftTransfers.some(t => t.from.sessionPath === source && t.to.sessionPath === `${project}/current.jsonl`), true);
});

test('accepting an unregistered folder during a reply adds and registers the project immediately', async () => {
	const host = fixture({ resolved: 'D:\\new\\app' });
	await useChatStore.getState().send('D:\\new\\app 审查项目');
	await tick();
	assert.deepEqual(host.calls[0], ['resolve', ['D:\\new\\app']]);
	assert.deepEqual(useChatStore.getState().projectOffer, { sessionId: 'current', sourceCwd: temporary, sourcePath: source, directory: 'D:\\new\\app', registered: false, state: 'offered' });
	useChatStore.getState().handleEvent({ type: 'status', status: 'busy' });
	useChatStore.getState().acceptProjectOffer();
	assert.equal(useChatStore.getState().projectOffer, null);
	assert.equal(useChatStore.getState().workspaces.includes('D:\\new\\app'), true, 'new project appears in sidebar immediately');
	assert.equal(useChatStore.getState().sessionsByWorkspace['D:\\new\\app']?.some(s => s.path === source), true);
	await tick();
	assert.deepEqual(host.calls[1], ['register', 'D:\\new\\app'], 'unregistered folder is persisted immediately while reply runs');
	useChatStore.getState().handleEvent({ type: 'status', status: 'idle' });
	await tick();
	assert.equal(host.calls.some(call => call[0] === 'move' && call[1] === source && call[2] === 'D:\\new\\app'), true);
	assert.equal(useChatStore.getState().pendingSessionMoves.length, 0);
});

test('switching away during a pending move routes re-selection to sourceCwd and finishes quietly in the background', async t => {
	const otherWorkspace = 'C:/projects/other';
	const otherPath = `${otherWorkspace}/other.jsonl`;
	const host = fixture({ sessionLists: { [otherWorkspace]: [{ path: otherPath, id: 'other', firstMessage: 'other', modified: new Date().toISOString(), messageCount: 1 }] } });
	const storage = attachDraftStorage(t, host.bridge);
	const gate = Promise.withResolvers();
	const reads = [];
	host.bridge.readInputAttachment = async (scope, id) => {
		const file = storage.read(scope, id);
		if (scope.sessionPath === to.sessionPath) {
			reads.push(file);
			if (file.kind === 'text') await gate.promise;
		}
		return file;
	};
	host.knownWorkspaces.push(otherWorkspace);
	useChatStore.setState({ workspaces: [...host.knownWorkspaces] });
	await useChatStore.getState().send(`${project} 审查项目`);
	await tick();
	useChatStore.getState().handleEvent({ type: 'status', status: 'busy' });
	useChatStore.getState().acceptProjectOffer();
	await tick();
	// Switch away to another conversation while the moved conversation keeps running in the background.
	await useChatStore.getState().selectSession(otherWorkspace, otherPath);
	assert.equal(useChatStore.getState().cwd, otherWorkspace);
	assert.equal(useChatStore.getState().sessionPath, otherPath);
	// Clicking the pending-moved row under `project` resolves to its real backend workspace (`temporary`).
	assert.equal(backendWorkspaceForSession(useChatStore.getState().pendingSessionMoves, project, source), temporary);
	await useChatStore.getState().selectSession(project, source);
	assert.equal(host.calls.at(-2)[0], 'switchWorkspace');
	assert.equal(host.calls.at(-2)[1], temporary);
	// Switch back to `other`, then let the background conversation settle.
	await useChatStore.getState().selectSession(otherWorkspace, otherPath);
	const callsBeforeSettle = host.calls.length;
	useChatStore.getState().handleEvent({ type: 'session-runtime', cwd: temporary, path: source, runtime: { phase: 'idle' } });
	await tick();
	assert.deepEqual(reads, [picture, note]);
	assert.deepEqual(host.calls.slice(callsBeforeSettle), [['move', source, project]], 'deletion waits for the last attachment read');
	host.lists[project] = [{ ...host.lists[temporary][0], path: to.sessionPath }];
	await useChatStore.getState().refreshWorkspaceSessions(project);
	assert.deepEqual(useChatStore.getState().sessionsByWorkspace[project].map(row => row.path), [source], 'the staged copy cannot be opened mid-transfer');
	gate.resolve();
	await tick();
	const [transfer] = useChatStore.getState().backgroundDraftTransfers;
	assert.deepEqual(transfer.from, from);
	assert.deepEqual(transfer.to, to);
	assert.deepEqual(transfer.relocatedDraft, { text: 'Next turn', attachments: [picture, note] });
	storage.releaseScope(from);
	const reopened = new AttachmentStore(storage.root);
	const draft = reopened.getDraft(to);
	assert.equal(draft.text, 'Next turn');
	assert.deepEqual(draft.attachments.map(ref => reopened.read(to, ref.id)), [picture, note]);
	const settleCalls = host.calls.slice(callsBeforeSettle).map(call => call[0]);
	assert.deepEqual(settleCalls, ['move', 'delete'], 'background relocation never steals focus from the active conversation');
	assert.equal(useChatStore.getState().cwd, otherWorkspace);
	assert.equal(useChatStore.getState().sessionPath, otherPath);
	assert.equal(useChatStore.getState().pendingSessionMoves.length, 0);
});

test('moving a draft during recovery combines the original files with local additions only once', async t => {
	const { bridge, calls } = fixture();
	const storage = attachDraftStorage(t, bridge);
	const added = { ...note, name: 'pasted.txt' };
	let merges = 0;
	useChatStore.setState({ readMoveDraft: async (_scope, saved) => {
		if (!saved) return;
		if (++merges > 2) throw new Error('A new array containing the same files is already verified');
		return { ...saved, attachments: [...saved.attachments, added] };
	} });
	await useChatStore.getState().send(project + ' 审查项目');
	await tick();
	useChatStore.getState().acceptProjectOffer();
	await tick();
	assert.equal(merges, 2);
	assert.deepEqual(storage.getDraft(to).attachments.map(ref => storage.read(to, ref.id)), [picture, note, added]);
	assert.deepEqual(calls.at(-1), ['delete', source]);
});

test('foreground handoff includes edits made while the previous draft is being verified', async t => {
	const { bridge, calls } = fixture();
	const storage = attachDraftStorage(t, bridge);
	let local = { text: 'More recent than disk', attachments: [picture] };
	useChatStore.setState({ readMoveDraft: async () => local });
	bridge.readInputAttachment = async (scope, id) => {
		const file = storage.read(scope, id);
		if (file.kind === 'image') local = { text: 'Latest edit', attachments: [note] };
		return file;
	};
	await useChatStore.getState().send(`${project} 审查项目`);
	await tick();
	useChatStore.getState().acceptProjectOffer();
	await tick();
	const draft = storage.getDraft(to);
	assert.equal(draft.text, 'Latest edit');
	assert.deepEqual(draft.attachments.map(ref => storage.read(to, ref.id)), [note]);
	assert.deepEqual(calls.at(-1), ['delete', source]);
});

for (const when of ['before the move', 'during attachment staging', 'during the save']) {
	test(`a project move preserves an independent draft written ${when}`, async t => {
		const { bridge, calls } = fixture();
		const storage = attachDraftStorage(t, bridge);
		const other = { ...note, text: 'independent attachment' };
		const writeOther = () => {
			const ref = storage.put(to, other);
			storage.saveDraft({ ...to, expectedVersion: 0, text: 'Other window', attachmentIds: [ref.id] });
		};
		if (when === 'before the move') writeOther();
		const method = when === 'during the save' ? 'saveInputDraft' : 'putInputAttachment';
		const original = bridge[method];
		bridge[method] = async (...args) => {
			bridge[method] = original;
			if (when !== 'before the move') writeOther();
			return original(...args);
		};
		await useChatStore.getState().send(project + ' 审查项目');
		await tick();
		useChatStore.getState().acceptProjectOffer();
		await tick();
		const saved = storage.getDraft(to);
		assert.equal(saved.text, 'Other window');
		assert.deepEqual(saved.attachments.map(ref => storage.read(to, ref.id)), [other]);
		assert.equal(storage.getDraft(from).text, 'Next turn');
		assert.equal(calls.some(([kind, path]) => kind === 'delete' && path === source), false);
		assert.equal(useChatStore.getState().projectOffer?.state, 'failed');
	});
}

for (const problem of ['save', 'wrong text', 'lost attachment', 'unreadable attachment', 'cleared while reading']) {
	test(`a failed draft handoff (${problem}) keeps the source and rolls back the staged copy`, async t => {
		const { bridge, calls } = fixture();
		const storage = attachDraftStorage(t, bridge);
		bridge.saveInputDraft = async request => {
			if (problem === 'save') throw new Error('Disk full');
			return storage.saveDraft(request);
		};
		bridge.getInputDraft = async scope => {
			const saved = storage.getDraft(scope);
			if (scope.sessionPath === to.sessionPath && saved.version) {
				if (problem === 'wrong text') saved.text = 'Stale';
				if (problem === 'lost attachment') saved.attachments.pop();
			}
			return saved;
		};
		bridge.readInputAttachment = async (scope, id) => {
			if (scope.sessionPath === to.sessionPath && problem === 'unreadable attachment') throw new Error('Unreadable file');
			if (scope.sessionPath === to.sessionPath && problem === 'cleared while reading') {
				storage.saveDraft({ ...to, text: '', attachmentIds: [], expectedVersion: storage.getDraft(to).version });
			}
			return storage.read(scope, id);
		};
		await useChatStore.getState().send(`${project} 审查项目`);
		await tick();
		useChatStore.getState().acceptProjectOffer();
		await tick();
		assert.deepEqual(calls, [['move', source, project], ['delete', to.sessionPath]]);
		assert.equal(useChatStore.getState().projectOffer?.state, 'failed');
		assert.equal(useChatStore.getState().sessionPath, source);
		assert.deepEqual(useChatStore.getState().backgroundDraftTransfers, []);
		assert.equal(storage.getDraft(from).text, 'Next turn');
		assert.deepEqual(storage.getDraft(from).attachments.map(ref => storage.read(from, ref.id)), [picture, note]);
		if (problem === 'unreadable attachment') {
			bridge.readInputAttachment = async (scope, id) => storage.read(scope, id);
			useChatStore.getState().acceptProjectOffer();
			await tick();
			assert.deepEqual(calls.at(-1), ['delete', source], 'retry can finish once attachments are readable again');
			assert.equal(useChatStore.getState().sessionPath, to.sessionPath);
		}
	});
}

test('a folder that is not a project yet moves immediately when already idle', async () => {
	const host = fixture({ resolved: 'D:\\new\\app' });
	await useChatStore.getState().send('D:\\new\\app 审查项目');
	await tick();
	assert.deepEqual(host.calls[0], ['resolve', ['D:\\new\\app']]);
	assert.deepEqual(useChatStore.getState().projectOffer, { sessionId: 'current', sourceCwd: temporary, sourcePath: source, directory: 'D:\\new\\app', registered: false, state: 'offered' });
	useChatStore.getState().acceptProjectOffer();
	await tick();
	assert.deepEqual(host.calls[1], ['move', source, 'D:\\new\\app']);
	assert.equal(useChatStore.getState().projectOffer, null);
	assert.equal(useChatStore.getState().pendingSessionMoves.length, 0);
});

test('a failed move rolls back and stays on the bar in foreground, or notifies with retry in background', async () => {
	const host = fixture({ moveError: '会话文件不存在' });
	await useChatStore.getState().send(`${project} 看看`);
	await tick();
	useChatStore.getState().acceptProjectOffer();
	await tick();
	assert.equal(useChatStore.getState().projectOffer.state, 'failed');
	assert.equal(useChatStore.getState().projectOffer.error, '会话文件不存在');
	assert.equal(useChatStore.getState().cwd, temporary);
	assert.equal(useChatStore.getState().pendingSessionMoves.length, 0);
	assert.equal(useChatStore.getState().sessionsByWorkspace[temporary].some(s => s.path === source), true, 'rolled back to unassigned list');
	useChatStore.getState().acceptProjectOffer();
	await tick();
	assert.equal(host.calls.filter(call => call[0] === 'move').length, 2, 'retry tries again');
	useChatStore.getState().dismissProjectOffer();
	assert.equal(useChatStore.getState().projectOffer, null);

	// Background failure notifies via operationFeedback instead of hijacking the other conversation's bar.
	const otherWorkspace = 'C:/projects/other';
	const otherPath = `${otherWorkspace}/other.jsonl`;
	const bgHost = fixture({ moveError: '磁盘只读' });
	bgHost.knownWorkspaces.push(otherWorkspace);
	useChatStore.setState({ workspaces: [...bgHost.knownWorkspaces] });
	await useChatStore.getState().send(`${project} 看看`);
	await tick();
	useChatStore.getState().handleEvent({ type: 'status', status: 'busy' });
	useChatStore.getState().acceptProjectOffer();
	await useChatStore.getState().selectSession(otherWorkspace, otherPath);
	useChatStore.getState().handleEvent({ type: 'session-runtime', cwd: temporary, path: source, runtime: { phase: 'idle' } });
	await tick();
	assert.equal(useChatStore.getState().projectOffer, null);
	assert.equal(useChatStore.getState().pendingSessionMoves.length, 0);
	const notice = operationFeedback.getSnapshot().find(item => item.id === `project-offer:${source}`);
	assert.ok(notice && notice.kind === 'error' && notice.title.includes('磁盘只读') && typeof notice.retry === 'function');
	operationFeedback.dismiss(`project-offer:${source}`);
});

test('removing the target project cancels a pending move and restores the session row', async () => {
	const host = fixture();
	await useChatStore.getState().send(`${project} 审查项目`);
	await tick();
	useChatStore.getState().handleEvent({ type: 'status', status: 'busy' });
	useChatStore.getState().acceptProjectOffer();
	assert.equal(useChatStore.getState().pendingSessionMoves.length, 1);
	await useChatStore.getState().removeWorkspace(project);
	assert.equal(useChatStore.getState().pendingSessionMoves.length, 0);
	assert.equal(useChatStore.getState().sessionsByWorkspace[temporary].some(s => s.path === source), true);
	useChatStore.getState().handleEvent({ type: 'status', status: 'idle' });
	await tick();
	assert.equal(host.calls.some(call => call[0] === 'move'), false, 'cancelled move never executes after project removal');
});

test('a second turn started while disk copy is in flight discards the stale copy and retries when settled', async () => {
	const host = fixture();
	let resolveFirstMove;
	let moveCount = 0;
	host.bridge.moveSessionToWorkspace = async (path, target) => {
		host.calls.push(['move', path, target]);
		moveCount += 1;
		if (moveCount === 1) {
			await new Promise(resolve => { resolveFirstMove = resolve; });
		}
		return { path: `${target}/current.jsonl`, cwd: target, moveId: 'move-test' };
	};
	await useChatStore.getState().send(`${project} 审查项目`);
	await tick();
	useChatStore.getState().acceptProjectOffer();
	// While the first copy is in flight, a new turn begins.
	useChatStore.getState().handleEvent({ type: 'status', status: 'busy' });
	resolveFirstMove();
	await tick();
	assert.deepEqual(host.calls.map(call => call[0]), ['move', 'delete'], 'stale copy is deleted instead of switching away from the new turn');
	assert.deepEqual(host.calls[1], ['delete', `${project}/current.jsonl`]);
	assert.equal(useChatStore.getState().pendingSessionMoves[0]?.state, 'waiting');
	assert.equal(useChatStore.getState().cwd, temporary);
	// When the second turn settles, the relocation completes normally.
	useChatStore.getState().handleEvent({ type: 'status', status: 'idle' });
	await tick();
	assert.equal(moveCount, 2);
	assert.equal(useChatStore.getState().cwd, project);
	assert.equal(useChatStore.getState().pendingSessionMoves.length, 0);
});

test('no offer when the setting is off, the message has no folder, or the conversation is not new and unassigned', async () => {
	let host = fixture({ resolved: 'D:\\new\\app' });
	setProjectAutoAssignEnabled(false);
	await useChatStore.getState().send(`${project} 审查项目`);
	await tick();
	assert.equal(useChatStore.getState().projectOffer, null);
	assert.equal(host.calls.length, 0);
	setProjectAutoAssignEnabled(true);

	fixture();
	await useChatStore.getState().send('随便聊聊');
	await tick();
	assert.equal(useChatStore.getState().projectOffer, null);

	fixture({ cwd: 'C:/projects/other' });
	useChatStore.setState({ workspaces: [project, 'C:/projects/other', temporary] });
	await useChatStore.getState().send(`${project} 审查项目`);
	await tick();
	assert.equal(useChatStore.getState().projectOffer, null);

	host = fixture({ messages: [{ id: 'old', order: 0, role: 'user', text: 'earlier', status: 'done' }] });
	await useChatStore.getState().send(`${project} 审查项目`);
	await tick();
	assert.equal(useChatStore.getState().projectOffer, null);
	assert.equal(host.prompts.length, 1);
});

for (const failing of ['workspace', 'session', 'interrupted']) {
	test(`a copy that cannot be opened (${failing}) is retired so the move can be retried`, async t => {
		const { bridge, calls, lists } = fixture();
		const storage = attachDraftStorage(t, bridge);
		const { switchWorkspace, switchSession, moveSessionToWorkspace } = bridge;
		let broken = true, copies = 0;
		bridge.moveSessionToWorkspace = async (path, target) => {
			assert.equal(copies, 0, 'EEXIST');
			copies += 1;
			lists[project] = [{ ...lists[temporary][0], path: to.sessionPath }];
			return moveSessionToWorkspace(path, target);
		};
		bridge.deleteSession = async path => {
			calls.push(['delete', path]);
			if (path === to.sessionPath) { copies -= 1; lists[project] = []; }
		};
		bridge.switchWorkspace = async target => {
			await switchWorkspace(target);
			if (broken && failing === 'workspace' && target === project) throw new Error('Folder unavailable');
		};
		bridge.switchSession = async path => {
			if (broken && path === to.sessionPath) {
				if (failing === 'session') throw new Error('Transcript unavailable');
				if (failing === 'interrupted') { await useChatStore.getState().selectSession(temporary, source); return; }
			}
			return switchSession(path);
		};
		await useChatStore.getState().send(`${project} 审查项目`);
		await tick();
		useChatStore.getState().acceptProjectOffer();
		await tick(); await tick();
		const failed = useChatStore.getState();
		assert.equal(copies, 0, 'the unopened copy is removed');
		assert.equal(calls.some(call => call[0] === 'delete' && call[1] === source), false, 'the original stays');
		assert.equal(failed.projectOffer?.state, 'failed');
		assert.deepEqual([failed.cwd, failed.sessionPath], [temporary, source]);
		assert.equal(failed.sessionsByWorkspace[project].length, 0);
		assert.equal(failed.sessionsByWorkspace[temporary].some(row => row.path === source), true);
		assert.equal(storage.getDraft(from).text, 'Next turn');
		assert.equal(failed.backgroundDraftTransfers.length, 1, 'an unconsumed forward handoff is discarded');
		assert.deepEqual(failed.backgroundDraftTransfers[0].from, to);
		assert.deepEqual(failed.backgroundDraftTransfers[0].to, from);
		assert.equal(failed.backgroundDraftTransfers[0].replaces.text, 'Next turn');

		broken = false;
		useChatStore.getState().acceptProjectOffer();
		await tick(); await tick();
		assert.equal(useChatStore.getState().sessionPath, to.sessionPath, 'the retry completes');
		assert.equal(copies, 1);
		assert.deepEqual(calls.at(-1), ['delete', source]);
	});
}

test('text typed while the copy was opening returns to the original conversation', async t => {
	const { bridge } = fixture();
	attachDraftStorage(t, bridge);
	const typed = { text: 'Next turn, continued', attachments: [] };
	bridge.switchWorkspace = async target => { if (target === project) throw new Error('Folder unavailable'); };
	const relocated = { text: 'Next turn', attachments: [picture, note] };
	useChatStore.setState({ readMoveDraft: async scope => scope.sessionPath === to.sessionPath ? typed : relocated });
	await useChatStore.getState().send(`${project} 审查项目`);
	await tick();
	useChatStore.getState().acceptProjectOffer();
	await tick(); await tick();
	const back = useChatStore.getState().backgroundDraftTransfers.at(-1);
	assert.deepEqual([back.from, back.to, back.relocatedDraft, back.replaces], [to, from, typed, relocated]);
});

for (const action of ['rollback', 'commit']) test(`a refused move ${action} only runs once and never reports success`, async () => {
	const { bridge } = fixture();
	const attempts = [];
	const previous = bridge.switchSession;
	bridge.switchSession = async path => {
		if (action === 'rollback' && path === to.sessionPath) {
			await useChatStore.getState().selectSession(temporary, source);
			return;
		}
		await previous(path);
	};
	bridge.deleteSession = async (path, cleanup) => {
		attempts.push({ path, cleanup });
		throw new Error('changed conversation');
	};
	await useChatStore.getState().send(`${project} 审查项目`);
	await tick();
	useChatStore.getState().acceptProjectOffer();
	await tick(); await tick();
	assert.deepEqual(attempts, [{ path: action === 'rollback' ? to.sessionPath : source, cleanup: { moveId: 'move-test', action } }]);
	const warning = operationFeedback.getSnapshot().find(notice => notice.id === 'project-offer');
	assert.equal(warning.kind, 'warning');
	assert.match(warning.detail, /changed conversation/);
});
