import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CODEX_SUBAGENT_ENTRY, codexSubagentEntry, readCodexSubagentHistory, retainSubagentFleet } from '../packages/agent/src/subagentHistory.ts';
import { CodexSubagents } from '../packages/agent/src/acp/codexSubagents.ts';

const node = (id, state = 'complete', children) => ({ id, kind: 'subagent', label: id, state, ...(children ? { children } : {}) });
const snapshot = runs => ({ generatedAt: 1, omittedRuns: 0, omittedChildren: 0, runs });
const flatten = nodes => nodes.flatMap(item => [item, ...flatten(item.children ?? [])]);

test('retained workflow history is bounded while current active descendants remain visible', () => {
	const before = snapshot(Array.from({ length: 24 }, (_, root) => node(`root-${root}`, 'complete', Array.from({ length: 40 }, (_, child) => node(`old-${root}-${child}`)))));
	const next = retainSubagentFleet(snapshot([node('root-23', 'running', [node('current', 'running')])]), before);
	assert.ok(flatten(next.runs).length <= 512);
	assert.ok(flatten(next.runs).some(item => item.id === 'current' && item.state === 'running'));
	assert.ok(next.omittedChildren > 0);
	assert.equal(flatten(before.runs).length, 984, 'the previous snapshot is not mutated');
});

test('clearing a widget preserves completed records and marks unknown live work paused', () => {
	const next = retainSubagentFleet(null, snapshot([node('done'), node('work', 'running', [node('nested', 'queued')])]));
	assert.deepEqual(flatten(next.runs).map(item => [item.id, item.state]), [['done', 'complete'], ['work', 'paused'], ['nested', 'paused']]);
	assert.ok(flatten(next.runs).every(item => item.canCancel === false));
});

test('history under an earlier active root cannot evict another root or its active descendants', () => {
	const fresh = snapshot([
		node('first', 'running', Array.from({ length: 600 }, (_, index) => node(`history-${index}`))),
		node('second', 'running', [node('bridge', 'complete', [node('live-child', 'running')])]),
	]);
	const retained = retainSubagentFleet(fresh, null);
	const nodes = flatten(retained.runs);
	assert.equal(nodes.length, 512);
	assert.deepEqual(retained.runs.map(item => item.id), ['first', 'second']);
	assert.ok(nodes.some(item => item.id === 'live-child' && item.state === 'running'));
	assert.equal(retained.omittedChildren, 92);
});

const entry = data => ({ type: 'custom', customType: CODEX_SUBAGENT_ENTRY, data: structuredClone(data) });
const record = (messages = [], extra = {}) => ({ id: 'child', parentId: 'root', title: 'Worker', state: 'running', messages, ...extra });
const restored = value => readCodexSubagentHistory([entry(value)]).records[0];

test('hundreds of streaming checkpoints store new text once, including the 48K rolling window', () => {
	const history = new CodexSubagents();
	const send = (sessionId, update) => history.consume('root', { sessionId, update }, false, () => {}, () => {});
	send('root', { sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'running' } });
	let previous;
	const entries = [];
	let fullSnapshotBytes = 0;
	const save = () => {
		const current = history.history.records[0];
		entries.push(entry(codexSubagentEntry(current, previous)));
		fullSnapshotBytes += Buffer.byteLength(JSON.stringify(entry(current)));
		previous = current;
	};
	save();
	for (let i = 0; i < 600; i++) {
		send('child', { sessionUpdate: 'agent_message_chunk', messageId: 'reply', content: { type: 'text', text: `${i}:` + 'abcdef🙂'.repeat(24) } });
		save();
		if (i % 100 === 99) assert.deepEqual(readCodexSubagentHistory(entries).records[0], restored(previous));
	}
	send('root', { sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'idle', stopReason: 'end_turn' } });
	save();
	const bytes = Buffer.byteLength(entries.map(value => JSON.stringify(value)).join('\n'));
	assert.ok(bytes < 500_000, `${bytes} bytes should contain increments, not repeated 48K snapshots`);
	assert.ok(bytes < fullSnapshotBytes / 20, `${bytes} versus ${fullSnapshotBytes} bytes`);
	const latest = readCodexSubagentHistory(entries).records[0];
	assert.deepEqual(latest, restored(previous));
	assert.equal(latest.state, 'complete');
	assert.equal(latest.truncated, true);
	assert.equal(latest.messages[0].text.length, 48_000);
	assert.ok(latest.messages[0].text.startsWith('…'));
	assert.ok(latest.finalOutput.endsWith('abcdef🙂'));
});

