import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const { AcpTurnAssembler, piToolName, planText, toolCommand } = await import('../packages/agent/src/acp/turnAssembler.ts');
const { AcpConnection, AcpControlTimeoutError } = await import('../packages/agent/src/acp/connection.ts');
const { AcpConversation, parseConfigOption, LEGACY_MODE_OPTION } = await import('../packages/agent/src/acp/conversation.ts');
const { renderHandoffContext, readAgentBinding, readAgentSettings, readIncomingHandoff, hasConversation, AGENT_BINDING_CUSTOM_TYPE, AGENT_SETTINGS_CUSTOM_TYPE, HANDOFF_CUSTOM_TYPE } = await import('../packages/agent/src/acp/handoff.ts');
const { AgentRegistry, BUILTIN_AGENTS } = await import('../packages/agent/src/acp/agentRegistry.ts');
const { isAntigravityExecutable, mergeProcessEnv, resolveCommand, spawnResolved, withAgentSearchPath, withAntigravityNoAutoUpdate } = await import('../packages/agent/src/acp/command.ts');
const { claudeExecutableError, withClaudeCodeExecutable } = await import('../packages/agent/src/acp/claudeExecutable.ts');
const { AcpRequestError } = await import('../packages/agent/src/acp/protocol.ts');

const FAKE_AGENT = fileURLToPath(new URL('./fixtures/acp/fake-agent.mjs', import.meta.url));
const fakeConfig = (env = {}) => ({ id: 'fake', displayName: 'Fake Agent', command: process.execPath, args: [FAKE_AGENT], env, enabled: true, builtin: false });

