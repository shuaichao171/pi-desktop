// Minimal ACP agent for tests: newline-delimited JSON-RPC on stdio.
// Behavior is driven by the prompt text:
//   "slow"   waits for session/cancel and ends the turn as cancelled
//   "auth"   fails with the ACP auth-required error
//   "crash"  exits the process mid-turn
//   "question" asks an ACP form question ("withdraw question" cancels the request)
//   "mcp tool" asks to approve an MCP tool call with a form, like Codex
//   "wake later" ends the turn, then works on its own with no prompt open, like Claude Code
//            after a background command ends: thinks, runs a tool, replies, and never says
//            the work ended ("ask": the tool needs permission; "hang": the tool never ends
//            until session/cancel, then its result and more text still arrive, like the
//            output of stopped work; "crash": the process exits mid-work; "only ask": the
//            work is a single permission question for a tool it never announces)
//   other    thinks, replies, runs one tool behind a permission request
//            ("always-only": the request offers no allow_once option;
//             "exit plan": the tool leaves plan mode, kind `switch_mode`)
// FAKE_ACP_STEER=1: a prompt sent while "slow" runs ends that turn (end_turn) and is
// handled next, like Antigravity.
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const loadSupported = process.env.FAKE_ACP_LOAD === '1';
const steerSupported = process.env.FAKE_ACP_STEER === '1';
const antigravityCommands = process.env.FAKE_ACP_AGY_COMMANDS === '1';
const uniqueSessions = process.env.FAKE_ACP_UNIQUE_SESSIONS === '1';
let sessionCounter = 0;
let cwd = process.cwd();
const codexVersion = process.env.FAKE_ACP_CODEX_VERSION;
// FAKE_ACP_ACCEPT_EDITS=1: the mode lists also offer an "accept edits" mode.
const acceptEdits = process.env.FAKE_ACP_ACCEPT_EDITS === '1' ? [{ value: 'acceptEdits', name: 'Accept edits' }] : [];
// FAKE_ACP_SETTINGS=options: config options (grouped model values, reasoning effort, mode);
// FAKE_ACP_SETTINGS=modes: only the older `modes` list;
// FAKE_ACP_SETTINGS=antigravity-orchestrator: mimics agy acp with Orchestrator models + variants.
const settings = process.env.FAKE_ACP_SETTINGS ?? '';
// Optional speed option, including adapters whose id contains "mode".
const speedOptionId = process.env.FAKE_ACP_SPEED_OPTION;
const bootExecutor = process.env.FAKE_ACP_ORCHESTRATOR_FILE
	? JSON.parse(readFileSync(process.env.FAKE_ACP_ORCHESTRATOR_FILE, 'utf8')).orchestrator.executor : null;
