import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import {
	activeTreeLeafId,
	anchorBranchForks,
	branchPathIds,
	buildConversationTreeIndex,
	flattenSessionTree,
	isOnBranchPath,
	selectedChildrenByFork,
	sessionTreesEqual,
	subtreeTipId,
	treeFromLinearMessages,
} from '../packages/shared/src/conversationTree.ts';
import { useChatStore } from '../packages/ui/src/store.ts';

const node = (id, kind, label, children = [], extra = {}) => ({ id, kind, label, childCount: children.length, children, active: false, ...extra });

test('long conversation chains can be flattened and indexed without exhausting the call stack', () => {
	let chain = [];
	for (let index = 9999; index >= 0; index -= 1) {
		chain = [node(`entry-${index}`, 'assistant', 'reply', chain, { active: true })];
	}
	const tree = [...chain, node('sibling', 'user', 'other branch')];
	const flat = flattenSessionTree(tree, 'parent', 2);
	assert.equal(flat.length, 10001);
	assert.deepEqual(flat[0], { node: chain[0], parentId: 'parent', depth: 2 });
	assert.equal(flat[9999].node.id, 'entry-9999');
	assert.equal(flat[9999].parentId, 'entry-9998');
	assert.equal(flat[9999].depth, 10001);
	assert.equal(flat[10000].node.id, 'sibling');
	assert.equal(flat[10000].parentId, 'parent');
	assert.equal(flat[10000].depth, 2);
	const index = buildConversationTreeIndex(tree);
	assert.equal(index.leafId, 'entry-9999');
	assert.equal(index.leafCount, 2);
	assert.equal(index.forks[0].alternatives[0].targetId, 'entry-9999');
	assert.equal(branchPathIds(index, index.leafId).size, 10000);
});

/** root → u1 → a1(root fork variant) and u2(edit variant) → a2. */
function editBranchTree() {
	return [
		node('u1', 'user', 'original question', [
			node('a1', 'assistant', 'original answer', [], { active: false, timestamp: '2026-01-01T01:00:00Z' }),
		], { active: true, timestamp: '2026-01-01T00:00:00Z' }),
		node('u2', 'user', 'edited question', [
			node('r1', 'assistant', 'tool round', [
				node('a2', 'assistant', 'edited answer', [], { active: true, timestamp: '2026-01-02T02:00:00Z' }),
			], { active: true, timestamp: '2026-01-02T01:00:00Z' }),
		], { active: true, timestamp: '2026-01-02T00:00:00Z' }),
	];
}

test('a linear message list builds a single-path tree with no forks', () => {
	const tree = treeFromLinearMessages([
		{ id: 'u1', order: 0, role: 'user', text: 'first line\nsecond line' },
		{ id: 'a1', order: 1, role: 'assistant', text: 'answer' },
		{ id: 'u2', order: 2, role: 'user', text: 'follow up' },
	]);
	const index = buildConversationTreeIndex(tree);
	assert.deepEqual(flattenSessionTree(tree).map(({ node: item }) => item.id), ['u1', 'a1', 'u2']);
	assert.equal(index.leafId, 'u2');
	assert.equal(index.leafCount, 1);
	assert.equal(index.forks.length, 0);
	assert.equal(activeTreeLeafId(tree), 'u2');
	assert.equal(tree[0].label, 'first line');
});

test('edit variants become sibling branches below the shared fork point', () => {
	const tree = editBranchTree();
	const index = buildConversationTreeIndex(tree);
	assert.equal(index.leafId, 'a2');
	assert.equal(index.leafCount, 2);
	assert.equal(index.forks.length, 1, 'only the root forks');
	const fork = index.forks[0];
	assert.equal(fork.forkId, null, 'the two user messages are separate roots');
	assert.deepEqual(fork.alternatives.map((alternative) => alternative.id), ['u1', 'u2'], 'ordered by timestamp');
	assert.equal(fork.activeIndex, 1, 'the edited branch (u2) is active');
	assert.equal(fork.alternatives[0].active, false);
	// Alternative labels prefer the branch's first user message.
	assert.equal(fork.alternatives[0].label, 'original question');
	assert.equal(fork.alternatives[0].targetId, 'a1', 'switching views the original branch tip');
	assert.equal(fork.alternatives[1].targetId, 'a2');
});

