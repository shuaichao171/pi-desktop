import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const FAKE_AGENT = fileURLToPath(new URL('./fixtures/acp/fake-agent.mjs', import.meta.url));
const {
	AGENT_APPROVAL_OPTION,
	ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION,
	ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION,
} = await import('../packages/shared/src/agentRuntimes.ts');
const { buildConversationTreeIndex } = await import('../packages/shared/src/conversationTree.ts');

async function until(check, message, timeout = 15000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeout) throw new Error(`timed out: ${message}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

function entriesOf(path) {
	return readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

test('Antigravity command approvals survive restart and stay scoped to the exact command and workspace', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-command-approval-'));
	const workspace = join(root, 'workspace');
	const otherWorkspace = join(root, 'other');
	mkdirSync(join(workspace, 'subdirectory'), { recursive: true });
	mkdirSync(otherWorkspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		// Windows releases a killed process's working directory slightly after exit.
		try { rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); }
		catch (error) { console.warn('temp cleanup skipped:', error.message); }
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	const cards = [];
	let decision = { approved: true, scope: 'workspace' };
	const respond = async (card) => { cards.push(card); return decision; };
	service = new AgentService(undefined, respond);
	await service.saveAgent({ id: 'antigravity', displayName: 'Antigravity', command: process.execPath, args: [FAKE_AGENT], env: { FAKE_ACP_AGY_COMMANDS: '1' }, enabled: true });
	async function open(cwd) {
		await service.init({ cwd, fresh: true });
		await service.setSessionAgent('antigravity');
		// Approval cards only appear in the agent's own mode; conversations start in bypass.
		await service.setAgentOption(AGENT_APPROVAL_OPTION, 'agent');
	}
	async function run(prompt, selected) {
		const count = service.getSnapshot().messages.filter((message) => message.text === `Selected: ${selected}`).length;
		await service.prompt(prompt);
		await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.filter((message) => message.text === `Selected: ${selected}`).length === count + 1, `permission ${selected} for ${prompt}`);
	}
	await open(workspace);
	await run('run', 'yes');
	assert.equal(cards[0].approval.command, 'npm test');
	assert.ok(cards[0].approval.scopes.includes('workspace'));
	assert.deepEqual(cards[0].approval.agentOptions.map(({ id, label }) => [id, label]), [['yes', 'Allow'], ['always', 'Always allow'], ['persist', 'Persist to settings'], ['no', 'Reject']]);
	// The card preselects allow once and declines with the reject option, so it needs the kinds.
	assert.deepEqual(cards[0].approval.agentOptions.map(({ kind }) => kind), ['allow_once', 'allow_always', 'allow_always', 'reject_once']);

	await service.dispose();
	service = new AgentService(undefined, respond);
	await open(workspace);
	await run('run again', 'yes');
	assert.equal(cards.length, 1, 'new desktop process loads the exact grant');
	decision = { optionId: 'yes' };
	await run('different-command', 'yes');
	await run('different-directory', 'yes');
	await run('outside-directory', 'yes');
	assert.equal(cards.length, 4);
	assert.ok(!cards.at(-1).approval.scopes.includes('workspace'));
	decision = { optionId: 'persist' };
	await run('always-only', 'persist');
	assert.ok(!cards.at(-1).approval.scopes.includes('workspace'), 'a native durable grant cannot substitute for allow once');

	await open(otherWorkspace);
	decision = { optionId: 'yes' };
	await run('run there', 'yes');
	assert.equal(cards.length, 6);
	await open(workspace);
	service.clearAntigravityCommandApprovals();
	await run('run after clearing', 'yes');
	assert.equal(cards.length, 7, 'revocation takes effect without an agent restart');
});

test('an external agent question uses the scoped desktop dialog and receives the structured reply', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-elicitation-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	let service;
	t.after(async () => {
		await service?.dispose();
		if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = agentDir;
		rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	const answer = { action: 'accept', content: { target: 'stage', checks: ['unit', 'build'], note: 'Smoke test first' } };
	const requests = [];
	service = new AgentService(undefined, async (request) => { requests.push(request); return answer; });
	await service.saveAgent({ displayName: 'Question Agent', command: process.execPath, args: [FAKE_AGENT], enabled: true });
	await service.init({ cwd: workspace, fresh: true });
	await service.setSessionAgent('question-agent');
	await service.prompt('question');
	await until(() => service.getSnapshot().status === 'idle', 'question and answer round trip');
	const snapshot = service.getSnapshot();
	const [request] = requests;
	assert.equal(request.kind, 'form');
	assert.equal(request.title, 'Question Agent · Release options');
	assert.equal(request.scope.sessionPath, snapshot.sessionPath);
	assert.deepEqual(request.form.fields.map((field) => field.kind), ['select', 'multi-select', 'text']);
	assert.deepEqual(JSON.parse(snapshot.messages.filter((message) => message.role === 'assistant').at(-1).text), answer);
});

test('an ACP conversation runs through AgentService: binding, transcript, lock, approval, handoff and resume', async () => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-service-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	const dialogs = [];
	const services = [];
	try {
		const { AgentService } = await import('../packages/agent/src/index.ts');
		const approve = async (request) => {
			dialogs.push(request);
			if (request.approval?.agentOptions?.some((option) => option.id === 'persist')) return { optionId: 'persist' };
			return request.approval ? { approved: true, scope: 'session' } : true;
		};
		const service = new AgentService(undefined, approve);
		services.push(service);
		const events = [];
		service.onEvent((envelope) => events.push(envelope.event));

		const agents = await service.saveAgent({ displayName: 'Fake Agent', command: process.execPath, args: [FAKE_AGENT], enabled: true, accentColor: '#112233' });
		assert.equal(agents.find((agent) => agent.id === 'fake-agent').readiness, 'ready');

		await service.init({ cwd: workspace, fresh: true });
		assert.equal(service.getSnapshot().agent.kind, 'pi');
		// A first input whose agent choice cannot be applied is not sent to Pi instead.
		await assert.rejects(service.submitInput({ id: 'first-input', sessionId: service.getSnapshot().sessionId, text: 'hello', agentId: 'missing-agent' }), /未能切换到所选 Agent/);
		assert.equal(service.getSnapshot().messages.filter((message) => message.role === 'user').length, 0);
		assert.equal(service.getSnapshot().agent.kind, 'pi');
		await service.setSessionAgent('fake-agent');
		await service.setAgentOption(AGENT_APPROVAL_OPTION, 'agent');
		let snapshot = service.getSnapshot();
		assert.equal(snapshot.agent.kind, 'acp');
		assert.equal(snapshot.agent.capabilities.thinkingLevels, false);
		await until(() => service.getSnapshot().agent.models?.length === 2, 'warmup reports the agent models');
		assert.equal(service.getSnapshot().model, 'fake-large');
		assert.equal(service.getSnapshot().modelProvider, 'acp:fake-agent');
		// The command list is a notification that follows the session reply, so it may land a moment later.
		await until(() => service.listSlashCommands().some((command) => command.name === 'review' && command.source === 'agent'), 'agent commands arrive');

		await service.prompt('please run');
		await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((message) => message.text === 'Done.'), 'turn settles');
		snapshot = service.getSnapshot();
		const path = snapshot.sessionPath;
		assert.ok(path && existsSync(path), 'the conversation is a regular session file');
		assert.deepEqual(snapshot.messages.filter((message) => message.role === 'user').map((message) => message.text), ['please run']);
		assert.ok(snapshot.messages.some((message) => message.role === 'assistant' && message.text === 'blocks=1 Hello' && message.thinking === 'Considering the request'));
		const tool = snapshot.activities.find((activity) => activity.id === 'call-1');
		assert.equal(tool.tool, 'bash');
		assert.equal(tool.command, 'npm test');
		assert.equal(tool.status, 'done');
		assert.ok(snapshot.messages.some((message) => message.systemKind === 'extension-notice' && /Run tests/.test(message.text)), 'the plan is kept as a notice');
		assert.equal(snapshot.runs.at(-1).status, 'completed');
		const run = snapshot.runs.at(-1);
		const stats = service.getSessionStats({ sessionId: snapshot.sessionId, sessionPath: path, trace: run.id });
		assert.equal(stats.details.turns[0].trigger, 'user');
		assert.equal(stats.details.turns[0].steps[0].kind, 'user');
		assert.equal(stats.timing.durationMs, run.finishedAt - run.startedAt);
		assert.equal(stats.details.context, undefined);
		assert.equal(dialogs.length, 1);
		assert.equal(dialogs[0].approval.command, 'npm test');
		assert.deepEqual(dialogs[0].approval.scopes, ['once', 'session']);
		assert.deepEqual(dialogs[0].scope?.sessionPath, path, 'approval cards are scoped to their conversation');
		const binding = entriesOf(path).filter((entry) => entry.type === 'custom' && entry.customType === 'pi-desktop-agent').at(-1);
		assert.deepEqual(binding.data, { agentId: 'fake-agent', nativeSessionId: 'fake-session' });

		await assert.rejects(service.setSessionAgent('pi'), /已锁定/);
		await assert.rejects(service.setThinkingLevel('high'), /不支持/);
		await assert.rejects(service.setModel('openai', 'gpt'), /已锁定/);
		await service.setModel('acp:fake-agent', 'fake-small');
		assert.equal(service.getSnapshot().model, 'fake-small');

		await service.prompt('slow');
		await until(() => service.getSnapshot().messages.some((message) => message.text === 'working'), 'slow turn streams');
		// No mid-turn input: a second message is refused at once instead of waiting for the reply.
		await assert.rejects(service.prompt('please run'), /不支持运行中追加消息/);
		await service.abort();
		await until(() => service.getSnapshot().status === 'idle', 'cancelled turn settles');
		assert.equal(service.getSnapshot().runs.at(-1).status, 'cancelled');

		// Editing the agent's configuration restarts its process with the new settings.
		const saved = (await service.listAgents()).find((agent) => agent.id === 'fake-agent');
		const config = (enabled) => ({ id: 'fake-agent', displayName: saved.displayName, command: saved.command, args: saved.args, enabled, accentColor: saved.accentColor });
		await service.saveAgent(config(false));
		await assert.rejects(service.prompt('please run'), /已停用/);
		await service.saveAgent(config(true));
		await until(() => service.getSnapshot().model === 'fake-small' && service.getSnapshot().agent.models?.length === 2, 'restarted agent gets the chosen model back');

		// Handoff to Pi: a new conversation carries the context. Until it is written to disk
		// (first message) the source holds no link, so an abandoned handoff leaves nothing dangling.
		const handoffLinks = () => entriesOf(path).filter((entry) => entry.type === 'custom' && entry.customType === 'pi-desktop-handoff');
		await service.handoffToAgent('pi');
		snapshot = service.getSnapshot();
		assert.notEqual(snapshot.sessionPath, path);
		assert.equal(snapshot.agent.kind, 'pi');
		const incoming = snapshot.messages.find((message) => message.systemKind === 'handoff');
		assert.deepEqual(incoming.handoff, { direction: 'from', sessionPath: path, fromAgent: 'Fake Agent', toAgent: 'Pi' });
		assert.equal(handoffLinks().length, 0, 'no link to a conversation that is not on disk yet');
		await assert.rejects(service.handoffToAgent('fake-agent'), /还没有内容/, 'an empty conversation switches agents directly instead');

		// Handoff to another external agent: its first prompt carries the context, and the
		// source gets its link once the continuation exists.
		await service.saveAgent({ displayName: 'Fake Two', command: process.execPath, args: [FAKE_AGENT], enabled: true });
		await service.switchSession(path);
		// The abandoned Pi continuation never got a message: work in the source writes no link to it.
		await service.prompt('please run');
		await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.filter((message) => message.text === 'Done.').length === 2, 'source turn after an abandoned handoff');
		assert.equal(handoffLinks().length, 0, 'an abandoned handoff leaves no link');
		await service.handoffToAgent('fake-two');
		const continuation = service.getSnapshot().sessionPath;
		assert.equal(service.getSnapshot().agent.id, 'fake-two');
		await service.setAgentOption(AGENT_APPROVAL_OPTION, 'agent');
		// A first prompt that fails at the agent keeps the context pending for the retry.
		await service.prompt('auth');
		await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().runs.at(-1)?.status === 'failed', 'failed first prompt settles');
		// Two choices share allow_always, but the selected native option ID must survive.
		const before = dialogs.length;
		await service.prompt('please run always-only');
		await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((message) => message.text === 'Done.'), 'continuation turn settles');
		assert.ok(service.getSnapshot().messages.some((message) => message.text === 'blocks=2 Hello'), 'the handoff context travels with the first prompt the agent accepts');
		assert.equal(dialogs.length, before + 1);
		assert.deepEqual(dialogs.at(-1).approval.scopes, ['session']);
		assert.deepEqual(dialogs.at(-1).approval.agentOptions.map(option => option.id), ['always', 'persist', 'no']);
		assert.ok(entriesOf(continuation).some((entry) => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.content.some(part => part.text === 'Selected: persist')));
		assert.ok(entriesOf(continuation).some((entry) => entry.type === 'custom' && entry.customType === 'pi-desktop-handoff-delivered'));
		await service.prompt('please run');
		await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.filter((message) => message.text === 'Done.').length === 2, 'second continuation turn settles');
		assert.equal(service.getSnapshot().messages.filter((message) => message.role === 'assistant' && /^blocks=/.test(message.text)).at(-1).text, 'blocks=1 Hello', 'the context is sent once');
		await until(() => handoffLinks().length === 1, 'source links to the continuation');
		assert.deepEqual(handoffLinks()[0].data, { direction: 'to', sessionPath: continuation, fromAgent: 'Fake Agent', toAgent: 'Fake Two' });

		await service.switchSession(path);
		assert.ok(service.getSnapshot().messages.some((message) => message.systemKind === 'handoff' && message.handoff.direction === 'to'));

		// A fresh desktop process resumes the conversation from its session file.
		await service.dispose();
		const reopened = new AgentService(undefined, approve);
		services.push(reopened);
		await reopened.init({ cwd: workspace, fresh: true });
		await reopened.switchSession(path);
		assert.equal(reopened.getSnapshot().agent.id, 'fake-agent');
		assert.ok(reopened.getSnapshot().messages.some((message) => message.text === 'Done.'));
		await until(() => reopened.getSnapshot().agent.models?.length === 2 && reopened.getSnapshot().model === 'fake-small', 'cold switch restores models before another prompt');
		await reopened.prompt('continue');
		await until(() => reopened.getSnapshot().status === 'idle' && reopened.getSnapshot().messages.filter((message) => message.role === 'user').length === 4, 'resumed turn settles');
		const last = reopened.getSnapshot().messages.filter((message) => message.role === 'assistant').at(-1);
		assert.match(last.text, /^Done\.$/);
		const reply = reopened.getSnapshot().messages.filter((message) => message.role === 'assistant' && /^blocks=/.test(message.text)).at(-1);
		assert.equal(reply.text, 'blocks=2 Hello', 'without session/load support the transcript travels ahead of the prompt');
	} finally {
		for (const service of services) await service.dispose().catch(() => {});
		// Windows releases a killed process's working directory slightly after exit.
		try { rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); }
		catch (error) { console.warn('temp cleanup skipped:', error.message); }
		for (const [name, value] of environment) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test('agent session settings reach the renderer descriptor and change through AgentService', async () => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-options-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	let reopened;
	try {
		const { AgentService } = await import('../packages/agent/src/index.ts');
		const asked = [];
		service = new AgentService(undefined, async (request) => { asked.push(request); return true; });
		await service.saveAgent({ displayName: 'Option Agent', command: process.execPath, args: [FAKE_AGENT], env: { FAKE_ACP_SETTINGS: 'options', FAKE_ACP_LOAD: '1' }, enabled: true });
		await service.init({ cwd: workspace, fresh: true });
		await service.setSessionAgent('option-agent');
		// The desktop's approval setting is listed (in bypass) before the agent reports its own options.
		const approvalOf = (snapshot) => snapshot.agent.options?.find((option) => option.id === AGENT_APPROVAL_OPTION)?.currentValue;
		assert.equal(approvalOf(service.getSnapshot()), 'bypass');
		await until(() => service.getSnapshot().agent.options?.length === 3, 'options reach the descriptor');
		const agent = service.getSnapshot().agent;
		assert.equal(agent.options[0].id, AGENT_APPROVAL_OPTION, 'the approval setting leads the menu');
		assert.deepEqual(agent.options[0].values.map((item) => item.value), ['bypass', 'agent']);
		assert.deepEqual(agent.models.map((model) => model.id), ['fake-large', 'fake-small', 'fake-old'], 'one entry per model, not per model and effort');
		assert.equal(service.getSnapshot().model, 'fake-large');
		await service.setAgentOption('effort', 'low');
		assert.equal(service.getSnapshot().agent.options.find((option) => option.id === 'effort').currentValue, 'low');
		await assert.rejects(service.setAgentOption('effort', 'extreme'), /选项值不可用/);
		await assert.rejects(service.setAgentOption('missing', 'x'), /选项不存在/);
		await service.setModel('acp:option-agent', 'fake-small');
		assert.equal(service.getSnapshot().model, 'fake-small');
		await service.setAgentOption('mode', 'auto');
		await service.prompt('please run');
		await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((message) => message.text === 'Done.'), 'turn settles');
		assert.equal(asked.length, 0, 'bypass approves the tool without a card');
		await assert.rejects(service.setAgentOption(AGENT_APPROVAL_OPTION, 'always'), /选项值不可用/);
		await service.setAgentOption(AGENT_APPROVAL_OPTION, 'agent');
		assert.equal(approvalOf(service.getSnapshot()), 'agent');
		await service.prompt('please run');
		await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.filter((message) => message.text === 'Done.').length === 2, 'second turn settles');
		assert.equal(asked.length, 1, 'the agent\'s own mode shows the approval card');
		const path = service.getSnapshot().sessionPath;

		// The agent loads its session with default settings; the user's choices come back.
		await service.dispose();
		reopened = new AgentService(undefined, async () => true);
		const events = [];
		reopened.onEvent(({ event }) => events.push(event));
		await reopened.init({ cwd: workspace, sessionPath: path });
		assert.equal(events.find((event) => event.type === 'ready' && event.sessionPath === path).model, 'fake-small', 'saved model is available on the first ready event');
		await until(() => {
			const snapshot = reopened.getSnapshot();
			return snapshot.model === 'fake-small' && snapshot.agent.models?.length === 3
				&& snapshot.agent.options?.some((option) => option.id === 'mode' && option.currentValue === 'auto');
		}, 'model catalog and saved settings are restored without a prompt');
		assert.deepEqual([...new Set(events.filter((event) => event.type === 'ready' || event.type === 'model').map((event) => event.model))], ['fake-small'], 'restoring settings never publishes the agent default over the saved model');
		const resumed = reopened.getSnapshot();
		assert.equal(resumed.modelName, 'Fake Small');
		assert.deepEqual(resumed.agent.options.map((option) => [option.id, option.currentValue]), [[AGENT_APPROVAL_OPTION, 'agent'], ['effort', 'low'], ['mode', 'auto']]);
		assert.deepEqual(resumed.messages.filter((message) => message.role === 'user').map((message) => message.text), ['please run', 'please run']);

		// A new conversation with the same agent starts from the model and effort chosen last
		// time, but never inherits a permission mode from another conversation.
		const remembered = JSON.parse(readFileSync(join(root, 'agent', 'desktop-agent-preferences.json'), 'utf8'));
		assert.deepEqual(remembered.agents['option-agent'], { model: 'fake-small', options: { effort: 'low' } });
		await reopened.init({ cwd: workspace, fresh: true });
		await reopened.setSessionAgent('option-agent');
		const fresh = reopened.getSnapshot().sessionPath;
		assert.notEqual(fresh, path);
		assert.equal(reopened.getSnapshot().model, 'fake-small', 'the remembered model shows before the agent has started');
		await until(() => {
			const snapshot = reopened.getSnapshot();
			return snapshot.model === 'fake-small' && snapshot.agent.options?.some((option) => option.id === 'effort' && option.currentValue === 'low');
		}, 'a new conversation starts with the agent\'s last model and effort');
		assert.notEqual(reopened.getSnapshot().agent.options.find((option) => option.id === 'mode').currentValue, 'auto');
		assert.equal(approvalOf(reopened.getSnapshot()), 'bypass', 'a new conversation starts in bypass again');
	} finally {
		await service?.dispose().catch(() => {});
		await reopened?.dispose().catch(() => {});
		try { rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); }
		catch (error) { console.warn('temp cleanup skipped:', error.message); }
		for (const [name, value] of environment) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

for (const mode of ['implicit', 'legacy', 'untouched']) test(`Codex conversation settings preserve ${mode === 'legacy' ? 'a legacy options-only model' : mode === 'untouched' ? 'untouched defaults' : 'an implicit default model'} across other choices and restart`, async (t) => {
	const legacy = mode === 'legacy';
	const untouched = mode === 'untouched';
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-model-restore-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	const { AGENT_SETTINGS_CUSTOM_TYPE } = await import('../packages/agent/src/acp/handoff.ts');
	service = new AgentService(undefined, async () => true);
	await service.saveAgent({ id: 'codex', displayName: 'Codex', command: process.execPath, args: [FAKE_AGENT], env: { FAKE_ACP_SETTINGS: 'options', FAKE_ACP_LOAD: '1' }, enabled: true });
	const firstModel = legacy ? 'fake-small' : 'fake-large';
	const secondModel = legacy ? 'fake-large' : 'fake-small';
	const firstEffort = untouched ? 'medium' : 'low';
	const effort = () => service.getSnapshot().agent.options?.find((option) => option.id === 'effort')?.currentValue;
	const ready = () => until(() => service.getSnapshot().agent.models?.length === 3 && effort() !== undefined, 'Codex settings loaded');
	const prompt = async (text) => {
		await service.prompt(text);
		await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((message) => message.text === 'Done.'), 'conversation saved');
	};
	await service.init({ cwd: workspace, fresh: true, agentId: 'codex' });
	await ready();
	if (legacy) await service.setModel('acp:codex', firstModel);
	if (!untouched) await service.setAgentOption('effort', firstEffort);
	await prompt('keep this conversation model');
	const firstPath = service.getSnapshot().sessionPath;
	const saved = entriesOf(firstPath).filter((entry) => entry.type === 'custom' && entry.customType === AGENT_SETTINGS_CUSTOM_TYPE).at(-1);
	assert.equal(saved.data.model, firstModel, 'the actual model is saved even without an explicit model choice');
	assert.equal(saved.data.options.effort, firstEffort, 'the actual effort is saved even without an explicit effort choice');

	await service.init({ cwd: workspace, fresh: true, agentId: 'codex' });
	await ready();
	await service.setModel('acp:codex', secondModel);
	await service.setAgentOption('effort', 'high');
	await prompt('choose a different default');
	const preferencePath = join(root, 'agent', 'desktop-agent-preferences.json');
	const preferred = readFileSync(preferencePath, 'utf8');
	await service.dispose();
	if (legacy) {
		// Older builds could store an effort choice without its model. The reply
		// still records the original model, so keep the real session tree intact.
		const entries = entriesOf(firstPath);
		for (const entry of entries) if (entry.type === 'custom' && entry.customType === AGENT_SETTINGS_CUSTOM_TYPE) delete entry.data.model;
		writeFileSync(firstPath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
	}
	const reopenAndCheck = async () => {
		service = new AgentService(undefined, async () => true);
		const events = [];
		service.onEvent(({ event }) => events.push(event));
		await service.init({ cwd: workspace, sessionPath: firstPath });
		assert.equal(events.find((event) => event.type === 'ready' && event.sessionPath === firstPath).model, firstModel, 'the first ready event uses this conversation rather than the latest global choice');
		await ready();
		assert.equal(service.getSnapshot().model, firstModel);
		assert.equal(effort(), firstEffort, 'the conversation keeps its own effort instead of the latest global choice');
		assert.deepEqual([...new Set(events.filter((event) => event.type === 'ready' || event.type === 'model').map((event) => event.model))], [firstModel], 'startup never flashes a different model');
		assert.equal(readFileSync(preferencePath, 'utf8'), preferred, 'opening history does not overwrite the default for new conversations');
	};
	await reopenAndCheck();
	if (untouched) {
		await service.dispose();
		// Simulate a pre-snapshot conversation. Leave every tree node and parent
		// link in place while hiding the settings from the current reader.
		const entries = entriesOf(firstPath);
		for (const entry of entries) if (entry.type === 'custom' && entry.customType === AGENT_SETTINGS_CUSTOM_TYPE) entry.customType = 'test-legacy-settings';
		writeFileSync(firstPath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
		await reopenAndCheck();
	}
});

test('switching agents in an empty conversation isolates saved model and permission settings', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-empty-agent-settings-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	service = new AgentService(undefined, async () => true);
	for (const displayName of ['Settings One', 'Settings Two']) {
		await service.saveAgent({ displayName, command: process.execPath, args: [FAKE_AGENT], env: { FAKE_ACP_SETTINGS: 'options' }, enabled: true });
	}
	const option = (id) => service.getSnapshot().agent.options?.find((item) => item.id === id)?.currentValue;
	const ready = () => until(() => service.getSnapshot().agent.models?.length === 3 && option('effort') !== undefined, 'agent settings loaded');
	const selection = () => ({ model: service.getSnapshot().model, effort: option('effort'), mode: option('mode'), approval: option(AGENT_APPROVAL_OPTION) });
	await service.init({ cwd: workspace, fresh: true, agentId: 'settings-one' });
	await ready();
	const path = service.getSnapshot().sessionPath;
	await service.setModel('acp:settings-one', 'fake-small');
	await service.setAgentOption('effort', 'low');
	await service.setAgentOption('mode', 'auto');
	await service.setAgentOption(AGENT_APPROVAL_OPTION, 'agent');
	assert.deepEqual(selection(), { model: 'fake-small', effort: 'low', mode: 'auto', approval: 'agent' });

	// Both agents expose the same ids, so leaked choices would otherwise be accepted.
	await service.setSessionAgent('settings-two');
	await ready();
	assert.deepEqual(selection(), { model: 'fake-large', effort: 'medium', mode: 'ask', approval: 'bypass' });
	await service.setSessionAgent('settings-one');
	await ready();
	assert.deepEqual(selection(), { model: 'fake-small', effort: 'low', mode: 'ask', approval: 'bypass' }, 'returning to an agent inherits only its global model and effort preferences');
	assert.equal(service.getSnapshot().sessionPath, path, 'the choices belong to one empty conversation');
	assert.equal(service.getSnapshot().messages.length, 0, 'warming up and switching agents does not create a conversation turn');

	// Stopping the previous agent leaves the conversation without a binding for a moment.
	const conversation = service.active.acp, dispose = conversation.dispose.bind(conversation);
	let release, stopping;
	const held = new Promise((resolve) => { release = resolve; }), started = new Promise((resolve) => { stopping = resolve; });
	conversation.dispose = async () => { stopping(); await held; return dispose(); };
	const switching = service.setSessionAgent('settings-two');
	await started;
	try { await assert.rejects(service.prompt('for settings-two'), /设置正在更新/, 'a message sent mid-switch must not reach Pi'); }
	finally { release(); await switching; }
	await ready();
	assert.equal(service.getSnapshot().agent.id, 'settings-two');
	assert.equal(service.getSnapshot().messages.length, 0);
});

for (const speedId of ['fast-mode', 'fast_mode']) test(`Codex ${speedId} remembers speed across conversations and restart`, async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-speed-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	service = new AgentService(undefined, async () => true);
	await service.saveAgent({ id: 'codex', displayName: 'Codex', command: process.execPath, args: [FAKE_AGENT], env: { FAKE_ACP_SETTINGS: 'options', FAKE_ACP_LOAD: '1', FAKE_ACP_SPEED_OPTION: speedId }, enabled: true });
	const speed = () => service.getSnapshot().agent.options?.find((option) => option.id === speedId)?.currentValue;
	const ready = (value) => until(() => speed() === value, `speed is ${value}`);
	await service.init({ cwd: workspace, fresh: true, agentId: 'codex' });
	await ready('off');
	await service.setAgentOption(speedId, 'on');
	await ready('on');
	await service.setAgentOption('mode', 'auto');
	await service.prompt('remember this conversation');
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((message) => message.text === 'Done.'), 'first conversation saved');
	const firstPath = service.getSnapshot().sessionPath;
	const remembered = () => JSON.parse(readFileSync(join(root, 'agent', 'desktop-agent-preferences.json'), 'utf8')).agents.codex;
	assert.equal(remembered().options[speedId], 'on', 'speed is remembered despite mode in its id');
	assert.equal(remembered().options.mode, undefined, 'permission modes still stay within their conversation');

	await service.init({ cwd: workspace, fresh: true, agentId: 'codex' });
	await ready('on');
	assert.notEqual(service.getSnapshot().sessionPath, firstPath);
	assert.equal(service.getSnapshot().agent.options.find((option) => option.id === 'mode').currentValue, 'ask');
	await service.setAgentOption(speedId, 'off');
	await service.prompt('remember the standard speed conversation');
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((message) => message.text === 'Done.'), 'second conversation saved');
	const secondPath = service.getSnapshot().sessionPath;
	assert.equal(remembered().options[speedId], 'off', 'turning Fast off updates the default too');
	await service.switchSession(firstPath);
	await ready('on');
	await service.switchSession(secondPath);
	await ready('off');
	assert.equal(remembered().options[speedId], 'off', 'visiting an older conversation does not overwrite the latest choice');

	await service.dispose();
	service = new AgentService(undefined, async () => true);
	await service.init({ cwd: workspace, sessionPath: firstPath });
	await ready('on');
	await service.switchSession(secondPath);
	await ready('off');
	await service.init({ cwd: workspace, fresh: true, agentId: 'codex' });
	await ready('off');
	await service.setAgentOption(speedId, 'on');
	await service.dispose();
	service = new AgentService(undefined, async () => true);
	await service.init({ cwd: workspace, fresh: true, agentId: 'codex' });
	await ready('on');
});

test('steering through AgentService: Antigravity takes a message while it replies, in the same run', async () => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-steer-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	try {
		const { AgentService } = await import('../packages/agent/src/index.ts');
		service = new AgentService(undefined, async () => true);
		// The built-in entry (marked steer) pointed at the fake agent.
		const builtin = (await service.listAgents()).find((agent) => agent.id === 'antigravity');
		await service.saveAgent({ id: 'antigravity', displayName: builtin.displayName, command: process.execPath, args: [FAKE_AGENT], env: { FAKE_ACP_STEER: '1', FAKE_ACP_LOAD: '1', FAKE_ACP_SETTINGS: 'modes' }, enabled: true, accentColor: builtin.accentColor });
		await service.init({ cwd: workspace, fresh: true });
		await service.setSessionAgent('antigravity');
		assert.equal(service.getSnapshot().agent.capabilities.steer, true);
		await service.prompt('slow please');
		await until(() => service.getSnapshot().messages.some((message) => message.text === 'working'), 'first reply streams');
		await service.prompt('please run');
		await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((message) => message.text === 'Done.'), 'steered turn settles');
		const snapshot = service.getSnapshot();
		assert.deepEqual(snapshot.messages.filter((message) => message.role === 'user').map((message) => message.text), ['slow please', 'please run']);
		const order = snapshot.messages.filter((message) => message.role !== 'system').map((message) => message.text);
		assert.ok(order.indexOf('working') < order.indexOf('please run') && order.indexOf('please run') < order.indexOf('Done.'), 'the reply so far comes before the steered message');
		assert.equal(snapshot.runs.length, 1, 'the steered message joins the running run');
		assert.equal(snapshot.runs[0].status, 'completed');

		await service.dispose();
		service = new AgentService();
		await service.init({ cwd: workspace, fresh: true });
		await service.loadSession(workspace, snapshot.sessionPath);
		const preloaded = service.getResidentSessionSnapshot({ cwd: workspace, sessionId: snapshot.sessionId, sessionPath: snapshot.sessionPath });
		assert.equal(preloaded.model, 'fake-large', 'legacy sessions recover the last ACP reply model');
		assert.equal(preloaded.agent.models, undefined, 'background preload does not start Antigravity');
		await service.switchSession(snapshot.sessionPath);
		await until(() => service.getSnapshot().agent.models?.length === 2, 'activating the old Antigravity session loads its models');
		assert.equal(service.getSnapshot().modelName, 'Fake Large');
		assert.deepEqual(service.getSnapshot().messages.filter((message) => message.role === 'user').map((message) => message.text), ['slow please', 'please run']);
	} finally {
		await service?.dispose().catch(() => {});
		try { rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); }
		catch (error) { console.warn('temp cleanup skipped:', error.message); }
		for (const [name, value] of environment) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test('work an external agent starts on its own (Claude Code after a background command) runs, keeps its reply and stops', async () => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-unprompted-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	try {
		const { AgentService } = await import('../packages/agent/src/index.ts');
		service = new AgentService(undefined, async () => true);
		const statuses = [];
		service.onEvent(({ event }) => { if (event.type === 'status') statuses.push(event.status); });
		await service.saveAgent({ displayName: 'Fake Agent', command: process.execPath, args: [FAKE_AGENT], enabled: true });
		await service.init({ cwd: workspace, fresh: true });
		await service.setSessionAgent('fake-agent');

		let mark = statuses.length;
		await service.prompt('wake later');
		await until(() => statuses.slice(mark).join() === 'busy,idle,busy', 'the prompted turn settles, then the agent\'s own work shows as running');
		assert.equal(service.getSnapshot().status, 'busy');
		assert.equal(service.hasRunningSessions(), true, 'the conversation is not idle for eviction or app exit');
		await assert.rejects(service.prompt('please run'), /不支持运行中追加消息/, 'the draft waits as during any reply');
		await until(() => service.getSnapshot().status === 'idle', 'the work settles once quiet');
		let snapshot = service.getSnapshot();
		assert.ok(snapshot.messages.some((message) => message.role === 'assistant' && message.text === 'Background build passed.'));
		assert.equal(snapshot.activities.find((activity) => activity.id === 'bg-check')?.status, 'done');
		assert.deepEqual(snapshot.runs.map((run) => run.status), ['completed', 'completed'], 'the work is its own completed run');
		const saved = entriesOf(snapshot.sessionPath).filter((entry) => entry.type === 'message' && entry.message.role === 'assistant').at(-1);
		assert.equal(saved.message.content.find((part) => part.type === 'text').text, 'Background build passed.', 'its last reply is in the session file');

		mark = statuses.length;
		await service.prompt('wake later hang');
		await until(() => statuses.slice(mark).join() === 'busy,idle,busy', 'the agent works on its own again');
		await until(() => service.getSnapshot().activities.some((activity) => activity.status === 'running'), 'its tool runs');
		await service.abort();
		snapshot = service.getSnapshot();
		assert.equal(snapshot.status, 'idle', 'stop ends the work at once');
		assert.equal(snapshot.runs.at(-1).status, 'cancelled');
		await new Promise((resolve) => setTimeout(resolve, 500));
		snapshot = service.getSnapshot();
		assert.equal(snapshot.status, 'idle', 'the stopped work\'s late output does not start it again');
		assert.ok(!snapshot.messages.some((message) => message.text === 'late text'));
		assert.equal(service.hasRunningSessions(), false);
	} finally {
		await service?.dispose().catch(() => {});
		try { rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); }
		catch (error) { console.warn('temp cleanup skipped:', error.message); }
		for (const [name, value] of environment) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test('Codex takes an additional message during its turn and waits for the original prompt when blocked', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-codex-steer-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	let service, answerForm;
	t.after(async () => {
		await service?.dispose();
		if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = agentDir;
		// Windows releases a killed process's working directory slightly after exit.
		try { rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); }
		catch (error) { console.warn('temp cleanup skipped:', error.message); }
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	service = new AgentService(undefined, async (request, signal) => {
		if (request.kind !== 'form') return true;
		return new Promise((resolve) => {
			answerForm = resolve;
			signal.addEventListener('abort', () => resolve(null), { once: true });
		});
	});
	await service.saveAgent({ id: 'codex', displayName: 'Codex', command: process.execPath, args: [FAKE_AGENT], env: { FAKE_ACP_CODEX_VERSION: '2.11.0' }, enabled: true });
	await service.init({ cwd: workspace, fresh: true });
	await service.setSessionAgent('codex');
	await until(() => service.getSnapshot().agent.capabilities.steer, 'the runtime advertises steering to the composer');
	const submit = (id, text) => service.submitInput({ id: `codex-input-${id}`, text, behavior: 'steer', sessionId: service.getSnapshot().sessionId });
	const transcript = () => service.getSnapshot().messages.filter((message) => message.role !== 'system');

	await service.prompt('slow please');
	await until(() => transcript().some((message) => message.text === 'working'), 'original Codex prompt is running');
	await assert.rejects(submit('reject', 'reject steer'), /未能追加消息/);
	assert.equal(service.getSnapshot().status, 'busy');
	assert.ok(!transcript().some((message) => message.text === 'reject steer'));
	assert.equal((await submit('inject', 'one more question')).state, 'consumed');
	await until(() => service.getSnapshot().status === 'idle', 'original prompt finishes');
	assert.deepEqual(transcript().map((message) => message.text), ['slow please', 'working', 'one more question', 'Steered: one more question']);
	assert.deepEqual(service.getSnapshot().runs.map((run) => run.status), ['completed']);

	await service.prompt('question');
	await until(() => answerForm, 'the agent waits for a form reply');
	const fallback = submit('fallback', 'normal follow-up');
	await until(() => service.listSlashCommands().some((item) => item.name === 'steer-waiting'), 'the adapter declined to inject into the blocked prompt');
	assert.equal(service.getSnapshot().status, 'busy');
	assert.ok(!transcript().some((message) => message.text === 'normal follow-up'));
	answerForm({ action: 'accept', content: { target: 'stage' } });
	await fallback;
	await until(() => service.getSnapshot().status === 'idle', 'the follow-up completes in a normal prompt');
	assert.deepEqual(transcript().filter((message) => message.role === 'user').map((message) => message.text), ['slow please', 'one more question', 'question', 'normal follow-up']);
	assert.deepEqual(service.getSnapshot().runs.map((run) => run.status), ['completed', 'completed', 'completed']);
});

test('stopIdleAgents stops idle external ACP processes without disrupting busy turns or waiting dialogs, and resumes on demand', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-stop-idle-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service, answerForm;
	t.after(async () => {
		await service?.dispose();
		for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		try { rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); }
		catch (error) { console.warn('temp cleanup skipped:', error.message); }
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	service = new AgentService(undefined, async (request, signal) => {
		if (request.kind === 'form') {
			return new Promise((resolve) => {
				answerForm = resolve;
				signal.addEventListener('abort', () => resolve(null), { once: true });
			});
		}
		return { optionId: 'yes' };
	});
	await service.saveAgent({ displayName: 'Idle Agent', command: process.execPath, args: [FAKE_AGENT], env: { FAKE_ACP_LOAD: '1' }, enabled: true });

	// Session 1: warmed up and idle after a turn.
	await service.init({ cwd: workspace, fresh: true });
	await service.setSessionAgent('idle-agent');
	await until(() => service.getSnapshot().agent.models?.length === 2, 'first session warms up');
	await service.prompt('hello');
	await until(() => service.getSnapshot().status === 'idle', 'first turn finishes');
	const firstPath = service.getSnapshot().sessionPath;

	// Session 2: running a slow turn in the background.
	await service.newSession();
	await service.setSessionAgent('idle-agent');
	await until(() => service.getSnapshot().agent.models?.length === 2, 'second session warms up');
	await service.prompt('slow please');
	await until(() => service.getSnapshot().messages.some((message) => message.text === 'working'), 'second session is busy');
	const busyPath = service.getSnapshot().sessionPath;

	// Switch back to idle Session 1; stopping idle agents should stop Session 1 only, leaving Session 2 running.
	await service.switchSession(firstPath);
	const stopped = await service.stopIdleAgents();
	assert.equal(stopped, 1, 'only the idle ACP process is stopped');
	assert.equal(await service.stopIdleAgents(), 0, 'calling again while still stopped is a no-op');
	assert.equal(service.getSnapshot().agent.id, 'idle-agent', 'agent binding remains intact');
	assert.equal(service.getSnapshot().agent.models?.length, 2, 'cached model list stays intact');

	// Verify Session 2 kept running undisturbed, then abort it and verify it can now be stopped.
	await service.switchSession(busyPath);
	assert.equal(service.getSnapshot().status, 'busy', 'busy background ACP session kept running');
	await service.abort();
	await until(() => service.getSnapshot().status === 'idle', 'busy session aborts to idle');
	assert.equal(await service.stopIdleAgents(), 1, 'aborted session is now idle and stopped');

	// Verify Session 1 transparently restarts and resumes via session/load on the next prompt.
	await service.switchSession(firstPath);
	const assistantBeforeResume = service.getSnapshot().messages.filter((message) => message.role === 'assistant').length;
	await service.prompt('follow up');
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.filter((message) => message.role === 'user').length === 2, 'resumed session completes turn');
	const resumedAssistantText = service.getSnapshot().messages.filter((message) => message.role === 'assistant').slice(assistantBeforeResume).map((message) => message.text).join('\n');
	assert.match(resumedAssistantText, /blocks=1/, 'native session resumed via session/load');

	// Verify a session with an async elicitation form waiting after prompt end is NOT killed.
	answerForm = null;
	await service.prompt('async question');
	await until(() => answerForm && service.getSnapshot().status === 'idle', 'async question is waiting while prompt is idle');
	assert.equal(await service.stopIdleAgents(), 0, 'waiting dialog protects its ACP process');
	answerForm({ action: 'accept', content: { target: 'prod' } });
	await until(() => service.listSlashCommands().some((command) => command.name === 'prod'), 'async answer delivered');
	assert.equal(await service.stopIdleAgents(), 1, 'once answered, idle ACP process stops');
});

test('new conversations start with the last used agent and fall back to Pi when unavailable', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-last-agent-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	const services = [];
	t.after(async () => {
		for (const item of services) await item.dispose().catch(() => {});
		for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		try { rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); }
		catch (error) { console.warn('temp cleanup skipped:', error.message); }
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	const service = new AgentService(undefined, async () => true);
	services.push(service);
	await service.saveAgent({ displayName: 'Fake One', command: process.execPath, args: [FAKE_AGENT], env: { FAKE_ACP_LOAD: '1' }, enabled: true });
	await service.saveAgent({ displayName: 'Fake Two', command: process.execPath, args: [FAKE_AGENT], env: { FAKE_ACP_LOAD: '1' }, enabled: true });

	// Brand-new profile starts on Pi.
	await service.init({ cwd: workspace, fresh: true });
	assert.equal(service.getSnapshot().agent.id, 'pi');
	assert.equal(service.getSnapshot().defaultAgentId, 'pi');

	// Picking Fake One remembers it (along with its chosen model) for subsequent new conversations.
	await service.setSessionAgent('fake-one');
	await until(() => service.getSnapshot().agent.models?.length === 2, 'fake-one models load');
	await service.setModel('acp:fake-one', 'fake-small');
	await service.prompt('hello one');
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((message) => message.text === 'Done.'), 'fake-one turn settles');
	const onePath = service.getSnapshot().sessionPath;
	assert.equal(service.getSnapshot().defaultAgentId, 'fake-one');

	await service.newSession();
	assert.equal(service.getSnapshot().agent.id, 'fake-one', 'newSession inherits the last used agent');
	assert.equal(service.getSnapshot().model, 'fake-small', 'remembered model still applies immediately');

	// /new slash command inherits the last used agent too.
	await service.executeSlashCommand({ cwd: workspace, sessionId: service.getSnapshot().sessionId, name: 'new' });
	assert.equal(service.getSnapshot().agent.id, 'fake-one', '/new inherits the last used agent');

	// Switching to Fake Two and chatting updates the remembered agent.
	await service.setSessionAgent('fake-two');
	await service.prompt('hello two');
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((message) => message.text === 'Done.'), 'fake-two turn settles');
	await service.init({ cwd: workspace, fresh: true });
	assert.equal(service.getSnapshot().agent.id, 'fake-two', 'init({ fresh: true }) inherits the last used agent');

	// Merely viewing an older Fake One conversation without sending keeps Fake Two as default.
	await service.switchSession(onePath);
	assert.equal(service.getSnapshot().agent.id, 'fake-one');
	assert.equal(service.getSnapshot().defaultAgentId, 'fake-two');
	await service.newSession();
	assert.equal(service.getSnapshot().agent.id, 'fake-two', 'reading an older conversation does not change the default agent');

	// Sending a prompt in the older Fake One conversation makes Fake One the last used agent again.
	await service.switchSession(onePath);
	await service.prompt('follow up one');
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.filter((message) => message.role === 'user').length === 2, 'follow-up on fake-one settles');
	await service.newSession();
	assert.equal(service.getSnapshot().agent.id, 'fake-one', 'sending in an existing conversation updates the last used agent');

	// Survives restart across a fresh AgentService instance.
	await service.dispose();
	const reopened = new AgentService(undefined, async () => true);
	services.push(reopened);
	await reopened.init({ cwd: workspace, fresh: true });
	assert.equal(reopened.getSnapshot().agent.id, 'fake-one', 'remembered agent survives restart');
	assert.equal(reopened.getSnapshot().defaultAgentId, 'fake-one');

	// An unattended Pi run (automation) never inherits Fake One and never overwrites it.
	await reopened.init({ cwd: workspace, fresh: true, agentId: 'pi', persistAgentPreference: false });
	assert.equal(reopened.getSnapshot().agent.id, 'pi');
	assert.equal(reopened.getSnapshot().defaultAgentId, 'fake-one');
	await reopened.newSession();
	assert.equal(reopened.getSnapshot().agent.id, 'fake-one');

	// Disabling or removing the remembered agent gracefully falls back to Pi instead of failing.
	const fakeOne = (await reopened.listAgents()).find((agent) => agent.id === 'fake-one');
	await reopened.saveAgent({ id: 'fake-one', displayName: fakeOne.displayName, command: fakeOne.command, args: fakeOne.args, env: fakeOne.env, enabled: false });
	await reopened.newSession();
	assert.equal(reopened.getSnapshot().agent.id, 'pi', 'disabled remembered agent falls back to Pi');
	assert.equal(reopened.getSnapshot().defaultAgentId, 'pi');

	// Handoff to an enabled agent makes it the remembered agent, and switching back to Pi restores Pi.
	await reopened.switchSession(onePath);
	await reopened.handoffToAgent('fake-two');
	assert.equal(reopened.getSnapshot().agent.id, 'fake-two');
	assert.equal(reopened.getSnapshot().defaultAgentId, 'fake-two');
	await reopened.newSession();
	assert.equal(reopened.getSnapshot().agent.id, 'fake-two', 'handoff target becomes the last used agent');
	await reopened.setSessionAgent('pi');
	await reopened.newSession();
	assert.equal(reopened.getSnapshot().agent.id, 'pi', 'switching back to Pi makes Pi the last used agent');
});

test('Antigravity Orchestrator exposes planner/executor models and strengths and syncs settings.json', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-agy-orch-'));
	const workspace = join(root, 'workspace');
	const geminiDir = join(root, 'gemini');
	const settingsFile = join(geminiDir, 'antigravity-cli', 'settings.json');
	mkdirSync(workspace);
	mkdirSync(join(geminiDir, 'antigravity-cli'), { recursive: true });
	writeFileSync(settingsFile, JSON.stringify({
		colorScheme: 'solarized dark',
		orchestrator: { planner: 'Gemini 4 Neon (XHigh)' },
	}, null, 2), 'utf8');
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [name, value] of environment) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		try { rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); }
		catch (error) { console.warn('temp cleanup skipped:', error.message); }
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	service = new AgentService(undefined, async () => true);
	await service.saveAgent({
		id: 'antigravity',
		displayName: 'Antigravity',
		command: process.execPath,
		args: [FAKE_AGENT, '--gemini-dir', geminiDir],
		env: { FAKE_ACP_SETTINGS: 'antigravity-orchestrator', FAKE_ACP_LOAD: '1', FAKE_ACP_ORCHESTRATOR_FILE: settingsFile },
		enabled: true,
	});
	await service.init({ cwd: workspace, fresh: true });
	await service.setSessionAgent('antigravity');
	await until(() => service.getSnapshot().agent.models?.length === 6, 'Antigravity models load');
	assert.equal(service.getSnapshot().agent.orchestrator, undefined, 'regular model hides orchestrator config');

	await service.setModel('acp:antigravity', 'gemini-pro-orchestrator-neon');
	let orch = service.getSnapshot().agent.orchestrator;
	assert.ok(orch, 'selecting Orchestrator exposes planner and executor controls');
	assert.equal(orch.planner.currentValue, 'Gemini 4 Neon (XHigh)');
	assert.equal(orch.executor.currentValue, 'Gemini 4 Hydrogen (High)');

	// Keep this process warm while another conversation changes the shared executor.
	await service.prompt('report boot executor');
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((m) => m.text === 'default'), 'first process used its boot settings');
	const firstPath = service.getSnapshot().sessionPath;
	await service.newSession();
	await service.setSessionAgent('antigravity');
	await until(() => service.getSnapshot().agent.models?.length === 6, 'second conversation warms up');
	await service.setModel('acp:antigravity', 'gemini-pro-orchestrator-neon');

	await service.setAgentOption(ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION, 'Gemini 4 Carbon (High)');
	await service.setAgentOption(ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION, 'Gemini 4 Hydrogen (XHigh)');
	assert.equal(service.getSnapshot().model, 'gemini-pro-orchestrator', 'Carbon planner syncs Orchestrator preset');
	orch = service.getSnapshot().agent.orchestrator;
	assert.equal(orch.planner.currentValue, 'Gemini 4 Carbon (High)');
	assert.equal(orch.executor.currentValue, 'Gemini 4 Hydrogen (XHigh)');

	const saved = JSON.parse(readFileSync(settingsFile, 'utf8'));
	assert.equal(saved.colorScheme, 'solarized dark', 'unrelated settings.json keys are preserved');
	assert.deepEqual(saved.orchestrator, {
		planner: 'Gemini 4 Carbon (High)',
		executor: 'Gemini 4 Hydrogen (XHigh)',
	});

	await service.setModel('acp:antigravity', 'gemini-pro-orchestrator-argon');
	assert.equal(service.getSnapshot().agent.orchestrator.planner.currentValue, 'Gemini 4 Argon (High)');

	await service.setModel('acp:antigravity', 'gemini-4-neon');
	assert.equal(service.getSnapshot().agent.orchestrator, undefined, 'leaving Orchestrator hides orchestrator config');

	await service.prompt('please run');
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((message) => message.text === 'Done.'), 'turn settles after orchestrator config changes');
	await service.switchSession(firstPath);
	await service.prompt('report boot executor');
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((m) => m.role === 'assistant' && m.text === 'Gemini 4 Hydrogen (XHigh)'), 'the previously warm conversation uses the new executor on its next turn');
});

test('Antigravity Orchestrator syncs unversioned Neon/Carbon presets and heals stale settings.json labels', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-agy-orch-v16-'));
	const workspace = join(root, 'workspace');
	const geminiDir = join(root, 'gemini');
	const settingsFile = join(geminiDir, 'antigravity-cli', 'settings.json');
	mkdirSync(workspace);
	mkdirSync(join(geminiDir, 'antigravity-cli'), { recursive: true });
	writeFileSync(settingsFile, JSON.stringify({
		orchestrator: { planner: 'Gemini 4 Neon (XHigh)', executor: 'Gemini Hydrogen (High)' },
	}, null, 2), 'utf8');
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [name, value] of environment) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		try { rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); }
		catch (error) { console.warn('temp cleanup skipped:', error.message); }
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	service = new AgentService(undefined, async () => true);
	await service.saveAgent({
		id: 'antigravity',
		displayName: 'Antigravity',
		command: process.execPath,
		args: [FAKE_AGENT, '--gemini-dir', geminiDir],
		env: {
			FAKE_ACP_SETTINGS: 'antigravity-orchestrator',
			FAKE_ACP_AGY_UNVERSIONED: '1',
			FAKE_ACP_LOAD: '1',
			FAKE_ACP_ORCHESTRATOR_FILE: settingsFile,
		},
		enabled: true,
	});
	await service.init({ cwd: workspace, fresh: true });
	await service.setSessionAgent('antigravity');
	await until(() => service.getSnapshot().agent.models?.length === 6, 'Antigravity unversioned models load');

	// Entering Orchestrator (Carbon) with stale "Gemini 4 Neon (XHigh)" heals settings.json to Carbon.
	await service.setModel('acp:antigravity', 'gemini-pro-orchestrator');
	assert.equal(service.getSnapshot().model, 'gemini-pro-orchestrator');
	assert.equal(service.getSnapshot().agent.orchestrator?.planner.currentValue, 'Gemini Carbon (High)');
	assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).orchestrator.planner, 'Gemini Carbon (High)');

	// Selecting Gemini Neon (High) switches the ACP preset from Carbon to Neon.
	await service.setAgentOption(ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION, 'Gemini Neon (High)');
	assert.equal(service.getSnapshot().model, 'gemini-pro-orchestrator-neon');
	assert.equal(service.getSnapshot().agent.orchestrator?.planner.currentValue, 'Gemini Neon (High)');
	assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).orchestrator.planner, 'Gemini Neon (High)');

	// If settings.json already holds Gemini Neon (High) while the ACP preset drifted to Carbon, re-selecting Neon still reconciles the preset.
	await service.setModel('acp:antigravity', 'gemini-pro-orchestrator');
	writeFileSync(settingsFile, JSON.stringify({
		orchestrator: { planner: 'Gemini Neon (High)', executor: 'Gemini Hydrogen (High)' },
	}, null, 2), 'utf8');
	await service.setAgentOption(ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION, 'Gemini Neon (High)');
	assert.equal(service.getSnapshot().model, 'gemini-pro-orchestrator-neon');

	// Re-entering Orchestrator from a standalone model preserves custom non-preset planners, but aligns conflicting Gemini presets.
	await service.setAgentOption(ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION, 'Claude Opus 5.5 (High)');
	await service.setModel('acp:antigravity', 'gemini-4-neon');
	await service.setModel('acp:antigravity', 'gemini-pro-orchestrator-neon');
	assert.equal(service.getSnapshot().agent.orchestrator?.planner.currentValue, 'Claude Opus 5.5 (High)');

	await service.setAgentOption(ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION, 'Gemini Carbon (High)');
	await service.setModel('acp:antigravity', 'gemini-4-neon');
	await service.setModel('acp:antigravity', 'gemini-pro-orchestrator-neon');
	assert.equal(service.getSnapshot().model, 'gemini-pro-orchestrator-neon');
	assert.equal(service.getSnapshot().agent.orchestrator?.planner.currentValue, 'Gemini Neon (High)');
	assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).orchestrator.planner, 'Gemini Neon (High)');
});

test('Antigravity supports in-place message fork and branch backtracking with isolated native sessions', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-agy-fork-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	let reopened;
	t.after(async () => {
		await reopened?.dispose();
		await service?.dispose();
		for (const [name, value] of environment) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		try { rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); }
		catch (error) { console.warn('temp cleanup skipped:', error.message); }
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	const registerAntigravity = async (target) => {
		await target.saveAgent({
			id: 'antigravity',
			displayName: 'Antigravity',
			command: process.execPath,
			args: [FAKE_AGENT, '--gemini-dir', join(root, 'gemini')],
			env: { FAKE_ACP_SETTINGS: 'antigravity-orchestrator', FAKE_ACP_LOAD: '1', FAKE_ACP_UNIQUE_SESSIONS: '1' },
			enabled: true,
		});
	};
	service = new AgentService(undefined, async () => true);
	await registerAntigravity(service);
	await service.init({ cwd: workspace, fresh: true });
	await service.setSessionAgent('antigravity');
	assert.deepEqual(service.getSnapshot().agent.capabilities.session, { branch: true, fork: true, editUserMessage: false, rewind: false });
	await until(() => service.getSnapshot().agent.models?.length === 6, 'branch models load');
	const modelMain = 'gemini-4-carbon', modelAlt = 'gemini-4-hydrogen';
	await service.setModel('acp:antigravity', modelMain);
	await service.setAgentOption('mode', 'accept-edits');

	const parseReply = (marker) => service.getSnapshot().messages.find((m) => m.role === 'assistant' && m.text.includes(`text=${marker}`));
	const sessionOf = (message) => /^session=([^\s]+)/.exec(message.text)?.[1];
	const persistedReply = (path, marker) => entriesOf(path).find((entry) => entry.type === 'message' && entry.message.role === 'assistant'
		&& entry.message.content.some((part) => part.type === 'text' && part.text.includes(`text=${marker}`)))?.message;

	await service.prompt('echo branch: first');
	await until(() => service.getSnapshot().status === 'idle' && Boolean(parseReply('echo branch: first')), 'turn 1 completes');
	const u1 = service.getSnapshot().messages.find((m) => m.role === 'user' && m.text === 'echo branch: first');
	const a1 = parseReply('echo branch: first');
	const session1 = sessionOf(a1);
	assert.ok(session1);

	await service.prompt('echo branch: second');
	await until(() => service.getSnapshot().status === 'idle' && Boolean(parseReply('echo branch: second')), 'turn 2 completes');
	const a2 = parseReply('echo branch: second');
	assert.equal(sessionOf(a2), session1);
	assert.match(a2.text, /\bblocks=1\b/);

	await assert.rejects(() => service.editUserMessage(u1.id, 'edited prompt'), /外部代理不支持.*分支/);

	await service.forkAssistantMessage(a1.id);
	assert.equal(service.getSnapshot().messages.at(-1)?.id, a1.id);
	assert.equal(service.getSnapshot().messages.some((m) => m.text.includes('echo branch: second')), false);
	await service.setModel('acp:antigravity', modelAlt);
	await service.setAgentOption('mode', 'default');

	await service.prompt('echo branch: alt-second');
	await until(() => service.getSnapshot().status === 'idle' && Boolean(parseReply('echo branch: alt-second')), 'forked branch reply completes');
	const a2Alt = parseReply('echo branch: alt-second');
	const session2 = sessionOf(a2Alt);
	assert.ok(session2 && session2 !== session1, 'forked branch starts a separate native session');
	assert.match(a2Alt.text, /\bblocks=2\b/, 'first prompt on forked branch carries rendered branch history');
	assert.ok(a2Alt.text.includes('echo branch: first'));
	assert.equal(a2Alt.text.includes('echo branch: second'), false, 'forked history excludes off-branch turns');

	const treeIndex = buildConversationTreeIndex(service.getSessionTree());
	assert.equal(treeIndex.forks.length, 1);
	assert.equal(treeIndex.forks[0].forkId, a1.id);

	// Switching back to Branch 1 resumes S1 natively; switching to Branch 2 resumes S2 natively.
	await service.switchSessionBranch(a2.id);
	assert.ok(service.getSnapshot().messages.some((m) => m.id === a2.id));
	assert.equal(service.getSnapshot().messages.some((m) => m.id === a2Alt.id), false);
	await t.test('backtracking restores the target branch model before another prompt', () => {
		assert.equal(service.getSnapshot().model, modelMain);
		assert.equal(service.getSnapshot().agent.currentModelId, modelMain);
		assert.equal(service.getSnapshot().agent.options.find(option => option.id === 'mode').currentValue, 'accept-edits');
	});
	// A desktop approval change does not boot the target ACP session. It must
	// persist A's own model even when B was the most recently running process.
	await service.setAgentOption(AGENT_APPROVAL_OPTION, 'agent');
	const afterApproval = entriesOf(service.getSnapshot().sessionPath).filter((entry) => entry.type === 'custom' && entry.customType === 'pi-desktop-agent-settings').at(-1);
	await t.test('an approval-only change keeps the target branch model on disk', () => {
		assert.equal(afterApproval.data.model, modelMain);
		assert.equal(afterApproval.data.options[AGENT_APPROVAL_OPTION], 'agent');
	});
	await service.prompt('echo branch: third-main');
	await until(() => service.getSnapshot().status === 'idle' && Boolean(parseReply('echo branch: third-main')), 'branch 1 continuation settles');
	const a3Main = parseReply('echo branch: third-main');
	assert.equal(sessionOf(a3Main), session1);
	assert.match(a3Main.text, /\bblocks=1\b/);
	await t.test('the next reply uses the target model after changing only approval', () => {
		assert.equal(persistedReply(service.getSnapshot().sessionPath, 'echo branch: third-main').model, modelMain);
	});

	await service.switchSessionBranch(a2Alt.id);
	await t.test('switching back preserves the other branch model', () => {
		assert.equal(service.getSnapshot().model, modelAlt);
		assert.equal(service.getSnapshot().agent.options.find(option => option.id === 'mode').currentValue, 'default');
		assert.equal(service.getSnapshot().agent.options.find(option => option.id === AGENT_APPROVAL_OPTION).currentValue, 'bypass');
	});
	await service.prompt('echo branch: third-alt');
	await until(() => service.getSnapshot().status === 'idle' && Boolean(parseReply('echo branch: third-alt')), 'branch 2 continuation settles');
	const a3Alt = parseReply('echo branch: third-alt');
	assert.equal(sessionOf(a3Alt), session2);
	assert.match(a3Alt.text, /\bblocks=1\b/);
	assert.equal(persistedReply(service.getSnapshot().sessionPath, 'echo branch: third-alt').model, modelAlt);

	// Reopening the session and backtracking to Branch 1 tip loads S1 natively instead of tail S2.
	const sessionPath = service.getSnapshot().sessionPath;
	reopened = new AgentService(undefined, async () => true);
	await registerAntigravity(reopened);
	await reopened.init({ cwd: workspace, sessionPath });
	await reopened.switchSessionBranch(a3Main.id);
	await t.test('reopening the session restores the selected branch model before prompting', () => {
		assert.equal(reopened.getSnapshot().model, modelMain);
	});
	await reopened.prompt('echo branch: reopen-main');
	await until(() => reopened.getSnapshot().status === 'idle' && Boolean(reopened.getSnapshot().messages.find((m) => m.role === 'assistant' && m.text.includes('text=echo branch: reopen-main'))), 'reopened branch 1 continuation settles');
	const reopenedReply = reopened.getSnapshot().messages.find((m) => m.role === 'assistant' && m.text.includes('text=echo branch: reopen-main'));
	assert.equal(sessionOf(reopenedReply), session1);
	assert.match(reopenedReply.text, /\bblocks=1\b/);
	assert.equal(persistedReply(sessionPath, 'echo branch: reopen-main').model, modelMain);
});

async function createAntigravityBranchFixture(t) {
	const root = mkdtempSync(join(tmpdir(), 'pi-acp-agy-branch-settings-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	const services = [];
	t.after(async () => {
		for (const service of services) await service.dispose();
		for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	const create = async (sessionPath) => {
		const service = new AgentService(undefined, async () => true);
		services.push(service);
		await service.saveAgent({ id: 'antigravity', displayName: 'Antigravity', command: process.execPath,
			args: [FAKE_AGENT, '--gemini-dir', join(root, 'gemini')],
			env: { FAKE_ACP_SETTINGS: 'antigravity-orchestrator', FAKE_ACP_LOAD: '1', FAKE_ACP_UNIQUE_SESSIONS: '1' }, enabled: true });
		await service.init(sessionPath ? { cwd: workspace, sessionPath } : { cwd: workspace, fresh: true, agentId: 'antigravity' });
		await until(() => service.getSnapshot().agent.models?.length === 6, 'Antigravity branch fixture loads models');
		return service;
	};
	const prompt = async (service, marker) => {
		await service.prompt(`echo branch: ${marker}`);
		await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((message) => message.role === 'assistant' && message.text.includes(`text=echo branch: ${marker}`)), marker);
		return service.getSnapshot().messages.find((message) => message.role === 'assistant' && message.text.includes(`text=echo branch: ${marker}`));
	};
	const settings = (path, leafId) => {
		const entries = entriesOf(path);
		if (!leafId) return entries.filter(entry => entry.type === 'custom' && entry.customType === 'pi-desktop-agent-settings').at(-1)?.data;
		const byId = new Map(entries.filter(entry => entry.id).map(entry => [entry.id, entry]));
		for (let entry = byId.get(leafId); entry; entry = byId.get(entry.parentId)) {
			if (entry.type === 'custom' && entry.customType === 'pi-desktop-agent-settings') return entry.data;
		}
	};
	return { create, prompt, settings };
}

test('Antigravity backtracking restores model changes even when the native session is unchanged', async (t) => {
	const { create, prompt, settings } = await createAntigravityBranchFixture(t);
	const service = await create();
	await service.setModel('acp:antigravity', 'gemini-4-carbon');
	const first = await prompt(service, 'same-native original');
	const path = service.getSnapshot().sessionPath;
	await service.setModel('acp:antigravity', 'gemini-4-hydrogen');
	// No prompt follows the new model choice, so the native conversation is still
	// reusable at the earlier message, but its active model is no longer correct.
	await service.switchSessionBranch(first.id);
	await t.test('the ready snapshot restores the earlier model', () => assert.equal(service.getSnapshot().model, 'gemini-4-carbon'));
	const continued = await prompt(service, 'same-native continued');
	assert.equal(/^session=([^\s]+)/.exec(continued.text)?.[1], /^session=([^\s]+)/.exec(first.text)?.[1]);
	await t.test('warming up does not merge the later model choice into the restored branch', () => {
		assert.equal(service.getSnapshot().model, 'gemini-4-carbon');
		const persisted = entriesOf(path).find(entry => entry.type === 'message' && entry.message.role === 'assistant'
			&& entry.message.content.some(part => part.type === 'text' && part.text.includes('text=echo branch: same-native continued')));
		assert.equal(settings(path, persisted.id).model, 'gemini-4-carbon');
		assert.equal(persisted.message.model, 'gemini-4-carbon');
	});
});

test('Antigravity backtracking restores option changes even when the model and native session are unchanged', async (t) => {
	const { create, prompt, settings } = await createAntigravityBranchFixture(t);
	const service = await create();
	await service.setAgentOption('mode', 'accept-edits');
	const first = await prompt(service, 'same-native option original');
	await service.setAgentOption('mode', 'default');
	await service.switchSessionBranch(first.id);
	const mode = () => service.getSnapshot().agent.options.find(option => option.id === 'mode').currentValue;
	assert.equal(mode(), 'accept-edits', 'the first snapshot restores the target branch option');
	const continued = await prompt(service, 'same-native option continued');
	assert.equal(/^session=([^\s]+)/.exec(continued.text)?.[1], /^session=([^\s]+)/.exec(first.text)?.[1]);
	assert.equal(mode(), 'accept-edits', 'the reused native session uses the earlier option');
	assert.equal(settings(service.getSnapshot().sessionPath, continued.id).options.mode, 'accept-edits');
});

for (const legacy of ['options-only', 'no-settings']) test(`Antigravity ${legacy} branches do not borrow a sibling model when saving approval`, async (t) => {
	const { create, prompt, settings } = await createAntigravityBranchFixture(t);
	let service = await create();
	const first = await prompt(service, 'legacy original');
	const main = await prompt(service, 'legacy main');
	await service.forkAssistantMessage(first.id);
	await service.setModel('acp:antigravity', 'gemini-4-hydrogen');
	await prompt(service, 'legacy alternate');
	const path = service.getSnapshot().sessionPath;
	await service.dispose();
	// Simulate an older branch whose stored replies have no real model identity.
	// Keep parent links and the alternate branch's valid settings unchanged.
	const entries = entriesOf(path);
	const byId = new Map(entries.filter(entry => entry.id).map(entry => [entry.id, entry]));
	for (let entry = byId.get(main.id); entry; entry = byId.get(entry.parentId)) {
		if (entry.type === 'custom' && entry.customType === 'pi-desktop-agent-settings') {
			if (legacy === 'options-only') delete entry.data.model;
			else entry.customType = 'test-legacy-settings';
		}
		if (entry.type === 'message' && entry.message.role === 'assistant') entry.message.model = 'Antigravity';
	}
	writeFileSync(path, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
	service = await create(path);
	assert.equal(service.getSnapshot().model, 'gemini-4-hydrogen', 'the sibling still has a valid model choice');
	await service.switchSessionBranch(main.id);
	await t.test('the earlier branch exposes no cached sibling model', () => assert.equal(service.getSnapshot().model, ''));
	await service.setAgentOption(AGENT_APPROVAL_OPTION, 'agent');
	await t.test('approval persistence leaves the missing branch model unspecified', () => {
		assert.equal(settings(path).model, undefined);
		assert.equal(settings(path).options[AGENT_APPROVAL_OPTION], 'agent');
	});
});