// FAKE_ACP_START_MODE: the mode a new session starts in (default `ask`).
const option = {
	model: settings === 'antigravity-orchestrator' ? 'gemini-4-neon' : 'fake-large',
	effort: settings === 'antigravity-orchestrator' ? 'high' : 'medium',
	mode: process.env.FAKE_ACP_START_MODE || 'ask',
	...(speedOptionId ? { [speedOptionId]: 'off' } : {}),
};
const unversionedAgy = process.env.FAKE_ACP_AGY_UNVERSIONED === '1';
const agyName = (name) => unversionedAgy ? name.replace(/^Gemini 4 /, 'Gemini ') : name;
const agyVariantModels = [
	{ modelId: 'gemini-4-neon-low', name: agyName('Gemini 4 Neon (Low)') },
	{ modelId: 'gemini-4-neon-medium', name: agyName('Gemini 4 Neon (Medium)') },
	{ modelId: 'gemini-4-neon-high', name: agyName('Gemini 4 Neon (High)') },
	{ modelId: 'gemini-4-neon-xhigh', name: agyName('Gemini 4 Neon (XHigh)') },
	{ modelId: 'gemini-4-carbon-low', name: agyName('Gemini 4 Carbon (Low)') },
	{ modelId: 'gemini-4-carbon-medium', name: agyName('Gemini 4 Carbon (Medium)') },
	{ modelId: 'gemini-4-carbon-high', name: agyName('Gemini 4 Carbon (High)') },
	{ modelId: 'gemini-4-argon-low', name: agyName('Gemini 4 Argon (Low)') },
	{ modelId: 'gemini-4-argon-high', name: agyName('Gemini 4 Argon (High)') },
	{ modelId: 'gemini-4-hydrogen-low', name: agyName('Gemini 4 Hydrogen (Low)') },
	{ modelId: 'gemini-4-hydrogen-medium', name: agyName('Gemini 4 Hydrogen (Medium)') },
	{ modelId: 'gemini-4-hydrogen-high', name: agyName('Gemini 4 Hydrogen (High)') },
	{ modelId: 'gemini-4-hydrogen-xhigh', name: agyName('Gemini 4 Hydrogen (XHigh)') },
	{ modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
	{ modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
	{ modelId: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
	{ modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
	{ modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
];
const configOptions = () => settings === 'antigravity-orchestrator' ? [
	{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: option.model, options: [
		{ value: 'gemini-4-neon', name: agyName('Gemini 4 Neon') },
		{ value: 'gemini-4-carbon', name: agyName('Gemini 4 Carbon') },
		{ value: 'gemini-4-hydrogen', name: agyName('Gemini 4 Hydrogen') },
		{ value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
		{ value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
		{ value: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
	] },
	...(/^gemini-pro-orchestrator(?:-|$)/.test(option.model) ? [] : [
		{ id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: option.effort, options: [
			{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' },
		] },
	]),
	{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: option.mode, options: [{ value: 'default', name: 'Default' }, { value: 'accept-edits', name: 'Accept edits' }] },
] : [
	{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: option.model, options: [
		{ group: 'current', name: 'Current', options: [{ value: 'fake-large', name: 'Fake Large', description: 'Most capable' }, { value: 'fake-small', name: 'Fake Small' }] },
		{ group: 'legacy', name: 'Legacy', options: [{ value: 'fake-old', name: 'Fake Old' }] },
	] },
	{ id: 'effort', name: 'Reasoning effort', category: 'thought_level', type: 'select', currentValue: option.effort, options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High', description: 'Deeper reasoning' }] },
	{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: option.mode, options: [{ value: 'ask', name: 'Ask' }, ...acceptEdits, { value: 'auto', name: 'Auto' }] },
	{ id: 'toggle', name: 'Unsupported toggle', type: 'boolean', currentValue: true },
	...(speedOptionId ? [{ id: speedOptionId, name: 'Fast mode', category: 'speed', type: 'select', currentValue: option[speedOptionId], options: [{ value: 'off', name: 'Off' }, { value: 'on', name: 'On' }] }] : []),
];
const sessionSettings = () => ({
	models: settings === 'antigravity-orchestrator'
		? { currentModelId: 'gemini-4-neon-high', availableModels: agyVariantModels }
		: { currentModelId: option.model, availableModels: [{ modelId: 'fake-large', name: 'Fake Large' }, { modelId: 'fake-small', name: 'Fake Small' }] },
	...(settings === 'options' || settings === 'antigravity-orchestrator' ? { configOptions: configOptions() } : {}),
	...(settings === 'modes' ? { modes: { currentModeId: option.mode, availableModes: [{ id: 'ask', name: 'Ask' }, ...acceptEdits.map((mode) => ({ id: mode.value, name: mode.name })), { id: 'auto', name: 'Auto', description: 'No questions' }] } } : {}),
});
let nextId = 1000;
const waiting = new Map();
let cancelled = null;
let autonomousStop = null;
let formSupported = false;

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const update = (sessionId, value) => send({ method: 'session/update', params: { sessionId, update: value } });
const ask = (method, params, withdraw = false) => new Promise((resolve) => {
	const id = nextId++;
	waiting.set(id, resolve);
	send({ id, method, params });
	if (withdraw) send({ method: '$/cancel_request', params: { requestId: id } });
});

/** Work started with no prompt open; nothing tells the client when it ends. */
async function autonomous(sessionId, mode) {
	const toolCall = { toolCallId: 'bg-check', title: 'Read build log', kind: 'execute', rawInput: { command: 'cat build.log' } };
	const options = [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }];
	if (mode === 'only ask') { await ask('session/request_permission', { sessionId, toolCall, options }); return; }
	update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'The background build finished' } });
	update(sessionId, { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' });
	if (mode === 'crash') process.exit(4);
	if (mode === 'hang') {
		await new Promise((resolve) => { autonomousStop = resolve; });
		update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'bg-check', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'late result' } }] });
		update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late text' } });
		return;
	}
	let allowed = true;
	if (mode === 'ask') {
		const answer = await ask('session/request_permission', { sessionId, toolCall, options });
		allowed = answer?.outcome?.outcome === 'selected' && answer.outcome.optionId === 'yes';
	}
	update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'bg-check', status: allowed ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: allowed ? 'build ok' : 'denied' } }] });
	update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? 'Background build ' : 'Could not ' } });
	update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? 'passed.' : 'read the log.' } });
}

