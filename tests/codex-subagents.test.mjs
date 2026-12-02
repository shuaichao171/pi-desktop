import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CodexSubagents } from '../packages/agent/src/acp/codexSubagents.ts';

function setup() {
	const notices = [], changes = [], cancellations = [], work = [];
	const tree = new CodexSubagents(value => work.push(value), value => changes.push(value));
	const send = (sessionId, update, replay = false) => tree.consume('root', { sessionId, update }, replay, id => cancellations.push(id), value => notices.push(value));
	const state = (id, state, extra = {}, parent = 'root', replay = false) => send(parent, { sessionUpdate: 'subagent_update', sessionId: id, state: { state }, ...extra }, replay);
	const chunk = (id, role, value, messageId, replay = false) => send(id, { sessionUpdate: `${role}_message_chunk`, messageId, content: { type: 'text', text: value } }, replay);
	return { tree, send, state, chunk, notices, changes, cancellations, work };
}

test('native child history keeps instructions, thought, tools and final output outside the root transcript', () => {
	const { tree, state, send, chunk, notices } = setup();
	state('worker', 'running', { title: 'Reviewer', model: 'review-model', capabilities: { cancel: {} } });
	assert.equal(send('root', { sessionUpdate: 'session_message', senderSessionId: 'root', recipientSessionId: 'worker', content: [{ type: 'text', text: 'Review the patch' }] }), false);
	assert.equal(send('worker', { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking the diff' } }), true);
	send('worker', { sessionUpdate: 'tool_call', toolCallId: 'check', title: 'Read changes', kind: 'read', status: 'in_progress' });
	send('worker', { sessionUpdate: 'tool_call_update', toolCallId: 'check', status: 'completed', rawOutput: 'Two changed files' });
	chunk('worker', 'agent', 'Looks ', 'answer');
	chunk('worker', 'agent', 'good.', 'answer');
	state('worker', 'idle', { state: { state: 'idle', stopReason: 'end_turn' } });
	const detail = tree.inspect('request-1', 'worker');
	assert.equal(detail.requestId, 'request-1');
	assert.equal(detail.task, 'Review the patch');
	assert.deepEqual(detail.messages.map(message => message.role), ['user', 'thinking', 'tool', 'assistant']);
	assert.equal(detail.messages[2].text, 'Read changes\nTwo changed files');
	assert.equal(detail.messages[3].text, 'Looks good.');
	assert.equal(detail.finalOutput, 'Looks good.');
	assert.deepEqual(notices, ['子代理 Reviewer：\nLooks good.']);
	assert.equal(tree.fleet.source, 'codex');
	assert.equal(tree.fleet.runs[0].state, 'complete');
	assert.equal(tree.fleet.runs[0].model, 'review-model');
	assert.equal(tree.fleet.runs[0].activity.toolCount, 1);
	assert.equal(tree.fleet.runs[0].canCancel, false);
	assert.ok(tree.fleet.runs[0].endedAt >= tree.fleet.runs[0].startedAt);
});

test('nested targets use exact parent relationships and reject unrelated or cyclic references', () => {
	const { tree, state, send } = setup();
	state('a', 'running'); state('b', 'running'); state('child', 'running', {}, 'a');
	assert.equal(tree.fleet.runs.find(node => node.id === 'a').children[0].id, 'child');
	assert.equal(tree.inspect('nested', 'a', 'child').error, undefined);
	assert.equal(tree.inspect('wrong', 'b', 'child').error.code, 'not_found');
	state('a', 'running', {}, 'child');
	assert.equal(tree.history.records.find(record => record.id === 'a').parentId, 'root');
	assert.equal(send('foreign', { sessionUpdate: 'subagent_update', sessionId: 'unrelated' }), false);
	assert.equal(tree.history.records.some(record => record.id === 'unrelated'), false);
});

test('restoring history preserves completed content without reviving runtime authority', () => {
	const { tree, state, chunk } = setup();
	state('done', 'running', { title: 'Done', capabilities: { cancel: {} } });
	chunk('done', 'agent', 'Saved reply', 'answer');
	state('done', 'idle', { state: { state: 'idle', stopReason: 'end_turn' } });
	state('active', 'running', { capabilities: { cancel: {} } });
	const restored = new CodexSubagents();
	restored.restore(tree.history);
	assert.equal(restored.inspect('read', 'done').finalOutput, 'Saved reply');
	assert.equal(restored.fleet.runs.find(node => node.id === 'done').state, 'complete');
	assert.equal(restored.fleet.runs.find(node => node.id === 'active').state, 'paused');
	assert.equal(restored.hasWork, false);
	assert.equal(restored.hasCancellableWork, false);
	assert.equal(restored.owns('active'), false);
	assert.equal(restored.cancel('active', () => assert.fail('saved capability must not cancel')), false);
	assert.equal(restored.consume('root', { sessionId: 'active', update: { sessionUpdate: 'subagent_update', sessionId: 'injected' } }, false, () => {}, () => {}), false);
	assert.equal(restored.history.records.some(record => record.id === 'injected'), false);
});

test('native cancellation targets only the selected live capability and aborts its approval signal', () => {
	const { tree, state } = setup(), cancelled = [];
	state('a', 'running', { capabilities: { cancel: {} } }); state('b', 'running');
	const pendingApproval = tree.requestSignal('a');
	assert.equal(tree.cancel('b', id => cancelled.push(id)), false);
	assert.equal(tree.cancel('unknown', id => cancelled.push(id)), false);
	assert.equal(tree.cancel('a', id => cancelled.push(id)), true);
	assert.deepEqual(cancelled, ['a']);
	assert.equal(tree.requestSignal('a').aborted, true);
	assert.equal(pendingApproval.aborted, true, 'an already-open child permission request is cancelled too');
	assert.equal(tree.requestSignal('b').aborted, false);
	state('a', 'idle', { state: { state: 'idle', stopReason: 'cancelled' } });
	assert.equal(tree.cancel('a', id => cancelled.push(id)), false);
	assert.equal(tree.inspect('a', 'a').status, 'stopped');
});

test('legacy activity is visible and inspectable but does not grant child session access', () => {
	const { tree, send } = setup();
	const input = { agentThreadId: 'legacy', agentPath: '/root/reviewer', activityKind: 'started', prompt: 'Verify' };
	assert.equal(send('root', { sessionUpdate: 'tool_call', toolCallId: 'spawn', rawInput: input }), false);
	assert.equal(tree.fleet.runs[0].label, 'reviewer');
	assert.equal(tree.fleet.runs[0].task, 'Verify');
	assert.equal(tree.fleet.runs[0].canCancel, false);
	assert.equal(tree.owns('legacy'), false);
	assert.equal(send('legacy', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Not authorized by a tool receipt' } }), false);
	send('root', { sessionUpdate: 'tool_call_update', toolCallId: 'done', rawInput: { ...input, activityKind: 'completed' }, rawOutput: 'Verified' });
	assert.equal(tree.inspect('read', 'legacy').finalOutput, 'Verified');
	assert.equal(tree.fleet.runs[0].state, 'complete');
});

test('connection resets retain inspectable history and replay does not duplicate saved messages', () => {
	const { tree, state, chunk } = setup();
	state('child', 'running'); chunk('child', 'agent', 'Earlier', 'm');
	const history = tree.history;
	tree.clear();
	assert.equal(tree.fleet.runs[0].state, 'paused');
	assert.equal(tree.inspect('read', 'child').messages[0].text, 'Earlier');
	assert.equal(tree.owns('child'), false);
	const restored = new CodexSubagents(); restored.restore(history);
	restored.consume('root', { sessionId: 'root', update: { sessionUpdate: 'subagent_update', sessionId: 'child' } }, true, () => {}, () => {});
	restored.consume('root', { sessionId: 'child', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: 'Earlier' } } }, true, () => {}, () => {});
	assert.deepEqual(restored.inspect('read', 'child').messages, [{ role: 'assistant', text: 'Earlier' }]);
	assert.equal(restored.hasWork, false);
});

test('reconnecting the same instance skips retained replay but keeps new child history and live turns', () => {
	const { tree, state, send, chunk } = setup();
	const assignment = { sessionUpdate: 'session_message', senderSessionId: 'root', recipientSessionId: 'child', content: [{ type: 'text', text: 'Check the patch' }] };
	const tool = { sessionUpdate: 'tool_call', toolCallId: 'check', title: 'Check', status: 'completed', rawOutput: 'Passed' };
	state('child', 'running');
	send('root', assignment);
	send('child', tool);
	chunk('child', 'agent', 'Earlier answer', 'answer');
	state('child', 'idle', { state: { state: 'idle', stopReason: 'end_turn' } });
	const before = tree.inspect('request', 'child');
	tree.clear();
	state('child', 'running', {}, 'root', true);
	send('root', assignment, true);
	send('child', tool, true);
	chunk('child', 'agent', 'Earlier answer', 'answer', true);
	state('child', 'idle', { state: { state: 'idle', stopReason: 'end_turn' } }, 'root', true);
	assert.deepEqual(tree.inspect('request', 'child'), before, 'load replay must not duplicate retained instructions, tools or replies');
	assert.equal(tree.fleet.runs[0].activity.toolCount, 1);
	assert.equal(tree.hasWork, false);
	state('unseen', 'running', {}, 'root', true);
	chunk('unseen', 'agent', 'Recovered history', 'old', true);
	assert.deepEqual(tree.inspect('request', 'unseen').messages, [{ role: 'assistant', text: 'Recovered history' }]);
	state('child', 'running');
	chunk('child', 'agent', 'New ', 'answer');
	chunk('child', 'agent', 'answer', 'answer');
	state('child', 'idle', { state: { state: 'idle', stopReason: 'end_turn' } });
	const after = tree.inspect('request', 'child');
	assert.deepEqual(after.messages, [...before.messages, { role: 'assistant', text: 'New answer' }], 'live chunks remain visible even when an agent reuses the message ID');
	assert.equal(after.finalOutput, 'New answer');
	assert.equal(tree.fleet.runs[0].activity.turnCount, 2);
});

test('transcript storage is bounded and a later empty turn does not reuse the previous final answer', () => {
	const { tree, state, chunk } = setup();
	state('child', 'running');
	for (let i = 0; i < 100; i++) chunk('child', 'agent', `${i}:` + 'x'.repeat(1000), String(i));
	const detail = tree.inspect('read', 'child');
	assert.equal(detail.truncated, true);
	assert.ok(detail.messages.length <= 80);
	assert.ok(detail.messages.reduce((count, message) => count + message.text.length, 0) <= 48000);
	state('child', 'idle', { state: { state: 'idle', stopReason: 'end_turn' } });
	assert.ok(tree.inspect('read', 'child').finalOutput.startsWith('99:'));
	state('child', 'running');
	state('child', 'idle', { state: { state: 'idle', stopReason: 'end_turn' } });
	assert.equal(tree.inspect('read', 'child').finalOutput, undefined);
});

test('history restore rejects malformed nodes and cuts cyclic parent references', () => {
	const tree = new CodexSubagents();
	for (const value of [null, {}, { version: 2, records: [] }, { version: 1, records: 'wrong' }]) tree.restore(value);
	tree.restore({ version: 1, records: [
		{ id: 'a', parentId: 'b', state: 'running', messages: [{ role: 'assistant', text: 'a' }] },
		{ id: 'b', parentId: 'a', state: 'complete', messages: [] },
		{ id: 'self', parentId: 'self', messages: [] },
		{ id: 1, parentId: 'root', messages: [] },
	] });
	assert.deepEqual(tree.history.records.map(record => record.id), ['a']);
	assert.deepEqual(tree.fleet.runs.map(node => node.id), ['a']);
	assert.equal(tree.hasWork, false);
});

test('replay can recover terminal history while saved live activity retains only counters', () => {
	const { tree, state, chunk } = setup();
	state('history', 'running', { capabilities: { cancel: {} } }, 'root', true);
	chunk('history', 'agent', 'Historical result', 'old', true);
	state('history', 'idle', { state: { state: 'idle', stopReason: 'end_turn' } }, 'root', true);
	assert.equal(tree.inspect('read', 'history').status, 'complete');
	assert.equal(tree.inspect('read', 'history').finalOutput, 'Historical result');
	assert.equal(tree.hasWork, false);
	assert.equal(tree.hasCancellableWork, false);
	const saved = new CodexSubagents();
	saved.restore({ version: 1, records: [{ id: 'running', parentId: 'root', state: 'running', messages: [], activity: { turnCount: 3, toolCount: 7, currentTool: 'stale', currentToolStartedAt: 123, lastActivityAt: 456 } }] });
	assert.deepEqual(saved.fleet.runs[0].activity, { turnCount: 3, toolCount: 7, lastActivityAt: 456 });
});