test('message deltas preserve rolling lists, reused IDs, idless messages and updates to old tools', () => {
	let previous = record([{ id: 'tool:read', role: 'tool', text: 'Read\n' + 'old output'.repeat(100) }]);
	const entries = [entry(previous)];
	for (let i = 0; i < 180; i++) {
		const message = { ...(i % 3 ? { id: 'assistant:' } : {}), role: i % 3 ? 'assistant' : 'user', text: `${i}:` + 'content '.repeat(50) };
		const next = { ...previous, updatedAt: i, messages: [...previous.messages, message].slice(-80) };
		if (i === 50) next.messages[0] = { ...next.messages[0], text: 'Read\n' + 'new output'.repeat(100) };
		entries.push(entry(codexSubagentEntry(next, previous)));
		previous = next;
		assert.deepEqual(readCodexSubagentHistory(entries).records[0], restored(next));
	}
	assert.equal(readCodexSubagentHistory(entries).records[0].messages.length, 80);
	assert.ok(JSON.stringify(entries).length < 220_000, 'rolling lists retain references instead of copying 80 messages');
});

test('metadata-only tool and image changes survive deltas and do not mutate branch ancestors', () => {
	let previous = record([{ id: 'tool:view', role: 'tool', text: 'View image', tool: { name: 'read', title: 'View image', status: 'running', files: ['a.png'] }, images: [{ mimeType: 'image/png', data: 'b2xk' }] }], { model: 'review-model', effort: 'high' });
	const entries = [entry(previous)], original = JSON.stringify(entries);
	const next = structuredClone(previous);
	next.effort = 'ultra'; next.messages[0].tool.status = 'done'; next.messages[0].tool.output = 'Finished';
	next.messages[0].images = [{ mimeType: 'image/png', data: 'bmV3' }];
	entries.push(entry(codexSubagentEntry(next, previous)));
	const restoredReply = readCodexSubagentHistory(entries).records[0];
	assert.deepEqual(restoredReply.messages, next.messages);
	assert.equal(restoredReply.effort, 'ultra');
	assert.equal(JSON.stringify(entries.slice(0, 1)), original);
	previous = next;
	const withoutImage = { ...next, messages: next.messages.map(({ images, ...message }) => message) };
	entries.push(entry(codexSubagentEntry(withoutImage, previous)));
	assert.deepEqual(readCodexSubagentHistory(entries).records[0].messages, withoutImage.messages, 'budget eviction persists removal of older images too');
});

test('a later stream with a reused default message ID stays incremental after intervening tools', () => {
	let previous = record([
		{ id: 'assistant:', role: 'assistant', text: 'An earlier answer. '.repeat(100) },
		{ id: 'tool:read', role: 'tool', text: 'Read file contents' },
		{ id: 'assistant:', role: 'assistant', text: 'New response: ' },
	]);
	const entries = [entry(previous)];
	for (let i = 0; i < 300; i++) {
		const next = { ...previous, updatedAt: i, messages: previous.messages.map(message => ({ ...message })) };
		next.messages[2].text += `${i}:` + 'continued '.repeat(10);
		entries.push(entry(codexSubagentEntry(next, previous)));
		previous = next;
	}
	assert.deepEqual(readCodexSubagentHistory(entries).records[0], restored(previous));
	const bytes = Buffer.byteLength(JSON.stringify(entries));
	assert.ok(bytes < 150_000, `${bytes} bytes must reuse the latest matching stream rather than the first message with its ID`);
});