test('forks below an entry produce a switcher anchored at that entry', () => {
	// a1 answered; the user edited the follow-up question u2 → sibling u3.
	const tree = [
		node('u1', 'user', 'q1', [
			node('a1', 'assistant', 'answer', [
				node('u2', 'user', 'old follow-up', [node('a2', 'assistant', 'old reply', [], { active: false, timestamp: '2026-01-02T01:00:00Z' })], { active: false, timestamp: '2026-01-02T00:00:00Z' }),
				node('u3', 'user', 'new follow-up', [node('a3', 'assistant', 'new reply', [], { active: true, timestamp: '2026-01-03T01:00:00Z' })], { active: true, timestamp: '2026-01-03T00:00:00Z' }),
			], { active: true }),
		], { active: true, timestamp: '2026-01-01T00:00:00Z' }),
	];
	const index = buildConversationTreeIndex(tree);
	assert.equal(index.leafId, 'a3');
	assert.equal(index.leafCount, 2);
	assert.equal(index.forks.length, 1);
	assert.equal(index.forks[0].forkId, 'a1', 'the fork point is the previous answer');
	assert.equal(index.byForkId.get('a1'), index.forks[0]);
	assert.deepEqual(index.forks[0].alternatives.map((alternative) => alternative.id), ['u2', 'u3']);
	assert.equal(index.forks[0].activeIndex, 1);
});

test('path helpers derive membership and the selectedChild projection', () => {
	const tree = editBranchTree();
	const index = buildConversationTreeIndex(tree);
	assert.deepEqual([...branchPathIds(index, 'a2')], ['u2', 'r1', 'a2']);
	assert.equal(isOnBranchPath(index, 'a2', 'u2'), true);
	assert.equal(isOnBranchPath(index, 'a2', 'u1'), false);
	assert.equal(isOnBranchPath(index, 'a2', 'missing'), false);
	const selected = selectedChildrenByFork(index, 'a2');
	assert.equal(selected.get(null), 'u2');
	// The abandoned branch selects its own root.
	assert.equal(selectedChildrenByFork(index, 'a1').get(null), 'u1');
});