async function prompt(id, params) {
	const { sessionId, prompt: blocks } = params;
	// Keywords come from the user's own text (the last block); earlier blocks carry context.
	const text = blocks.filter((block) => block.type === 'text').at(-1)?.text ?? '';
	if (text === 'wake in same write') {
		const chunk = (text) => ({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
		const frames = [chunk('Prompt reply.'), { id, result: { stopReason: 'end_turn' } }, chunk('Detached reply.')];
		process.stdout.write(frames.map((frame) => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n').join(''));
		return;
	}
	if (text.includes('wake later')) {
		update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started in background.' } });
		send({ id, result: { stopReason: 'end_turn' } });
		const mode = ['only ask', 'ask', 'hang', 'crash'].find((word) => text.includes(word));
		setTimeout(() => { void autonomous(sessionId, mode); }, 150);
		return;
	}
	if (text === 'report boot executor') {
		update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: bootExecutor ?? 'default' } });
		send({ id, result: { stopReason: 'end_turn' } });
		return;
	}
	if (text.startsWith('echo branch:')) {
		const prefix = blocks.length > 1 ? blocks.slice(0, -1).map((block) => block.text ?? '').join('\n') : '';
		update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `session=${sessionId} blocks=${blocks.length} prefix=${prefix} text=${text}` } });
		send({ id, result: { stopReason: 'end_turn' } });
		return;
	}
	if (text.includes('auth')) { send({ id, error: { code: -32000, message: 'Authentication required' } }); return; }
	if (text.includes('crash')) { process.exit(3); }
	if (text.endsWith('question')) {
		if (!formSupported) { send({ id, error: { code: -32601, message: 'Form capability missing' } }); return; }
		const async = text === 'async question';
		const answer = ask('elicitation/create', {
			sessionId, mode: 'form', message: 'Choose a release target.',
			requestedSchema: { type: 'object', title: 'Release options', properties: {
				target: { type: 'string', title: 'Environment', oneOf: [{ const: 'stage', title: 'Staging', description: 'Test first' }, { const: 'prod', title: 'Production' }] },
				checks: { type: 'array', items: { anyOf: [{ const: 'unit', title: 'Unit tests' }, { const: 'build', title: 'Build' }] } },
				note: { type: 'string', title: 'Additional answer or note' },
			}, ...(async ? {} : { required: ['target'] }) },
			...(async ? { _meta: { codex: { delivery: 'async' } } } : {}),
		}, text === 'withdraw question');
		if (async) send({ id, result: { stopReason: 'end_turn' } });
		const reply = await answer;
		if (async) {
			update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: reply?.content?.target ?? 'cancelled', description: 'Async answer received' }] });
		} else {
			update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(reply) } });
			send({ id, result: { stopReason: 'end_turn' } });
		}
		return;
	}
	if (text.includes('mcp tool')) {
		const reply = await ask('elicitation/create', {
			sessionId, mode: 'form', message: 'Allow the docs server to run search?',
			requestedSchema: { type: 'object', properties: { decision: { type: 'string', oneOf: [{ const: 'once', title: 'Allow' }, { const: 'never', title: 'Deny' }] } }, required: ['decision'] },
			_meta: { codex_approval_kind: 'mcp_tool_call' },
		});
		update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `MCP: ${JSON.stringify(reply)}` } });
		send({ id, result: { stopReason: 'end_turn' } });
		return;
	}
	if (text.includes('slow')) {
		update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } });
		const stopReason = await new Promise((resolve) => { cancelled = resolve; });
		send({ id, result: { stopReason } });
		if (text === 'slow child receipts') setTimeout(() => {
			for (const name of ['latewords', 'qvoice', 'mixcheck']) {
				const toolCallId = 'subagent-completed-' + name;
				const rawInput = { agentThreadId: name, agentPath: '/root/' + name, activityKind: 'completed' };
				const start = { sessionUpdate: 'tool_call', toolCallId, title: 'Complete subagent ' + name, kind: 'other', rawInput };
				if (name === 'qvoice') {
					update(sessionId, { ...start, status: 'in_progress' });
					update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawInput });
				} else update(sessionId, { ...start, status: 'completed' });
			}
			// Protocol barrier after all three receipts, independent of machine speed.
			update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'receipts-arrived' }] });
		}, 3050);
		return;
	}
	update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Considering ' } });
	update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'the request' } });
	update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `blocks=${blocks.length} ` } });
	update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } });
	update(sessionId, { sessionUpdate: 'plan', entries: [{ content: 'Run tests', status: 'in_progress', priority: 'high' }] });
	const toolCall = { toolCallId: 'call-1', title: 'Run tests', kind: text.includes('exit plan') ? 'switch_mode' : 'execute', rawInput: antigravityCommands ? {
		CommandLine: text.includes('different-command') ? 'npm test -- --watch' : 'npm test',
		Cwd: text.includes('different-directory') ? join(cwd, 'subdirectory') : text.includes('outside-directory') ? join(cwd, '..') : cwd,
		WaitMsBeforeAsync: 5000,
	} : { command: 'npm test' } };
	update(sessionId, { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' });
	const answer = await ask('session/request_permission', {
		sessionId,
		toolCall: antigravityCommands ? { toolCallId: toolCall.toolCallId } : toolCall,
		options: [
			...(text.includes('always-only') ? [] : [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }]),
			{ optionId: 'always', name: 'Always allow', kind: 'allow_always' },
			...(antigravityCommands || text.includes('always-only') ? [{ optionId: 'persist', name: 'Persist to settings', kind: 'allow_always' }] : []),
			{ optionId: 'no', name: 'Reject', kind: 'reject_once' },
		],
	});
	const allowed = answer?.outcome?.outcome === 'selected' && answer.outcome.optionId !== 'no';
	update(sessionId, allowed
		? { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: text.includes('always-only') ? `Selected: ${answer.outcome.optionId}` : 'all tests passed' } }] }
		: { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'rejected by user' } }] });
	update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: antigravityCommands ? `Selected: ${answer?.outcome?.optionId ?? 'cancelled'}` : allowed ? 'Done.' : 'Skipped.' } });
	send({ id, result: { stopReason: 'end_turn' } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
	if (!line.trim()) return;
	const message = JSON.parse(line);
	if (message.id !== undefined && !message.method) { waiting.get(message.id)?.(message.result); waiting.delete(message.id); return; }
	switch (message.method) {
		case 'initialize':
			formSupported = message.params.clientCapabilities?.elicitation?.form != null;
			send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: loadSupported, promptCapabilities: { image: false } }, authMethods: [{ id: 'login', name: 'fake login' }],
				...(codexVersion ? { agentInfo: { name: '@agentclientprotocol/codex-acp', version: codexVersion }, _meta: { steering: { supported: true } } } : {}),
			} });
			return;
		case 'session/new': {
			cwd = message.params.cwd;
			const sessionId = uniqueSessions ? `fake-session-${process.pid}-${++sessionCounter}` : 'fake-session';
			send({ id: message.id, result: { sessionId, ...sessionSettings() } });
			update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review', description: 'Review changes', input: { hint: 'scope' } }] });
			return;
		}
		case 'session/load':
			update(message.params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'replayed' } });
			update(message.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed answer' } });
			// Like real agents, a loaded session starts again from the default settings.
			send({ id: message.id, result: settings ? sessionSettings() : {} });
			return;
		case 'session/set_model':
			send({ id: message.id, result: {} });
			return;
		case 'session/set_config_option': {
			const { configId, value } = message.params;
			if (!(configId in option)) { send({ id: message.id, error: { code: -32602, message: `Unknown option ${configId}` } }); return; }
			option[configId] = value;
			// Choosing the large model raises the effort, announced as an update.
			if (configId === 'model' && value === 'fake-large') {
				option.effort = 'high';
				update(message.params.sessionId, { sessionUpdate: 'config_option_update', configOptions: configOptions() });
			}
			send({ id: message.id, result: { configOptions: configOptions() } });
			return;
		}
		case 'session/set_mode':
			send({ id: message.id, result: {} });
			update(message.params.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: message.params.modeId });
			return;
		case 'session/prompt':
			if (steerSupported && cancelled) { const running = cancelled; cancelled = null; running('end_turn'); }
			void prompt(message.id, message.params);
			return;
		case '_session/steering': {
			const { params, id } = message;
			if (!codexVersion || params._meta?.steering?.idleBehavior !== 'promptRequired') {
				send({ id, error: { code: -32602, message: 'Expected the Codex steering request' } });
				return;
			}
			const text = params.prompt.at(-1).text;
			if (text === 'silent steer') {
				update(params.sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'steer-received' }] });
				return; // Leave steering unanswered even after the original prompt stops.
			}
			if (text === 'reject steer') { send({ id, result: { outcome: 'failed' } }); return; }
			if (!cancelled) {
				send({ id, result: { outcome: 'promptRequired', reason: 'noRunningTurn' } });
				update(params.sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'steer-waiting' }] });
				return;
			}
			send({ id, result: { outcome: 'injected' } });
			update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Steered: ${text}` } });
			const running = cancelled;
			cancelled = null;
			running('end_turn');
			return;
		}
		case 'session/cancel':
			cancelled?.('cancelled');
			cancelled = null;
			autonomousStop?.();
			autonomousStop = null;
			return;
		default:
			if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
	}
});