test('delta replay is branch-scoped and full snapshots reset earlier message references', () => {
	const original = record([{ id: 'answer', role: 'assistant', text: 'common '.repeat(100) }]);
	const left = { ...original, state: 'complete', finalOutput: 'left', messages: [...original.messages, { role: 'assistant', text: 'left' }] };
	const right = { ...original, state: 'failed', finalOutput: 'right', messages: [...original.messages, { role: 'assistant', text: 'right' }] };
	const first = entry(original);
	const leftBranch = [first, entry(codexSubagentEntry(left, original))];
	const rightBranch = [first, entry(codexSubagentEntry(right, original))];
	assert.deepEqual(readCodexSubagentHistory(leftBranch).records[0], restored(left));
	assert.deepEqual(readCodexSubagentHistory(rightBranch).records[0], restored(right));
	const replacement = record([{ id: 'new', role: 'assistant', text: 'replacement '.repeat(100) }], { task: 'new task' });
	const continued = { ...replacement, task: undefined, messages: [{ ...replacement.messages[0], text: replacement.messages[0].text + 'finished' }], state: 'complete', finalOutput: 'finished' };
	const combined = [...leftBranch, entry(replacement), entry(codexSubagentEntry(continued, replacement))];
	const beforeRead = JSON.stringify(combined);
	assert.deepEqual(readCodexSubagentHistory(combined).records[0], restored(continued));
	assert.equal(JSON.stringify(combined), beforeRead, 'replay does not mutate persisted snapshots or shared branch ancestry');
	assert.equal(readCodexSubagentHistory(combined).records[0].task, undefined);
});

test('missing bases, unsupported deltas and invalid references cannot damage the last valid record', () => {
	const original = record([{ id: 'answer', role: 'assistant', text: 'saved answer' }], { state: 'complete' });
	const valid = entry(original);
	const invalid = [
		{ id: 'child', delta: 2, set: { title: 'wrong' }, unset: [] },
		{ id: 'child', delta: 1, set: { title: 'wrong' }, unset: [], messages: [99] },
		{ id: 'child', delta: 1, set: { title: 'wrong' }, unset: [], messages: [{ index: 0, text: { start: -1, length: 1, prefix: '', suffix: '' } }] },
		{ id: 'child', delta: 1, set: { title: 'wrong' }, unset: [], messages: [{ index: 0, text: { start: 0, length: 999, prefix: '', suffix: '' } }] },
		{ id: 'child', delta: 1, set: { title: 'wrong' }, unset: [], messages: [{ index: 0, text: 'x'.repeat(48_001) }] },
	];
	assert.deepEqual(readCodexSubagentHistory([entry(codexSubagentEntry({ ...original, title: 'later' }, original))]).records, []);
	for (const delta of invalid) assert.deepEqual(readCodexSubagentHistory([valid, entry(delta)]).records[0], restored(original));
});