async function until(check, message, timeout = 10000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeout) throw new Error(`timed out: ${message}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

function recorder(overrides = {}) {
	const events = [];
	const persisted = [];
	const permissions = [];
	const state = { plan: null, commands: null, models: null, native: [], exits: [] };
	const hooks = {
		emit: (event) => events.push(event),
		persist: (message) => persisted.push(message),
		requestPermission: async (params) => { permissions.push(params); return { outcome: 'selected', optionId: params.options[0].optionId }; },
		requestElicitation: async () => ({ action: 'cancel' }),
		onPlan: (entries) => { state.plan = entries; },
		onCommands: (commands) => { state.commands = commands; },
		onModels: (models, current) => { state.models = { models, current }; },
		onConfigOptions: (options) => { state.options = options; },
		onNativeSession: (id) => state.native.push(id),
		onExit: (message) => state.exits.push(message),
		historyContext: () => 'HISTORY',
		...overrides,
	};
	return { events, persisted, permissions, state, hooks };
}

test('assembler maps ACP updates onto the Pi message/tool event shape', () => {
	const assembler = new AcpTurnAssembler({ cwd: process.cwd(), provider: 'acp:fake', model: 'Fake' });
	const user = assembler.userMessage('hi');
	assert.deepEqual(user.events.map((event) => event.type), ['message_start', 'message_end']);
	assert.equal(user.persist[0].role, 'user');

	const thought = assembler.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } });
	assert.deepEqual(thought.events.map((event) => event.type), ['message_start', 'message_update']);
	assert.equal(thought.events[1].assistantMessageEvent.type, 'thinking_delta');
	const text = assembler.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } });
	assert.equal(text.events[0].assistantMessageEvent.type, 'text_delta');
	assert.equal(text.events[0].assistantMessageEvent.partial.content.length, 2);

	const call = assembler.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Edit file', kind: 'edit', status: 'pending', locations: [{ path: join(process.cwd(), 'src', 'a.ts') }] });
	assert.deepEqual(call.events.map((event) => event.type), ['message_end', 'tool_execution_start']);
	const reply = call.persist[0];
	assert.equal(reply.stopReason, 'toolUse');
	assert.deepEqual(reply.content.map((part) => part.type), ['thinking', 'text', 'toolCall']);
	assert.equal(call.events[1].toolName, 'edit');
	assert.equal(call.events[1].args.path, 'src/a.ts');

	const progress = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'partial' } }] });
	assert.equal(progress.events[0].type, 'tool_execution_update');
	const done = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'diff', path: 'src/a.ts', oldText: 'a', newText: 'a\nb' }] });
	assert.equal(done.events[0].type, 'tool_execution_end');
	assert.equal(done.events[0].isError, false);
	assert.equal(done.persist[0].role, 'toolResult');
	assert.match(done.persist[0].content[0].text, /src\/a\.ts: \+2 -1/);

	assembler.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'After' } });
	const plan = assembler.update({ sessionUpdate: 'plan', entries: [{ content: 'Step', status: 'completed' }] });
	assert.equal(planText(plan.plan), '- [x] Step');
	const end = assembler.finish('end_turn');
	assert.deepEqual(end.events.map((event) => event.type), ['message_end']);
	assert.equal(end.persist[0].stopReason, 'stop');
	assert.equal(end.persist[0].content[0].text, 'After');
});

test('assembler closes open tools on cancel and reports refusals as errors', () => {
	const assembler = new AcpTurnAssembler({ cwd: process.cwd(), provider: 'acp:fake', model: 'Fake' });
	assembler.update({ sessionUpdate: 'tool_call', toolCallId: 'x', kind: 'execute', rawInput: { command: ['npm', 'test'] } });
	const cancelled = assembler.finish('cancelled');
	assert.equal(cancelled.events[0].type, 'tool_execution_end');
	assert.equal(cancelled.events[0].isError, true);
	assert.equal(assembler.hasOpenTools, false);
	const refused = new AcpTurnAssembler({ cwd: process.cwd(), provider: 'acp:fake', model: 'Fake' }).finish('refusal');
	assert.equal(refused.persist[0].stopReason, 'error');
	assert.match(refused.persist[0].errorMessage, /拒绝/);
	assert.equal(piToolName('search'), 'grep');
	assert.equal(piToolName(undefined), 'tool');
});

test('conversation runs a full turn against a real ACP process: stream, permission, tools, models, commands', async () => {
	const r = recorder();
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks);
	try {
		let started = false;
		const result = await conversation.prompt({ text: 'please run', contextPrefix: 'CONTEXT', onStarted: () => { started = true; } });
		assert.equal(started, true);
		assert.equal(result.stopReason, 'end_turn');
		assert.deepEqual(r.state.native, ['fake-session']);
		assert.equal(r.state.models.current, 'fake-large');
		assert.deepEqual(r.state.models.models.map((model) => model.id), ['fake-large', 'fake-small']);
		assert.equal(r.permissions.length, 1);
		assert.equal(r.permissions[0].options.length, 3);
		assert.equal(r.state.plan[0].content, 'Run tests');
		const roles = r.persisted.map((message) => message.role);
		assert.deepEqual(roles, ['user', 'assistant', 'toolResult', 'assistant']);
		assert.equal(r.persisted[0].content, 'please run', 'the context prefix never enters the transcript');
		const first = r.persisted[1];
		assert.equal(first.content.find((part) => part.type === 'text').text, 'blocks=2 Hello', 'the context prefix travels as its own block');
		assert.equal(first.content.find((part) => part.type === 'thinking').thinking, 'Considering the request');
		assert.equal(r.persisted[2].isError, false);
		assert.equal(r.persisted[3].content[0].text, 'Done.');
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(r.state.commands?.[0]?.name, 'review');
		await conversation.setModel('fake-small');
	} finally {
		await conversation.dispose();
	}
});

test('conversation forwards a rejected permission and cancels a running turn', async () => {
	const r = recorder({ requestPermission: async () => ({ outcome: 'selected', optionId: 'no' }) });
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks);
	try {
		await conversation.prompt({ text: 'go' });
		assert.equal(r.persisted.find((message) => message.role === 'toolResult').isError, true);
		const slow = conversation.prompt({ text: 'slow please' });
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(conversation.busy, true);
		conversation.cancel();
		const result = await slow;
		assert.equal(result.stopReason, 'cancelled');
		const last = r.persisted.at(-1);
		assert.equal(last.stopReason, 'aborted');
	} finally {
		await conversation.dispose();
	}
});

/** A recorder that also logs the agent's own work, with short quiet times. */
function unpromptedRecorder(overrides = {}) {
	const work = { starts: [], ends: [] };
	const r = recorder({
		onUnpromptedStart: () => work.starts.push(r.events.length),
		onUnpromptedEnd: (result) => work.ends.push(result),
		...overrides,
	});
	return { ...r, work };
}
const QUICK_QUIET = { unpromptedQuietMs: { reply: 200, waiting: 5000 } };
const textOf = (message) => message.content.filter((part) => part.type === 'text').map((part) => part.text).join('');

test('late Codex child completion receipts after a manual stop do not run the parent clock', async () => {
	const r = unpromptedRecorder();
	const conversation = new AcpConversation({ ...fakeConfig(), id: 'codex' }, process.cwd(), null, r.hooks, QUICK_QUIET);
	try {
		const parent = conversation.prompt({ text: 'slow child receipts' });
		await until(() => r.events.some(event => event.assistantMessageEvent?.delta === 'working'), 'the parent is running');
		conversation.cancel();
		assert.equal((await parent).stopReason, 'cancelled');
		await until(() => r.state.commands?.[0]?.name === 'receipts-arrived', 'all three late completions arrived after the stop grace period');
		assert.deepEqual(r.work, { starts: [], ends: [] });
		assert.equal(conversation.busy, false);
		assert.equal(r.persisted.filter(message => message.role === 'toolResult').length, 0);
		// A genuine background reply immediately after a receipt still has its own turn.
		await conversation.prompt({ text: 'wake in same write' });
		await until(() => r.work.ends.length === 1, 'the genuine reply settles');
		assert.equal(textOf(r.persisted.at(-1)), 'Detached reply.');
	} finally {
		await conversation.dispose();
	}
});

test('an ACP update in the same stdout write as the prompt result starts separate work', async () => {
	let held = false;
	const r = unpromptedRecorder({ acquireDetachedWrite: () => {
		held = true;
		return () => { held = false; };
	} });
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks, QUICK_QUIET);
	try {
		assert.equal((await conversation.prompt({ text: 'wake in same write' })).stopReason, 'end_turn');
		await until(() => r.work.ends.length === 1, 'the detached reply settles');
		assert.equal(r.work.starts.length, 1);
		assert.equal(held, false, 'the detached write ends with its own turn');
		assert.deepEqual(r.persisted.filter((message) => message.role === 'assistant').map(textOf), ['Prompt reply.', 'Detached reply.']);
	} finally {
		await conversation.dispose();
	}
});

test('another writer prevents an unprompted ACP response from appending to an older branch', async () => {
	let declined = false;
	const r = unpromptedRecorder({ acquireDetachedWrite: () => { declined = true; return null; } });
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks, QUICK_QUIET);
	try {
		await conversation.prompt({ text: 'wake in same write' });
		await until(() => declined, 'detached output attempted to acquire write access');
		assert.equal(conversation.busy, false);
		assert.equal(r.work.starts.length, 0);
		assert.deepEqual(r.persisted.filter(message => message.role === 'assistant').map(textOf), ['Prompt reply.']);
	} finally { await conversation.dispose(); }
});

test('work the agent starts with no prompt open is a turn: busy until it goes quiet, its last reply saved', async () => {
	const r = unpromptedRecorder();
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks, QUICK_QUIET);
	try {
		const result = await conversation.prompt({ text: 'wake later' });
		assert.equal(result.stopReason, 'end_turn');
		const turnEvents = r.events.length;
		assert.equal(conversation.busy, false);
		await until(() => r.work.starts.length === 1, 'the agent starts work on its own');
		assert.equal(r.work.starts[0], turnEvents, 'the start is reported before any of its output');
		assert.equal(conversation.busy, true);
		assert.equal(conversation.prompting, false);
		await until(() => r.work.ends.length === 1, 'the work ends once quiet');
		assert.deepEqual(r.work.ends[0], { stopReason: 'end_turn' });
		assert.equal(conversation.busy, false);
		assert.deepEqual(r.persisted.map((message) => message.role), ['user', 'assistant', 'assistant', 'toolResult', 'assistant']);
		assert.equal(textOf(r.persisted[1]), 'Started in background.');
		assert.equal(r.persisted[2].stopReason, 'toolUse');
		assert.equal(r.persisted[3].content[0].text, 'build ok');
		const reply = r.persisted[4];
		assert.equal(textOf(reply), 'Background build passed.', 'the closing reply is saved, not left open');
		assert.equal(reply.stopReason, 'stop');
		assert.equal(r.events.at(-1).type, 'message_end');
		// The next prompt is a normal turn again.
		const next = await conversation.prompt({ text: 'please run' });
		assert.equal(next.stopReason, 'end_turn');
		assert.equal(r.work.starts.length, 1);
		assert.equal(r.persisted.at(-1).content[0].text, 'Done.');
	} finally {
		await conversation.dispose();
	}
});

test('a running tool keeps the agent\'s own work open; a stop ends it and drops the stopped work\'s late output', async () => {
	const r = unpromptedRecorder();
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks, QUICK_QUIET);
	try {
		await conversation.prompt({ text: 'wake later hang' });
		await until(() => r.events.some((event) => event.type === 'tool_execution_start' && event.toolCallId === 'bg-check'), 'the tool starts');
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.equal(r.work.ends.length, 0, 'quiet with a tool running is not the end');
		assert.equal(conversation.busy, true);
		conversation.cancel();
		assert.deepEqual(r.work.ends, [{ stopReason: 'cancelled' }], 'the stop ends the work at once');
		assert.equal(conversation.busy, false);
		const closed = r.persisted.at(-1);
		assert.equal(closed.role, 'toolResult');
		assert.equal(closed.isError, true);
		assert.equal(closed.content[0].text, '已取消');
		const settled = r.events.length;
		await new Promise((resolve) => setTimeout(resolve, 400));
		assert.equal(r.events.length, settled, 'the late tool result and text of the stopped work are dropped');
		assert.equal(r.work.starts.length, 1, 'they start no new work');
	} finally {
		await conversation.dispose();
	}
});

test('a permission question from the agent\'s own work reaches the user and keeps the work open while unanswered', async () => {
	const r = unpromptedRecorder({
		requestPermission: async (params) => {
			r.permissions.push(params);
			await new Promise((resolve) => setTimeout(resolve, 600));
			return { outcome: 'selected', optionId: 'yes' };
		},
	});
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks, QUICK_QUIET);
	try {
		await conversation.prompt({ text: 'wake later ask' });
		await until(() => r.work.ends.length === 1, 'the work ends after the answer');
		assert.equal(r.permissions.length, 1, 'the question is not cancelled for lack of a prompt');
		assert.equal(r.permissions[0].toolCall.toolCallId, 'bg-check');
		assert.deepEqual(r.work.ends[0], { stopReason: 'end_turn' });
		assert.equal(r.persisted.find((message) => message.role === 'toolResult').content[0].text, 'build ok');
		assert.equal(textOf(r.persisted.at(-1)), 'Background build passed.');
	} finally {
		await conversation.dispose();
	}
});

test('work whose only sign is a question bypass answers still ends when nothing follows', async () => {
	const r = unpromptedRecorder({ bypassApprovals: () => true });
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks, { unpromptedQuietMs: { reply: 200, waiting: 400 } });
	try {
		await conversation.prompt({ text: 'wake later only ask' });
		await until(() => r.work.starts.length === 1, 'the question starts work');
		assert.equal(r.permissions.length, 0, 'bypass answered it');
		await until(() => r.work.ends.length === 1, 'the work ends without further output');
		assert.deepEqual(r.work.ends[0], { stopReason: 'end_turn' });
		assert.equal(conversation.busy, false);
	} finally {
		await conversation.dispose();
	}
});

test('the agent process exiting fails its own work; a prompt takes running work over', async () => {
	const crashed = unpromptedRecorder();
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, crashed.hooks, QUICK_QUIET);
	try {
		await conversation.prompt({ text: 'wake later crash' });
		await until(() => crashed.work.ends.length === 1, 'the exit ends the work');
		assert.equal(crashed.work.ends[0].stopReason, 'error');
		assert.match(crashed.work.ends[0].error.message, /进程已退出（4）/);
		assert.equal(conversation.busy, false);
		assert.equal(crashed.persisted.at(-1).stopReason, 'error');
		assert.deepEqual(crashed.state.exits, [], 'the failure is the work\'s, not a separate exit notice');
	} finally {
		await conversation.dispose();
	}

	const r = unpromptedRecorder();
	const taken = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks, QUICK_QUIET);
	try {
		await taken.prompt({ text: 'wake later hang' });
		await until(() => r.events.some((event) => event.type === 'tool_execution_start' && event.toolCallId === 'bg-check'), 'the tool starts');
		const next = taken.prompt({ text: 'please run' });
		assert.deepEqual(r.work.ends, [{ stopReason: 'end_turn', superseded: true }]);
		assert.equal(taken.prompting, true);
		assert.equal((await next).stopReason, 'end_turn');
		assert.equal(r.work.starts.length, 1);
	} finally {
		await taken.dispose();
	}
});

test('bypass answers permission requests with allow once (else allow always) and accepts Codex MCP tool approvals; plan exits still ask', async () => {
	let bypass = true;
	const forms = [];
	const r = recorder({ bypassApprovals: () => bypass, requestElicitation: async (request) => { forms.push(request); return { action: 'decline' }; } });
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks);
	const lastText = (role) => r.persisted.filter((message) => message.role === role).at(-1).content.find((part) => part.type === 'text')?.text;
	try {
		await conversation.prompt({ text: 'please run' });
		assert.equal(r.permissions.length, 0, 'no question reaches the user');
		assert.equal(lastText('assistant'), 'Done.');
		await conversation.prompt({ text: 'please run always-only' });
		assert.equal(r.permissions.length, 0);
		assert.equal(lastText('toolResult'), 'Selected: always', 'allow always when the agent offers no allow once');
		await conversation.prompt({ text: 'mcp tool' });
		assert.equal(forms.length, 0);
		assert.equal(lastText('assistant'), 'MCP: {"action":"accept","content":{}}');
		await conversation.prompt({ text: 'exit plan' });
		assert.equal(r.permissions.length, 1, 'leaving plan mode is a plan review, not a permission');
		bypass = false;
		await conversation.prompt({ text: 'please run' });
		assert.equal(r.permissions.length, 2, 'the setting is read per request');
		await conversation.prompt({ text: 'mcp tool' });
		assert.equal(forms.length, 1);
		assert.equal(lastText('assistant'), 'MCP: {"action":"decline"}');
	} finally {
		await conversation.dispose();
	}
});

test('ACP form withdrawal closes the question, and an async form can be answered after its turn', async (t) => {
	const requests = [];
	const r = recorder({ requestElicitation: (request, signal) => new Promise((resolve) => {
		requests.push({ request, signal, resolve });
		signal.addEventListener('abort', () => resolve({ action: 'cancel' }), { once: true });
	}) });
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks);
	t.after(() => conversation.dispose());
	assert.equal((await conversation.prompt({ text: 'withdraw question' })).stopReason, 'end_turn');
	assert.equal(requests[0].signal.aborted, true);
	assert.deepEqual(JSON.parse(r.persisted.at(-1).content[0].text), { action: 'cancel' });
	assert.equal((await conversation.prompt({ text: 'async question' })).stopReason, 'end_turn');
	assert.equal(requests[1].request.async, true);
	assert.equal(requests[1].signal.aborted, false, 'turn completion does not discard async questions');
	requests[1].resolve({ action: 'accept', content: { target: 'stage' } });
	await until(() => r.state.commands?.[0]?.name === 'stage', 'agent receives the async answer');
});

test('does not enable Codex steering on versions that can start a detached turn', async (t) => {
	const conversation = new AcpConversation(fakeConfig({ FAKE_ACP_CODEX_VERSION: '2.3.0' }), process.cwd(), null, recorder().hooks);
	t.after(() => conversation.dispose());
	await conversation.warmup();
	assert.equal(conversation.supportsSteering, false);
});

test('cancelling a turn during a stalled initialize releases the queue before session creation', async t => {
	const ready = Promise.withResolvers();
	const init = Promise.withResolvers();
	let closes = 0;
	t.mock.method(AcpConnection, 'start', () => ({
		request(method) {
			assert.equal(method, 'initialize');
			ready.resolve();
			return init.promise;
		},
		async close() {
			closes++;
			init.reject(new Error('closed'));
		},
	}));
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, recorder().hooks);
	try {
		const turn = conversation.prompt({ text: 'first' });
		const queued = conversation.prompt({ text: 'second' });
		await ready.promise;
		conversation.cancel();
		assert.equal(closes, 1);
		assert.equal((await turn).stopReason, 'cancelled');
		assert.equal((await queued).stopReason, 'cancelled');
		assert.equal(conversation.busy, false);
	} finally {
		await conversation.dispose();
	}
});

test('an unanswered native steer cannot lock the queue after the prompt is cancelled', async () => {
	const r = recorder();
	const config = fakeConfig({ FAKE_ACP_CODEX_VERSION: '2.11.0' });
	const conversation = new AcpConversation(config, process.cwd(), null, r.hooks);
	try {
		const first = conversation.prompt({ text: 'slow please' });
		await until(() => r.events.some(event => event.assistantMessageEvent?.delta === 'working'), 'active prompt');
		const steer = assert.rejects(conversation.steer({ text: 'silent steer' }), /已取消/);
		await until(() => r.state.commands?.[0]?.name === 'steer-received', 'steering reached the adapter');
		conversation.cancel();
		assert.equal((await first).stopReason, 'cancelled');
		await until(() => !conversation.busy, 'queue released after cancellation');
		await steer;
		assert.equal((await conversation.prompt({ text: 'go again' })).stopReason, 'end_turn');
	} finally {
		await conversation.dispose();
	}
});

test('settings replay stops on a silent adapter and remains cancellable after session creation', async t => {
	let blocked = false;
	const replay = Promise.withResolvers();
	const reached = Promise.withResolvers();
	const calls = [];
	t.mock.method(AcpConnection, 'start', () => ({
		alive: true,
		async request(method) {
			calls.push(method);
			if (method === 'initialize') return {};
			if (method === 'session/new') return {
				sessionId: 's', models: { currentModelId: 'one', availableModels: [{ modelId: 'one' }, { modelId: 'two' }] },
			};
			if (method === 'session/set_model') {
				if (!blocked) throw new AcpControlTimeoutError('response timed out');
				reached.resolve();
				return replay.promise;
			}
			throw new Error('unexpected prompt');
		},
		async close() { if (blocked) replay.reject(new Error('closed')); },
	}));
	const r = recorder({ savedSettings: () => ({ model: 'two', options: {} }) });
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks);
	try {
		await assert.rejects(conversation.warmup(), /response timed out/);
		blocked = true;
		const turn = conversation.prompt({ text: 'cancel during settings' });
		await reached.promise;
		conversation.cancel();
		assert.equal((await turn).stopReason, 'cancelled');
		assert.ok(!calls.includes('session/prompt'));
		assert.equal(conversation.busy, false);
	} finally {
		await conversation.dispose();
	}
});

test('cancel also stops turns queued behind the running one; they never reach the agent', async () => {
	const r = recorder();
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks);
	try {
		const delivered = [];
		const slow = conversation.prompt({ text: 'slow please', onDelivered: () => delivered.push('slow') });
		const queued = conversation.prompt({ text: 'go', onDelivered: () => delivered.push('go') });
		await until(() => r.events.some(event => event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta' && event.assistantMessageEvent.delta === 'working'), 'slow prompt reached the agent');
		conversation.cancel();
		assert.equal((await slow).stopReason, 'cancelled');
		assert.equal((await queued).stopReason, 'cancelled');
		assert.equal(conversation.busy, false);
		assert.deepEqual(delivered, ['slow'], 'the queued turn was never sent');
		assert.equal(r.permissions.length, 0);
		assert.deepEqual(r.persisted.filter((message) => message.role === 'user').map((message) => (typeof message.content === 'string' ? message.content : message.content[0].text)), ['slow please', 'go'], 'queued text stays in the transcript');
		// The next turn after a cancel runs normally.
		assert.equal((await conversation.prompt({ text: 'go again' })).stopReason, 'end_turn');
	} finally {
		await conversation.dispose();
	}
});

test('conversation explains sign-in requirements and survives an agent crash', async () => {
	const r = recorder();
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks);
	try {
		const auth = await conversation.prompt({ text: 'auth' });
		assert.equal(auth.stopReason, 'error');
		assert.match(auth.error.message, /需要登录.*fake login/);
		const crash = await conversation.prompt({ text: 'crash' });
		assert.equal(crash.stopReason, 'error');
		assert.match(crash.error.message, /退出/);
		const again = await conversation.prompt({ text: 'again' });
		assert.equal(again.stopReason, 'end_turn', 'a crashed agent restarts on the next turn');
	} finally {
		await conversation.dispose();
	}
});

test('a resumed conversation loads the native session when supported, otherwise resends the transcript', async () => {
	const loaded = recorder();
	const native = new AcpConversation(fakeConfig({ FAKE_ACP_LOAD: '1' }), process.cwd(), 'fake-session', loaded.hooks);
	try {
		await native.prompt({ text: 'next' });
		assert.deepEqual(loaded.state.native, [], 'no new native session when load succeeds');
		const reply = loaded.persisted.find((message) => message.role === 'assistant');
		assert.match(reply.content.find((part) => part.type === 'text').text, /^blocks=1 /, 'replayed history is not re-sent or re-rendered');
		assert.ok(!loaded.events.some((event) => event.type === 'message_update' && event.assistantMessageEvent.delta === 'replayed answer'));
	} finally { await native.dispose(); }

	const lost = recorder();
	const fresh = new AcpConversation(fakeConfig(), process.cwd(), 'old-session', lost.hooks);
	try {
		await fresh.warmup();
		assert.equal(lost.state.models.current, 'fake-large');
		assert.deepEqual(lost.state.native, [], 'warming up a replacement keeps the original binding');
		assert.equal((await fresh.prompt({ text: 'auth' })).stopReason, 'error');
		assert.deepEqual(lost.state.native, [], 'a failed prompt leaves the original binding intact');
		await fresh.prompt({ text: 'next' });
		assert.deepEqual(lost.state.native, ['fake-session']);
		const reply = lost.persisted.findLast((message) => message.role === 'assistant' && message.content.some((part) => part.type === 'text' && part.text.startsWith('blocks=')));
		assert.match(reply.content.find((part) => part.type === 'text').text, /^blocks=2 /, 'the transcript travels ahead of the prompt');
	} finally { await fresh.dispose(); }
});

test('handoff rendering keeps the newest items within budget and reads bindings', () => {
	const entries = [
		{ type: 'custom', customType: AGENT_BINDING_CUSTOM_TYPE, data: { agentId: 'codex' } },
		{ type: 'custom', customType: HANDOFF_CUSTOM_TYPE, data: { direction: 'from', sessionPath: '/a.jsonl', fromAgent: 'Pi', toAgent: 'Codex', context: 'x' } },
		...Array.from({ length: 40 }, (_, index) => ({ type: 'message', message: { role: 'user', content: `question ${index} ${'z'.repeat(100)}` } })),
		{ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }, { type: 'toolCall', id: '1', name: 'bash', arguments: { command: 'npm   test' } }, { type: 'toolCall', id: '2', name: 'edit', arguments: { path: 'src/a.ts' } }] } },
		{ type: 'custom', customType: AGENT_BINDING_CUSTOM_TYPE, data: { agentId: 'codex', nativeSessionId: 'n1' } },
	];
	const text = renderHandoffContext(entries, 'Pi', 1200);
	assert.ok(text.length <= 1200);
	assert.match(text, /「Pi」/);
	assert.match(text, /较早内容已省略/);
	assert.match(text, /question 39/);
	assert.doesNotMatch(text, /question 0 /);
	assert.match(text, /- 命令：npm test/);
	assert.match(text, /- 改动文件：src\/a\.ts/);
	assert.deepEqual(readAgentBinding(entries), { agentId: 'codex', nativeSessionId: 'n1' });
	assert.equal(readIncomingHandoff(entries).fromAgent, 'Pi');
	assert.equal(hasConversation(entries), true);
	assert.equal(hasConversation(entries.slice(0, 2)), false);
	assert.equal(readAgentBinding([]), null);
	assert.match(renderHandoffContext([], 'Pi'), /没有可交接的内容/);
});

test('registry merges builtins with user edits, validates input and probes passively', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pi-agents-'));
	try {
		const file = join(root, 'desktop-agents.json');
		const registry = new AgentRegistry(file);
		assert.equal(registry.list().length, BUILTIN_AGENTS.length);
		assert.throws(() => registry.save({ displayName: 'x', command: '', args: [], enabled: true }), /字段无效/);
		assert.throws(() => registry.save({ id: 'pi', displayName: 'x', command: 'x', args: [], enabled: true }), /Pi/);
		const custom = registry.save({ displayName: 'My Agent', command: process.execPath, args: [FAKE_AGENT], enabled: true });
		assert.equal(custom.id, 'my-agent');
		registry.save({ id: 'codex', displayName: 'Codex', command: 'definitely-missing-acp-xyz', args: [], enabled: true });
		const reopened = new AgentRegistry(file);
		assert.equal(reopened.get('my-agent').command, process.execPath);
		const statuses = await reopened.statuses(true);
		assert.equal(statuses.find((agent) => agent.id === 'my-agent').readiness, 'ready');
		assert.equal(statuses.find((agent) => agent.id === 'codex').readiness, 'install');
		reopened.save({ id: 'my-agent', displayName: 'My Agent', command: process.execPath, args: [], enabled: false });
		assert.equal((await reopened.statuses()).find((agent) => agent.id === 'my-agent').readiness, 'disabled');
		reopened.remove('codex');
		assert.equal(reopened.get('codex').command, 'codex-acp', 'builtins reset to defaults');
		reopened.remove('my-agent');
		assert.equal(reopened.get('my-agent'), undefined);
		// Cross-process defaultAgentId refreshes desktop-agents.json so split panes follow adds/disables.
		const paneRegistry = new AgentRegistry(file);
		registry.save({ displayName: 'Pane Agent', command: process.execPath, args: [FAKE_AGENT], enabled: true });
		registry.preferences.rememberLastAgent('pane-agent');
		assert.equal(paneRegistry.defaultAgentId(), 'pane-agent', 'another host picks up a newly added remembered agent');
		registry.save({ id: 'pane-agent', displayName: 'Pane Agent', command: process.execPath, args: [FAKE_AGENT], enabled: false });
		assert.equal(paneRegistry.defaultAgentId(), 'pi', 'another host falls back to Pi once the agent is disabled');
		await writeFile(file, '{broken');
		assert.equal(new AgentRegistry(file).list().length, BUILTIN_AGENTS.length);
		assert.equal(resolveCommand(process.execPath), process.execPath);
		assert.equal(resolveCommand('definitely-missing-acp-xyz'), null);
	} finally {
		const path = resolve(root);
		assert.ok(path.startsWith(resolve(tmpdir()) + sep));
		await rm(path, { recursive: true, force: true });
	}
});

test('Windows npm shims receive cmd metacharacters intact, global and node_modules/.bin alike', { skip: process.platform !== 'win32' }, async () => {
	const root = await mkdtemp(join(tmpdir(), 'pi-acp-shim-'));
	try {
		const printer = join(root, 'print.js');
		await writeFile(printer, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
		// The body npm writes for global installs (%APPDATA%\npm\*.cmd).
		const body = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
			'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
			`endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "${printer}" %*`, ''].join('\r\n');
		const globalShim = join(root, 'npm', 'fake-agent.cmd');
		const binShim = join(root, 'project', 'node_modules', '.bin', 'fake-agent.cmd');
		for (const shim of [globalShim, binShim]) { await mkdir(join(shim, '..'), { recursive: true }); await writeFile(shim, body); }
		const args = ['plain', 'a&b', 'x|y', '100%', '%PATH%', 'caret^', 'quote"in', 'sp ace', '(paren)', '!bang!', '<lt>'];
		for (const shim of [globalShim, binShim]) {
			const output = await new Promise((resolve, reject) => {
				const child = spawnResolved(shim, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
				let out = '';
				child.stdout.on('data', (chunk) => { out += chunk; });
				child.once('error', reject);
				child.once('exit', () => resolve(out));
			});
			assert.deepEqual(JSON.parse(output || 'null'), args, shim);
		}
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});

test('a Windows Claude npm adapter falls back to the standalone executable after an update moves its own', { skip: process.platform !== 'win32' }, async (t) => {
	const temp = resolve(tmpdir());
	const root = await mkdtemp(join(temp, 'pi-claude-executable-'));
	t.after(async () => {
		assert.equal(dirname(root), temp);
		await rm(root, { recursive: true, force: true });
	});
	const shim = join(root, 'claude-agent-acp.cmd');
	const adapter = join(root, 'node_modules', '@agentclientprotocol', 'claude-agent-acp');
	const sdk = join(adapter, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
	const nativePackage = '@anthropic-ai/claude-agent-sdk-win32-' + process.arch;
	const bundled = join(adapter, 'node_modules', nativePackage, 'claude.exe');
	const standalone = join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
	await mkdir(sdk, { recursive: true });
	await mkdir(dirname(bundled), { recursive: true });
	await mkdir(dirname(standalone), { recursive: true });
	await writeFile(shim, 'node "%~dp0\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js" %*');
	await writeFile(join(adapter, 'package.json'), '{}');
	await writeFile(join(sdk, 'package.json'), JSON.stringify({ main: 'sdk.mjs', optionalDependencies: { [nativePackage]: '0.3.331' } }));
	await writeFile(join(sdk, 'sdk.mjs'), '');
	await writeFile(bundled, '');
	await writeFile(standalone, '');

	const env = { Path: root };
	assert.equal(withClaudeCodeExecutable(shim, env), env);
	await rm(bundled);
	assert.deepEqual(withClaudeCodeExecutable(shim, env), { ...env, CLAUDE_CODE_EXECUTABLE: standalone });
	const explicit = { ...env, claude_code_executable: 'chosen.exe' };
	assert.equal(withClaudeCodeExecutable(shim, explicit), explicit);
	await writeFile(bundled, '');
	assert.equal(withClaudeCodeExecutable(shim, env), env);
});

test('Claude ACP missing executable errors give recovery steps without leaking raw details', () => {
	const missing = new AcpRequestError({ code: -32603, message: 'Internal error', data: { details: 'Claude native binary not found for win32-x64. Private details.' } });
	assert.match(claudeExecutableError(missing)?.message, /安装独立的 Claude Code|重新安装 Claude ACP/);
	assert.doesNotMatch(claudeExecutableError(missing)?.message, /Private details/);
	assert.equal(claudeExecutableError(new AcpRequestError({ code: -32603, message: 'Internal error' })), null);
});

test('hidden Antigravity CLI background spawns suppress auto-update checks unless explicitly configured', () => {
	for (const path of ['agy', 'agy.exe', 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe', 'C:/Tools/agy.bat', 'AGY.CMD']) {
		assert.equal(isAntigravityExecutable(path, 'win32'), true, path);
	}
	for (const path of ['claude.exe', 'codex-acp.cmd', 'agy-helper.exe', 'C:\\Tools\\node.exe']) {
		assert.equal(isAntigravityExecutable(path, 'win32'), false, path);
	}
	assert.equal(isAntigravityExecutable('/usr/local/bin/agy', 'linux'), true);
	assert.equal(isAntigravityExecutable('agy', 'linux'), true);
	for (const path of ['/usr/local/bin/AGY', '/usr/local/bin/agy.exe', '/usr/bin/node']) {
		assert.equal(isAntigravityExecutable(path, 'linux'), false, path);
	}
	assert.deepEqual(withAntigravityNoAutoUpdate({ Path: 'x' }, 'win32'), { Path: 'x', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
	assert.deepEqual(withAntigravityNoAutoUpdate({ agy_cli_disable_auto_update: '' }, 'win32'), { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
	assert.deepEqual(withAntigravityNoAutoUpdate({ agy_cli_disable_auto_update: '   ' }, 'win32'), { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
	const explicitWin = { agy_cli_disable_auto_update: 'false' };
	assert.equal(withAntigravityNoAutoUpdate(explicitWin, 'win32'), explicitWin);
	const explicitPosix = { AGY_CLI_DISABLE_AUTO_UPDATE: 'false' };
	assert.equal(withAntigravityNoAutoUpdate(explicitPosix, 'linux'), explicitPosix);
	assert.deepEqual(withAntigravityNoAutoUpdate({ PATH: '/usr/bin', AGY_CLI_DISABLE_AUTO_UPDATE: '  ' }, 'linux'), { PATH: '/usr/bin', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
	// Windows env merge removes case-differing base keys so overrides win deterministically.
	assert.deepEqual(
		mergeProcessEnv({ agy_cli_disable_auto_update: 'true', Path: 'C:\\bin' }, { AGY_CLI_DISABLE_AUTO_UPDATE: 'false' }, 'win32'),
		{ Path: 'C:\\bin', AGY_CLI_DISABLE_AUTO_UPDATE: 'false' },
	);
	assert.deepEqual(
		mergeProcessEnv({ agy_cli_disable_auto_update: 'true' }, { AGY_CLI_DISABLE_AUTO_UPDATE: 'false' }, 'linux'),
		{ agy_cli_disable_auto_update: 'true', AGY_CLI_DISABLE_AUTO_UPDATE: 'false' },
	);
});

test('spawnResolved injects AGY_CLI_DISABLE_AUTO_UPDATE=true only for hidden Windows agy shims', { skip: process.platform !== 'win32' }, async () => {
	const root = await mkdtemp(join(tmpdir(), 'pi-agy-spawn-'));
	try {
		const printer = join(root, 'print-env.js');
		await writeFile(printer, 'process.stdout.write(JSON.stringify(process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null));');
		const agyShim = join(root, 'agy.cmd');
		const otherShim = join(root, 'other.cmd');
		const body = `@ECHO off\r\n"${process.execPath}" "${printer}"\r\n`;
		await writeFile(agyShim, body);
		await writeFile(otherShim, body);
		const run = (shim, options) => new Promise((resolve, reject) => {
			const child = spawnResolved(shim, [], { stdio: ['ignore', 'pipe', 'pipe'], ...options });
			let out = '';
			child.stdout.on('data', (chunk) => { out += chunk; });
			child.once('error', reject);
			child.once('exit', () => resolve(JSON.parse(out || 'null')));
		});
		const baseEnv = { ...process.env };
		for (const key of Object.keys(baseEnv)) if (key.toUpperCase() === 'AGY_CLI_DISABLE_AUTO_UPDATE') delete baseEnv[key];
		assert.equal(await run(agyShim, { env: baseEnv, windowsHide: true }), 'true');
		assert.equal(await run(agyShim, { env: { ...baseEnv, AGY_CLI_DISABLE_AUTO_UPDATE: 'false' }, windowsHide: true }), 'false');
		assert.equal(await run(otherShim, { env: baseEnv, windowsHide: true }), null);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});

function sessionFixture(t, sessions, overrides = {}) {
	let active;
	const writes = [], variants = [];
	const r = recorder({ onVariantModels: models => variants.push(models), ...overrides });
	t.mock.method(AcpConnection, 'start', hooks => {
		const session = sessions.shift();
		active = hooks;
		return {
			alive: true,
			async request(method, params) {
				if (method === 'initialize') return { protocolVersion: 1 };
				if (method === 'session/new') return session;
				if (method === 'session/set_model') { writes.push(params.modelId); return {}; }
				if (method === 'session/prompt') {
					hooks.onNotification('session/update', { sessionId: session.sessionId,
						update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } } });
					return { stopReason: 'end_turn' };
				}
				throw new Error('Unexpected method ' + method);
			},
			async close() {},
		};
	});
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks);
	t.after(() => conversation.dispose());
	return { ...r, conversation, writes, variants, disconnect: () => active.onExit({ expected: false, code: 1, stderr: '' }) };
}

test('ACP model metadata is cleared when a replacement session no longer advertises models', async t => {
	const r = sessionFixture(t, [
		{ sessionId: 'first', models: { availableModels: [{ modelId: 'old', name: 'Old' }], currentModelId: 'old' } },
		{ sessionId: 'replacement' },
	]);
	await r.conversation.prompt({ text: 'first' });
	r.disconnect();
	await r.conversation.prompt({ text: 'again' });
	assert.deepEqual(r.persisted.filter(item => item.role === 'assistant').map(item => item.model), ['old', 'Fake Agent']);
	assert.deepEqual(r.state.models, { models: [], current: null });
	assert.deepEqual(r.variants.at(-1), []);
});

test('ACP non-model config options leave the legacy model list usable for restoring the saved choice', async t => {
	const r = sessionFixture(t, [{
		sessionId: 'mixed',
		models: { currentModelId: 'first', availableModels: [{ modelId: 'first', name: 'One' }, { modelId: 'second', name: 'Two' }] },
		configOptions: [{ id: 'effort', name: 'Effort', type: 'select', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] }],
	}], { savedSettings: () => ({ model: 'second', options: {} }) });
	await r.conversation.prompt({ text: 'restore' });
	assert.deepEqual(r.writes, ['second']);
	assert.equal(r.state.models.current, 'second');
	assert.equal(r.state.options[0].id, 'effort');
	assert.equal(r.persisted.at(-1).model, 'second');
});

test('config options replace the flat model list: model menu, reasoning effort and other settings', async () => {
	const r = recorder();
	const conversation = new AcpConversation(fakeConfig({ FAKE_ACP_SETTINGS: 'options' }), process.cwd(), null, r.hooks);
	try {
		await conversation.warmup();
		// Grouped model values are flattened; the legacy `models` list is ignored.
		assert.deepEqual(r.state.models, { models: [{ id: 'fake-large', name: 'Fake Large', description: 'Most capable' }, { id: 'fake-small', name: 'Fake Small' }, { id: 'fake-old', name: 'Fake Old' }], current: 'fake-large' });
		assert.deepEqual(r.state.options.map((option) => [option.id, option.category, option.currentValue]), [['effort', 'thought_level', 'medium'], ['mode', 'mode', 'ask']], 'unsupported option types are skipped');
		await conversation.setConfigOption('effort', 'low');
		assert.equal(r.state.options.find((option) => option.id === 'effort').currentValue, 'low');
		// Model changes go through the model option; the agent's echo refreshes the rest.
		await conversation.setModel('fake-small');
		assert.equal(r.state.models.current, 'fake-small');
		await conversation.setModel('fake-large');
		assert.equal(r.state.models.current, 'fake-large');
		assert.equal(r.state.options.find((option) => option.id === 'effort').currentValue, 'high', 'a config_option_update from the agent is applied');
		await assert.rejects(conversation.setConfigOption('nope', 'x'), /Unknown option/);
	} finally {
		await conversation.dispose();
	}
});

test('an agent with only the older modes list gets a mode option backed by session/set_mode', async () => {
	const r = recorder();
	const conversation = new AcpConversation(fakeConfig({ FAKE_ACP_SETTINGS: 'modes' }), process.cwd(), null, r.hooks);
	try {
		await conversation.warmup();
		assert.equal(r.state.models.models.length, 2, 'the plain model list still works');
		assert.deepEqual(r.state.options, [{ id: LEGACY_MODE_OPTION, name: 'Mode', category: 'mode', currentValue: 'ask', values: [{ value: 'ask', name: 'Ask' }, { value: 'auto', name: 'Auto', description: 'No questions' }] }]);
		await conversation.setConfigOption(LEGACY_MODE_OPTION, 'auto');
		assert.equal(r.state.options[0].currentValue, 'auto');
	} finally {
		await conversation.dispose();
	}
});

test('config option parsing is bounded and skips unusable entries', () => {
	assert.equal(parseConfigOption(null), null);
	assert.equal(parseConfigOption({ id: 'x', type: 'boolean', currentValue: true, options: [] }), null);
	assert.equal(parseConfigOption({ id: 'x', type: 'select', currentValue: 'a', options: [] }), null, 'an option without values is dropped');
	const parsed = parseConfigOption({ id: 'x', name: 'X', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'A' }, { value: 'a', name: 'dup' }, { value: '' }, { group: 'g', name: 'G', options: [{ value: 'b' }] }] });
	assert.deepEqual(parsed, { id: 'x', name: 'X', category: null, currentValue: 'a', values: [{ value: 'a', name: 'A' }, { value: 'b', name: 'b' }] });
});

test('tool commands are read whatever the agent calls the field', () => {
	assert.equal(toolCommand({ command: 'npm test' }), 'npm test');
	assert.equal(toolCommand({ command: ['git', 'status'] }), 'git status');
	assert.equal(toolCommand({ CommandLine: 'node --version', WaitMsBeforeAsync: 5000 }), 'node --version', 'Antigravity');
	assert.equal(toolCommand({ command: 3 }), undefined);
	assert.equal(toolCommand(null), undefined);
	const assembler = new AcpTurnAssembler({ cwd: process.cwd(), provider: 'acp:x', model: 'x' });
	const out = assembler.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'node --version', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'node --version' } });
	assert.equal(out.events.find((event) => event.type === 'tool_execution_start').args.command, 'node --version');
});

test('agy is found in its install folder when the PATH predates the install', { skip: process.platform !== 'win32' }, async () => {
	const root = await mkdtemp(join(tmpdir(), 'pi-agy-path-'));
	try {
		await mkdir(join(root, 'agy', 'bin'), { recursive: true });
		await writeFile(join(root, 'agy', 'bin', 'agy.exe'), '');
		const env = { LOCALAPPDATA: root, PATH: join(root, 'empty'), PATHEXT: '.EXE;.CMD' };
		assert.equal(resolveCommand('agy', env), null, 'not on the PATH this process started with');
		// Folders from the machine's stored PATH may come first (another real agy), so check the folder is searched.
		const searched = withAgentSearchPath(env).PATH.split(';');
		assert.ok(searched.includes(join(root, 'agy', 'bin')));
		assert.match(resolveCommand('agy', withAgentSearchPath(env)) ?? '', /[\\/]agy[\\/]bin[\\/]agy\.exe$/i);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('saved agent settings: the latest record wins and its content is bounded', () => {
	const entry = (data) => ({ type: 'custom', customType: AGENT_SETTINGS_CUSTOM_TYPE, data });
	assert.equal(readAgentSettings([]), null);
	assert.deepEqual(readAgentSettings([entry({ model: 'a', options: { effort: 'low' } }), entry({ model: 'b', options: { effort: 'high', mode: 'auto' } })]), { model: 'b', options: { effort: 'high', mode: 'auto' } });
	assert.deepEqual(readAgentSettings([entry({ model: 7, options: { ok: 'x', bad: 3, ['k'.repeat(600)]: 'y' } })]), { options: { ok: 'x' } });
	assert.deepEqual(readAgentSettings([entry({ options: Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`o${index}`, 'v'])) })]).options.o19, 'v');
	assert.equal(Object.keys(readAgentSettings([entry({ options: Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`o${index}`, 'v'])) })]).options).length, 20);
});

test('saved agent settings follow agent changes but survive native session updates', () => {
	const binding = (agentId, nativeSessionId) => ({ type: 'custom', customType: AGENT_BINDING_CUSTOM_TYPE, data: { agentId, nativeSessionId } });
	const choice = { model: 'model-a', options: { effort: 'low', mode: 'auto' } };
	const entries = [binding('agent-a'), { type: 'custom', customType: AGENT_SETTINGS_CUSTOM_TYPE, data: choice }];
	assert.deepEqual(readAgentSettings([...entries, binding('agent-a', 'native-a')]), choice, 'resuming the same agent keeps its choices');
	assert.equal(readAgentSettings([...entries, binding('agent-b')]), null, 'a different agent does not inherit model or permissions');
	assert.equal(readAgentSettings([...entries, binding('pi'), binding('agent-a')]), null, 'switching back starts from that agent\'s defaults');
	const next = { model: 'model-b', options: { effort: 'high' } };
	assert.deepEqual(readAgentSettings([...entries, binding('agent-b'), { type: 'custom', customType: AGENT_SETTINGS_CUSTOM_TYPE, data: next }, binding('agent-b', 'native-b')]), next);
});

test('steering: input sent mid-turn splits the transcript and the newer turn reports the outcome', async () => {
	const r = recorder();
	const conversation = new AcpConversation({ ...fakeConfig({ FAKE_ACP_STEER: '1' }), steer: true }, process.cwd(), null, r.hooks);
	const text = (message) => typeof message.content === 'string' ? message.content : message.content.map((part) => part.text ?? part.thinking ?? '').join('');
	try {
		assert.equal(conversation.canSteer, false, 'nothing is running yet');
		const first = conversation.prompt({ text: 'slow please' });
		// Steering is possible once the prompt is sent; the text to split off arrives later.
		await until(() => conversation.canSteer && r.events.some((event) => event.assistantMessageEvent?.delta === 'working'), 'the first prompt has answered');
		const started = [];
		const second = conversation.steer({ text: 'go instead', onStarted: () => started.push('go') });
		assert.deepEqual(started, ['go'], 'the steered message is in the transcript at once');
		assert.deepEqual(await first, { stopReason: 'end_turn', superseded: true });
		assert.equal((await second).stopReason, 'end_turn');
		assert.equal(conversation.busy, false);
		assert.deepEqual(r.persisted.filter((message) => message.role !== 'toolResult').map((message) => [message.role, text(message), message.stopReason ?? null]), [
			['user', 'slow please', null],
			['assistant', 'working', 'stop'],
			['user', 'go instead', null],
			['assistant', 'Considering the requestblocks=1 Hello', 'toolUse'],
			['assistant', 'Done.', 'stop'],
		]);

		// Cancelling a steered turn ends it like any other.
		const slow = conversation.prompt({ text: 'slow please' });
		await until(() => conversation.canSteer, 'slow turn running');
		const slowAgain = conversation.steer({ text: 'slow again' });
		await until(() => conversation.canSteer && r.persisted.at(-1)?.role === 'user', 'steered slow turn running');
		conversation.cancel();
		assert.equal((await slow).superseded, true);
		assert.equal((await slowAgain).stopReason, 'cancelled');
		assert.equal(r.persisted.at(-1).stopReason, 'aborted');
		assert.equal((await conversation.prompt({ text: 'go' })).stopReason, 'end_turn', 'the next turn runs normally');
	} finally {
		await conversation.dispose();
	}
});

test('agents without steer support never steer: input queues behind the running turn', async () => {
	const r = recorder();
	const conversation = new AcpConversation(fakeConfig(), process.cwd(), null, r.hooks);
	try {
		const slow = conversation.prompt({ text: 'slow please' });
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(conversation.canSteer, false);
		const queued = conversation.steer({ text: 'go' });
		conversation.cancel();
		assert.equal((await slow).stopReason, 'cancelled');
		assert.equal((await queued).stopReason, 'cancelled');
	} finally {
		await conversation.dispose();
	}
});

test('new sessions keep the agent\'s own default mode, even when it offers "accept edits"; a saved choice wins', async () => {
	for (const settings of ['options', 'modes']) {
		const modeOf = (r) => r.state.options.find((option) => option.category === 'mode')?.currentValue;
		for (const start of ['ask', 'auto']) {
			const fresh = recorder();
			const conversation = new AcpConversation(fakeConfig({ FAKE_ACP_SETTINGS: settings, FAKE_ACP_ACCEPT_EDITS: '1', FAKE_ACP_START_MODE: start }), process.cwd(), null, fresh.hooks);
			try {
				await conversation.warmup();
				assert.equal(modeOf(fresh), start, `${settings}: the agent's default ${start} is kept`);
			} finally {
				await conversation.dispose();
			}
		}
		const chosen = recorder({ savedSettings: () => ({ options: { [settings === 'options' ? 'mode' : LEGACY_MODE_OPTION]: 'acceptEdits' } }) });
		const again = new AcpConversation(fakeConfig({ FAKE_ACP_SETTINGS: settings, FAKE_ACP_ACCEPT_EDITS: '1' }), process.cwd(), null, chosen.hooks);
		try {
			await again.warmup();
			assert.equal(modeOf(chosen), 'acceptEdits', `${settings}: the user's choice is kept`);
		} finally {
			await again.dispose();
		}
	}
});
