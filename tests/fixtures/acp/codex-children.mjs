// Minimal ACP v1 peer. Child work runs on a real timer and only stops when the
// client opts into native subagents and sends the root (or targeted child) cancel.
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync } from 'node:fs';

const root = 'root';
const [log, control] = process.argv.slice(2);
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const result = (id, value) => send({ id, result: value });
const update = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } });
const mark = text => appendFileSync(log, text + '\n');
const tasks = new Map();
const controls = new Set();
let native = false;
let prompt;
let pendingChild = false;
function start(parent, id) {
	update(parent, { sessionUpdate: 'subagent_update', sessionId: id, title: id, capabilities: {} });
	update(parent, { sessionUpdate: 'subagent_update', sessionId: id, state: { state: 'running' } });
	update(parent, { sessionUpdate: 'subagent_update', sessionId: id, capabilities: { cancel: {} } });
	tasks.set(id, { parent, timer: setInterval(() => mark('tick ' + id), 30) });
}
function stop(id) {
	const task = tasks.get(id);
	if (!task) return;
	clearInterval(task.timer);
	tasks.delete(id);
	update(task.parent, { sessionUpdate: 'subagent_update', sessionId: id, state: { state: 'idle', stopReason: 'cancelled' } });
	mark('stopped ' + id);
}
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params, result: reply } = JSON.parse(line);
	if (method === 'initialize') {
		native = !!params.clientCapabilities.subagents;
		mark('native ' + native);
		result(id, { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: '@agentclientprotocol/codex-acp', version: '2.11.0' } });
	} else if (method === 'session/new') result(id, { sessionId: root });
	else if (method === 'session/prompt') {
		const text = params.prompt[0].text;
		if (!text.startsWith('delegate')) { result(id, { stopReason: 'end_turn' }); continue; }
		if (text === 'delegate pending then unknown' || text === 'delegate running then unknown') {
			const child = 'unobserved-child';
			if (text === 'delegate running then unknown') start(root, child);
			else {
				update(root, { sessionUpdate: 'subagent_update', sessionId: child, capabilities: {}, state: { state: 'idle' } });
				update(root, { sessionUpdate: 'session_message', senderSessionId: root, recipientSessionId: child, content: [{ type: 'text', text: 'Assigned work' }] });
			}
			// Wait for the test to observe the idle parent and persist its child work.
			// After unknown, emit no more child updates: silence cannot settle the state.
			const timer = setInterval(() => {
				if (!control || !existsSync(control)) return;
				clearInterval(timer);
				controls.delete(timer);
				update(root, { sessionUpdate: 'subagent_update', sessionId: child, state: { state: 'unknown' } });
				mark('unknown ' + child);
			}, 10);
			controls.add(timer);
			result(id, { stopReason: 'end_turn' });
			continue;
		}
		if (text === 'delegate pending and finish') {
			pendingChild = true;
			update(root, { sessionUpdate: 'subagent_update', sessionId: 'pending-child', capabilities: {}, state: { state: 'idle' } });
			update(root, { sessionUpdate: 'session_message', senderSessionId: root, recipientSessionId: 'pending-child', content: [{ type: 'text', text: 'Assigned work' }] });
			mark('assigned pending-child');
			result(id, { stopReason: 'end_turn' });
			continue;
		}
		prompt = id;
		start(root, 'child');
		start('child', 'grandchild');
		update(root, { sessionUpdate: 'subagent_update', sessionId: 'done', title: 'editor', capabilities: {} });
		update('done', { sessionUpdate: 'config_option_update', configOptions: [{ category: 'model', currentValue: 'child-review-model' }, { id: 'reasoning_effort', currentValue: 'high' }] });
		update('done', { sessionUpdate: 'tool_call', toolCallId: 'view-child-image', kind: 'read', title: 'View child image', status: 'in_progress', rawInput: { path: 'child.png' } });
		update('done', { sessionUpdate: 'tool_call_update', toolCallId: 'view-child-image', status: 'completed', content: [{ type: 'content', content: { type: 'image', mimeType: 'image/png', data: 'Y2hpbGQ=' } }] });
		update('done', { sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: 'Verified output.' } });
		update(root, { sessionUpdate: 'subagent_update', sessionId: 'done', state: { state: 'idle', stopReason: 'end_turn' } });
		for (const [req, sessionId] of [[501, 'grandchild'], [502, 'outsider']]) {
			send({ method: 'session/request_permission', id: req, params: { sessionId, options: [{ optionId: 'yes', name: 'Allow once', kind: 'allow_once' }], toolCall: { toolCallId: 'read', kind: 'read', title: 'Read' } } });
		}
		if (text === 'delegate and finish') {
			result(id, { stopReason: 'end_turn' });
			prompt = null;
		}
	} else if (method === 'session/cancel') {
		mark('cancel ' + params.sessionId);
		if (params.sessionId === root) {
			if (native) for (const key of [...tasks.keys()]) stop(key);
			if (prompt != null) result(prompt, { stopReason: 'cancelled' });
			// Already-spawning child becomes interruptible after the root snapshot.
			if (native) {
				const child = pendingChild ? 'pending-child' : 'late-child';
				pendingChild = false;
				setTimeout(() => start(root, child), 30);
			}
		} else stop(params.sessionId);
	} else if (reply) mark('permission ' + id + ' ' + reply.outcome.outcome);
}
// Closing the adapter's stdin ends this fake peer, including unobserved workers.
// Do not depend on platform-specific process-tree termination in the test sandbox.
for (const task of tasks.values()) clearInterval(task.timer);
for (const timer of controls) clearInterval(timer);