test('subtree tips follow the most recently appended entry, not tree depth', () => {
	const head = node('u1', 'user', 'q', [
		node('a1', 'assistant', 'older answer', [], { timestamp: '2026-01-01T00:00:00Z' }),
		node('a2', 'assistant', 'newer answer', [], { timestamp: '2026-01-05T00:00:00Z' }),
	], { timestamp: '2026-01-01T00:00:00Z' });
	assert.equal(subtreeTipId(head), 'a2');
	// Timestamp ties fall back to pre-order (append order).
	const tie = node('u1', 'user', 'q', [
		node('a1', 'assistant', 'first', [], { timestamp: '' }),
		node('a2', 'assistant', 'second', [], { timestamp: '' }),
	]);
	assert.equal(subtreeTipId(tie), 'a2');
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

function bridgeWithTree(treeByLeaf, storedSelection = null) {
	const calls = { switch: [], selections: [] };
	let leaf = Object.keys(treeByLeaf)[0];
	const tree = () => treeByLeaf[leaf];
	return {
		calls,
		leafRef: { get current() { return leaf; }, set current(value) { leaf = value; } },
		bridge: {
			getSessionTree: async () => tree(),
			getSessionBranchSelection: async () => storedSelection,
			setSessionBranchSelection: async (path, leafId) => { calls.selections.push([path, leafId]); },
			switchSessionBranch: async (entryId) => { calls.switch.push(entryId); leaf = entryId; },
		},
	};
}

beforeEach(() => {
	useChatStore.setState(useChatStore.getInitialState(), true);
});

test('a branch switch finishing after a same-ID session change cannot record a leaf for that copy', async () => {
	const host = bridgeWithTree({ a2: editBranchTree() });
	const first = { cwd: '/work', sessionId: 'same', sessionPath: '/sessions/original.jsonl' };
	const pending = Promise.withResolvers();
	let target;
	host.bridge.switchSessionBranch = async (_id, scope) => { target = scope; await pending.promise; };
	useChatStore.setState({ bridge: host.bridge, status: 'idle', ...first });
	const switching = useChatStore.getState().switchConversationBranch('a1');
	useChatStore.setState({ sessionPath: '/sessions/copy.jsonl', branchTree: null });
	pending.resolve();
	await switching;
	assert.deepEqual(host.calls.selections, []);
	assert.equal(useChatStore.getState().branchTree, null);
	assert.deepEqual(target, first);
});

test('a failed branch refresh does not persist the previous leaf after a switch', async () => {
	const old = editBranchTree();
	const host = bridgeWithTree({ a2: old });
	host.bridge.getSessionTree = async () => { throw new Error('host restarting'); };
	useChatStore.setState({ bridge: host.bridge, status: 'idle', cwd: '/work', sessionId: 's', sessionPath: '/session.jsonl', branchTree: old });
	await useChatStore.getState().switchConversationBranch('a1');
	assert.deepEqual(host.calls.selections, []);
	assert.equal(useChatStore.getState().branchSwitchPending, false);
});

test('a failed selection write retries on the next ready and the renderer decodes a flat host tree', async () => {
	const host = bridgeWithTree({});
	const scope = { cwd: '/work', sessionId: 'tree', sessionPath: '/sessions/flat.jsonl' };
	host.bridge.getSessionTreeRows = async requested => {
		assert.deepEqual(requested, scope);
		return [
			{ id: 'root', kind: 'user', active: true, label: 'prompt', parentIndex: -1 },
			{ id: 'leaf', kind: 'assistant', active: true, label: 'reply', parentIndex: 0 },
		];
	};
	let attempts = 0;
	host.bridge.setSessionBranchSelection = async (path, leaf) => {
		if (++attempts === 1) throw new Error('temporary write failure');
		host.calls.selections.push([path, leaf]);
	};
	useChatStore.setState({ bridge: host.bridge, status: 'idle', ...scope });
	for (let i = 0; i < 3; i++) await useChatStore.getState().syncBranchView(scope.sessionPath);
	assert.equal(useChatStore.getState().branchTree[0].children[0].id, 'leaf');
	assert.deepEqual(host.calls.selections, [[scope.sessionPath, 'leaf']]);
});

test('switchConversationBranch navigates and records the new visible leaf', async () => {
	const treeA = editBranchTree(); // active leaf: a2 (edited branch)
	const treeB = editBranchTree(); // rebuild and activate the original branch
	for (const { node: item } of flattenSessionTree(treeB)) item.active = item.id === 'u1' || item.id === 'a1';
	const host = bridgeWithTree({ a2: treeA, a1: treeB });
	host.bridge.switchSessionBranch = async (entryId) => { host.calls.switch.push(entryId); host.leafRef.current = entryId === 'a1' ? 'a1' : 'a2'; };
	useChatStore.setState({
		bridge: host.bridge, status: 'idle', cwd: 'C:\\w', sessionId: 's1',
		sessionPath: 'C:\\sessions\\one.jsonl', navigationPending: false, sessionLoading: false,
	});
	await useChatStore.getState().switchConversationBranch('a1');
	assert.deepEqual(host.calls.switch, ['a1']);
	assert.deepEqual(host.calls.selections, [['C:\\sessions\\one.jsonl', 'a1']], 'records the leaf actually viewed');
	assert.equal(useChatStore.getState().branchSwitchPending, false);
	assert.equal(activeTreeLeafId(useChatStore.getState().branchTree ?? []), 'a1');
});

test('syncBranchView restores a remembered sibling branch after a load', async () => {
	const natural = editBranchTree(); // active leaf a2
	const viewed = editBranchTree();
	for (const { node: item } of flattenSessionTree(viewed)) item.active = item.id === 'u1' || item.id === 'a1';
	const host = bridgeWithTree({ a2: natural }, 'a1');
	host.bridge.switchSessionBranch = async (entryId) => { host.calls.switch.push(entryId); host.leafRef.current = 'a1'; host.bridge.getSessionBranchSelection = async () => null; host.bridge.getSessionTree = async () => viewed; };
	useChatStore.setState({
		bridge: host.bridge, status: 'idle', cwd: 'C:\\w', sessionId: 's1',
		sessionPath: 'C:\\sessions\\two.jsonl', navigationPending: false, sessionLoading: false,
	});
	await useChatStore.getState().syncBranchView('C:\\sessions\\two.jsonl');
	assert.deepEqual(host.calls.switch, ['a1'], 'the stored sibling leaf is applied once per load');
	await useChatStore.getState().syncBranchView('C:\\sessions\\two.jsonl');
	assert.equal(host.calls.switch.length, 1, 'the second ready only keeps the record current');
});

test('syncBranchView keeps the natural branch when the record is only an ancestor', async () => {
	const tree = editBranchTree();
	const host = bridgeWithTree({ a2: tree }, 'u2'); // u2 lies on the active path
	useChatStore.setState({
		bridge: host.bridge, status: 'idle', cwd: 'C:\\w', sessionId: 's1',
		sessionPath: 'C:\\sessions\\three.jsonl', navigationPending: false, sessionLoading: false,
	});
	await useChatStore.getState().syncBranchView('C:\\sessions\\three.jsonl');
	assert.deepEqual(host.calls.switch, [], 'an ancestral record must not truncate the loaded view');
	assert.deepEqual(host.calls.selections, [['C:\\sessions\\three.jsonl', 'a2']], 'the record advances to the natural leaf');
});

test('a load whose ready lands before switchSession resolves still restores the remembered branch (P1-1 timing)', async () => {
	const natural = editBranchTree(); // active leaf a2
	const viewed = editBranchTree();
	for (const { node: item } of flattenSessionTree(viewed)) item.active = item.id === 'u1' || item.id === 'a1';
	const calls = { switch: [], selections: [] };
	let leaf = 'a2';
	const listeners = new Set();
	const replies = new Map();
	const bridge = {
		getAppInfo: async () => ({ appVersion: 'test', nodeVersion: process.version, electronVersion: 'test', platform: process.platform }),
		listWorkspaces: async () => ['C:\\w'],
		listSessions: async () => [],
		getAgentSnapshot: async () => ({
			sequence: 1, status: 'idle', statusMessage: undefined, model: 'test-model', modelProvider: 'test-provider',
			thinkingLevel: 'medium', availableThinkingLevels: [], contextUsage: null, cwd: 'C:\\w',
			sessionId: 'session-base', sessionPath: 'C:\\sessions\\base.jsonl', messages: [], activities: [], queuedCount: 0, error: null,
		}),
		// Real host ordering: switchSession resolves only after its ready/status events fired.
		switchSession: (path) => new Promise((resolve) => replies.set(path, resolve)),
		onAgentEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
		getSessionTree: async () => (leaf === 'a1' ? viewed : natural),
		getSessionBranchSelection: async () => 'a1',
		setSessionBranchSelection: async (path, leafId) => { calls.selections.push([path, leafId]); },
		switchSessionBranch: async (entryId) => { calls.switch.push(entryId); leaf = entryId; },
	};
	useChatStore.getState().setBridge(bridge);
	await settle();
	const emit = (sequence, event) => { for (const listener of listeners) listener({ sequence, event }); };

	const switching = useChatStore.getState().switchSession('C:\\sessions\\p1.jsonl');
	assert.equal(useChatStore.getState().navigationPending, true);
	// The host fires ready (and the trailing idle status) before the RPC resolves.
	emit(2, { type: 'reset', cwd: 'C:\\w' });
	emit(3, {
		type: 'ready', cwd: 'C:\\w', sessionId: 's-p1', sessionPath: 'C:\\sessions\\p1.jsonl', messages: [], activities: [], fileChanges: [],
		model: 'test-model', modelProvider: 'test-provider', thinkingLevel: 'medium', availableThinkingLevels: [], contextUsage: null,
	});
	emit(4, { type: 'status', status: 'idle' });
	assert.deepEqual(calls.switch, [], 'the ready-time sync pends while the navigation is settling');
	assert.deepEqual(calls.selections, []);
	replies.get('C:\\sessions\\p1.jsonl')();
	await switching;
	for (let i = 0; i < 10; i += 1) await settle();
	assert.deepEqual(calls.switch, ['a1'], 'the pended restore runs once the navigation settles');
	assert.deepEqual(calls.selections, [['C:\\sessions\\p1.jsonl', 'a1']], 'the restored leaf is recorded');
	assert.equal(activeTreeLeafId(useChatStore.getState().branchTree ?? []), 'a1');
	assert.equal(useChatStore.getState().navigationPending, false);
});

test('a busy first sync defers the restore without overwriting the remembered branch', async () => {
	const natural = editBranchTree(); // active leaf a2
	const viewed = editBranchTree();
	for (const { node: item } of flattenSessionTree(viewed)) item.active = item.id === 'u1' || item.id === 'a1';
	const host = bridgeWithTree({ a2: natural }, 'a1');
	host.bridge.switchSessionBranch = async (entryId) => {
		host.calls.switch.push(entryId);
		host.leafRef.current = entryId;
		host.bridge.getSessionBranchSelection = async () => null;
		host.bridge.getSessionTree = async () => viewed;
	};
	useChatStore.setState({
		bridge: host.bridge, status: 'busy', cwd: 'C:\\w', sessionId: 's1',
		sessionPath: 'C:\\sessions\\busy.jsonl', navigationPending: false, sessionLoading: false,
	});
	await useChatStore.getState().syncBranchView('C:\\sessions\\busy.jsonl');
	assert.deepEqual(host.calls.switch, [], 'a busy run defers the restore');
	assert.deepEqual(host.calls.selections, [], 'the keep-warm must not overwrite the remembered branch before the restore ran');
	useChatStore.setState({ status: 'idle' });
	await useChatStore.getState().syncBranchView('C:\\sessions\\busy.jsonl');
	assert.deepEqual(host.calls.switch, ['a1'], 'the deferred restore runs on the next ready');
	assert.deepEqual(host.calls.selections, [['C:\\sessions\\busy.jsonl', 'a1']]);
});

test('a stale record degrades silently and is replaced by the visible leaf', async () => {
	const tree = editBranchTree();
	const host = bridgeWithTree({ a2: tree }, 'missing-leaf');
	useChatStore.setState({
		bridge: host.bridge, status: 'idle', cwd: 'C:\\w', sessionId: 's1',
		sessionPath: 'C:\\sessions\\stale.jsonl', navigationPending: false, sessionLoading: false, error: null,
	});
	await useChatStore.getState().syncBranchView('C:\\sessions\\stale.jsonl');
	assert.deepEqual(host.calls.switch, [], 'a leaf that is gone is never switched to');
	assert.equal(useChatStore.getState().error, null, 'a stale record must not raise a visible error banner');
	assert.deepEqual(host.calls.selections, [['C:\\sessions\\stale.jsonl', 'a2']], 'the record is replaced by the natural leaf');
});

test('an explicit switch and the following sync agree on the recorded leaf (no duplicate write)', async () => {
	const natural = editBranchTree(); // active leaf a2
	const viewed = editBranchTree();
	for (const { node: item } of flattenSessionTree(viewed)) item.active = item.id === 'u1' || item.id === 'a1';
	const host = bridgeWithTree({ a2: natural });
	host.bridge.switchSessionBranch = async (entryId) => {
		host.calls.switch.push(entryId);
		host.leafRef.current = entryId;
		host.bridge.getSessionTree = async () => viewed;
	};
	useChatStore.setState({
		bridge: host.bridge, status: 'idle', cwd: 'C:\\w', sessionId: 's1',
		sessionPath: 'C:\\sessions\\dedupe.jsonl', navigationPending: false, sessionLoading: false,
	});
	await useChatStore.getState().switchConversationBranch('a1');
	assert.deepEqual(host.calls.selections, [['C:\\sessions\\dedupe.jsonl', 'a1']]);
	await useChatStore.getState().syncBranchView('C:\\sessions\\dedupe.jsonl');
	assert.deepEqual(host.calls.switch, ['a1']);
	assert.deepEqual(host.calls.selections, [['C:\\sessions\\dedupe.jsonl', 'a1']], 'the ready keep-warm must not re-write the same leaf');
});

test('forks on non-message entries anchor to the nearest visible message, or lead the transcript', () => {
	// A new Pi session opens with model_change → thinking_level_change; editing the
	// first prompt forks at thinking_level_change. A mid-session model switch puts a
	// model_change between a reply and the next prompt, and editing that prompt forks there.
	const tree = [node('mc', 'other', 'model_change', [
		node('tl', 'other', 'thinking_level_change', [
			node('u1', 'user', 'first prompt', [], { timestamp: '1' }),
			node('u1b', 'user', 'edited first prompt', [
				node('a1', 'assistant', 'answer', [
					node('mc2', 'other', 'model_change', [
						node('u2', 'user', 'second', [], { timestamp: '4' }),
						node('u2b', 'user', 'edited second', [node('a2', 'assistant', 'answer 2', [], { active: true, timestamp: '6' })], { active: true, timestamp: '5' }),
					], { active: true, timestamp: '3' }),
				], { active: true, timestamp: '2.5' }),
			], { active: true, timestamp: '2' }),
		], { active: true }),
	], { active: true })];
	const index = buildConversationTreeIndex(tree);
	assert.deepEqual(index.forks.map((fork) => fork.forkId), ['tl', 'mc2']);
	const visible = new Set(['u1b', 'a1', 'u2b', 'a2']);
	const anchors = anchorBranchForks(index, (id) => visible.has(id));
	assert.deepEqual(anchors.leading.map((fork) => fork.forkId), ['tl'], 'an edit of the opening prompt leads the transcript');
	assert.deepEqual([...anchors.after].map(([id, forks]) => [id, forks.map((fork) => fork.forkId)]), [['a1', ['mc2']]], 'a model_change fork renders below the previous reply');
	// A fork that is itself a visible message anchors to itself; several roots always lead.
	const own = anchorBranchForks(buildConversationTreeIndex(editBranchTree()), () => true);
	assert.deepEqual(own.leading.map((fork) => fork.forkId), [null]);
});

test('tree equality compares shape, marks and labels', () => {
	assert.equal(sessionTreesEqual(editBranchTree(), editBranchTree()), true);
	const moved = editBranchTree();
	for (const { node: item } of flattenSessionTree(moved)) item.active = item.id === 'u1' || item.id === 'a1';
	assert.equal(sessionTreesEqual(editBranchTree(), moved), false);
	const grown = editBranchTree();
	grown[0].children[0].children.push(node('x', 'user', 'more'));
	assert.equal(sessionTreesEqual(editBranchTree(), grown), false);
});

test('a ready after an edit refetches the tree and advances the record to the new branch', async () => {
	const P = 'C:\sessions\edit.jsonl';
	const before = [node('u1', 'user', 'q', [node('a1', 'assistant', 'a', [], { active: true, timestamp: '2' })], { active: true, timestamp: '1' })];
	const after = [
		node('u1', 'user', 'q', [node('a1', 'assistant', 'a', [], { timestamp: '2' })], { timestamp: '1' }),
		node('u1b', 'user', 'q edited', [node('a1b', 'assistant', 'a2', [], { active: true, timestamp: '4' })], { active: true, timestamp: '3' }),
	];
	let tree = before;
	const host = bridgeWithTree({ a1: before });
	host.bridge.getSessionTree = async () => tree;
	useChatStore.setState({
		bridge: host.bridge, status: 'idle', cwd: 'C:\w', sessionId: 's1',
		sessionPath: P, navigationPending: false, sessionLoading: false,
	});
	await useChatStore.getState().syncBranchView(P);
	const loaded = useChatStore.getState().branchTree;
	await useChatStore.getState().syncBranchView(P);
	assert.equal(useChatStore.getState().branchTree, loaded, 'an unchanged tree keeps its reference (warm ready, no re-render)');
	tree = after; // host: editUserMessage → navigateTree + prompt, then the settled resync ready
	await useChatStore.getState().syncBranchView(P);
	assert.deepEqual(host.calls.selections, [[P, 'a1'], [P, 'a1b']], 'the record follows the edited branch');
	assert.equal(buildConversationTreeIndex(useChatStore.getState().branchTree).forks.length, 1, 'the new fork reaches the switchers');
	assert.deepEqual(host.calls.switch, []);
});

test('an explicit switch retires a ready sync whose tree fetch predates it', async () => {
	const natural = editBranchTree(); // active leaf a2
	const viewed = editBranchTree();
	for (const { node: item } of flattenSessionTree(viewed)) item.active = item.id === 'u1' || item.id === 'a1';
	const host = bridgeWithTree({ a2: natural });
	const P = 'C:\sessions\race.jsonl';
	let releaseStale;
	let calls = 0;
	host.bridge.getSessionTree = () => {
		calls += 1;
		if (calls === 1) return new Promise((resolve) => { releaseStale = () => resolve(natural); });
		return Promise.resolve(host.leafRef.current === 'a1' ? viewed : natural);
	};
	host.bridge.switchSessionBranch = async (entryId) => { host.calls.switch.push(entryId); host.leafRef.current = entryId; };
	useChatStore.setState({
		bridge: host.bridge, status: 'idle', cwd: 'C:\w', sessionId: 's1',
		sessionPath: P, navigationPending: false, sessionLoading: false,
	});
	const sync = useChatStore.getState().syncBranchView(P); // fetch in flight (pre-switch tree)
	await useChatStore.getState().switchConversationBranch('a1');
	releaseStale();
	await sync;
	assert.equal(activeTreeLeafId(useChatStore.getState().branchTree ?? []), 'a1', 'the stale reply must not repaint the old branch');
	assert.deepEqual(host.calls.selections, [[P, 'a1']]);
});