test('persisted history follows live eviction order and retains delta bases for returning children', () => {
	const entries = [], saved = new Map();
	const tree = new CodexSubagents(undefined, history => {
		for (const current of history.records) {
			const previous = saved.get(current.id);
			if (JSON.stringify(previous) === JSON.stringify(current)) continue;
			entries.push(entry(codexSubagentEntry(current, previous)));
			saved.set(current.id, current);
		}
	});
	const send = (sessionId, update) => tree.consume('root', { sessionId, update }, false, () => {}, () => {});
	const state = (id, value, parent = 'root') => send(parent, { sessionUpdate: 'subagent_update', sessionId: id,
		state: { state: value, ...(value === 'idle' ? { stopReason: 'end_turn' } : {}) } });
	const check = () => {
		const expected = new CodexSubagents(); expected.restore(tree.history);
		assert.deepEqual(readCodexSubagentHistory(entries), expected.history);
	};
	state('long-running', 'running');
	for (let i = 0; i < 64; i++) {
		state(`short-${i}`, 'running'); state(`short-${i}`, 'idle');
	}
	check();
	assert.ok(readCodexSubagentHistory(entries).records.some(item => item.id === 'long-running'));
	assert.ok(!readCodexSubagentHistory(entries).records.some(item => item.id === 'short-0'));
	state('long-running', 'idle');
	check(); // Completing a task is not itself an eviction.
	state('short-0', 'running');
	assert.equal(entries.at(-1).data.delta, 1, 'a returning child still uses its earlier persisted delta base');
	send('short-0', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second assignment' } });
	check();
	assert.equal(readCodexSubagentHistory(entries).records.find(item => item.id === 'short-0').messages[0].text, 'Second assignment');
	// Terminal ancestors still own their active descendants and cannot be evicted.
	state('nested', 'running', 'short-0'); state('short-0', 'idle');
	for (let i = 64; i < 130; i++) {
		state(`short-${i}`, 'running'); state(`short-${i}`, 'idle');
	}
	check();
	const retained = readCodexSubagentHistory(entries).records;
	assert.ok(retained.some(item => item.id === 'short-0'));
	assert.ok(retained.some(item => item.id === 'nested'));
	assert.equal(retained.length, 64);
});

test('invalid history identities cannot evict valid records from a full budget', () => {
	const entries = Array.from({ length: 64 }, (_, index) => entry(record([], { id: `saved-${index}`, state: 'complete' })));
	const expected = readCodexSubagentHistory(entries);
	const invalid = [
		record([], { id: '  ' }),
		record([], { id: 'bad-parent', parentId: null }),
		record([], { id: 'empty-parent', parentId: '  ' }),
		record([], { id: 'self', parentId: 'self' }),
		{ id: 'saved-0', delta: 1, set: {}, unset: ['parentId'] },
		{ id: 'saved-1', delta: 1, set: { parentId: 'saved-1' }, unset: [] },
	];
	assert.deepEqual(readCodexSubagentHistory([...entries, ...invalid.map(entry)]), expected);
	const cycle = [
		{ id: 'saved-0', delta: 1, set: { parentId: 'saved-1' }, unset: [] },
		{ id: 'saved-1', delta: 1, set: { parentId: 'saved-0' }, unset: [] },
	];
	const validParentChange = readCodexSubagentHistory([...entries, entry(cycle[0])]);
	assert.deepEqual(readCodexSubagentHistory([...entries, ...cycle.map(entry)]), validParentChange);
});

test('legacy activity receipts use the live eviction budget when replayed alongside native children', () => {
	const entries = [], saved = new Map();
	const tree = new CodexSubagents(undefined, history => {
		for (const current of history.records) {
			const previous = saved.get(current.id);
			if (JSON.stringify(previous) === JSON.stringify(current)) continue;
			entries.push(entry(codexSubagentEntry(current, previous)));
			saved.set(current.id, current);
		}
	});
	const send = (update) => tree.consume('root', { sessionId: 'root', update }, false, () => {}, () => {});
	send({ sessionUpdate: 'subagent_update', sessionId: 'native', state: { state: 'running' } });
	for (let index = 0; index < 65; index++) {
		send({ sessionUpdate: 'tool_call', toolCallId: `start-${index}`,
			rawInput: { agentThreadId: `legacy-${index}`, agentPath: `/root/legacy-${index}`, activityKind: 'started' } });
	}
	const expected = new CodexSubagents(); expected.restore(tree.history);
	const replayed = readCodexSubagentHistory(entries);
	assert.deepEqual(replayed, expected.history);
	assert.ok(replayed.records.some(item => item.id === 'native'), 'a live native child must remain protected');
	assert.ok(replayed.records.some(item => item.id === 'legacy-64'), 'the latest legacy activity must survive reopening');
	assert.ok(!replayed.records.some(item => item.id === 'legacy-0'), 'old legacy activity has no live association to protect');
	assert.equal(replayed.omittedRecords, 2);
});
