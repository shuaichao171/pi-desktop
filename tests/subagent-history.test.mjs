import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retainSubagentFleet } from '../packages/agent/src/subagentHistory.ts';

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
