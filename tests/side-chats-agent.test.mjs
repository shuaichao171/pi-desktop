import assert from 'node:assert/strict';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { seedTestModel, TEST_MODEL_PROVIDER } from './helpers/testModel.mjs';
import { AGENT_APPROVAL_OPTION } from '../packages/shared/src/agentRuntimes.ts';

async function setup(t) {
	const root = mkdtempSync(join(tmpdir(), 'pi-side-chats-'));
	const cwd = join(root, 'workspace');
	mkdirSync(cwd);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(name => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	seedTestModel(process.env.PI_CODING_AGENT_DIR);
	const path = join(process.env.PI_CODING_AGENT_DIR, 'models.json');
	const config = JSON.parse(readFileSync(path, 'utf8'));
	const models = config.providers[TEST_MODEL_PROVIDER].models;
	models.push({ ...models[0], id: 'side-chat-test', reasoning: true });
	writeFileSync(path, JSON.stringify(config));
	const services = [];
	t.after(async () => {
		for (const service of services) await service.dispose();
		for (const [name, value] of environment) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		assert.equal(dirname(realpathSync(root)), realpathSync(tmpdir()));
		rmSync(root, { recursive: true, maxRetries: 4 });
	});
	const [{ AgentService }, { SessionManager }] = await Promise.all([
		import('../packages/agent/src/index.ts'), import('@earendil-works/pi-coding-agent'),
	]);
	const create = dialog => {
		const service = new AgentService(async () => ({ trusted: true, remember: false }), dialog);
		services.push(service);
		return service;
	};
	return { cwd, SessionManager, main: create(), create };
}

function paneOptions(parent, chat) {
	return { cwd: parent.cwd, sideChatParentId: parent.sessionId, sessionPath: chat.sessionPath, persistAgentPreference: false };
}

const entries = path => readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));

test('empty side chats are persistent, isolated by active parent and excluded from regular sessions', async t => {
	const { cwd, main, create } = await setup(t);
	await main.init({ cwd, fresh: true });
	await main.setModel(TEST_MODEL_PROVIDER, 'side-chat-test', false);
	await main.setThinkingLevel('high', false);
	const { sessionId, sessionPath } = main.getSnapshot();
	const parent = { cwd, sessionId };
	assert.equal(existsSync(sessionPath), false);
	assert.deepEqual(await main.listSideChats(parent), []);
	await assert.rejects(main.createSideChat({ ...parent, cwd: dirname(cwd) }, 'wrong'));
	await assert.rejects(main.listSideChats({ ...parent, sessionId: 'wrong' }));
	const first = await main.createSideChat(parent, '侧边聊天 1');
	const second = await main.createSideChat(parent, '侧边聊天 2');
	assert.ok(realpathSync(first.sessionPath));
	assert.notEqual(first.id, sessionId);
	assert.notEqual(first.id, second.id);
	assert.deepEqual(await main.listSideChats(parent), [first, second]);
	assert.deepEqual(await main.listSessions(cwd), []);
	assert.equal(existsSync(sessionPath), false);

	const pane = create();
	await assert.rejects(pane.init({ cwd, sessionPath: first.sessionPath }), /不属于/);
	await assert.rejects(pane.init({ cwd, sideChatParentId: sessionId }));
	await assert.rejects(pane.init({ ...paneOptions(parent, first), sideChatParentId: 'wrong' }));
	await pane.init(paneOptions(parent, first));
	assert.equal(pane.getSnapshot().sessionId, first.id);
	assert.equal(pane.getSnapshot().model, 'side-chat-test');
	assert.equal(pane.getSnapshot().thinkingLevel, 'high');
	assert.deepEqual(pane.getSnapshot().messages, []);

	await main.init({ cwd, fresh: true });
	const next = { cwd, sessionId: main.getSnapshot().sessionId };
	await assert.rejects(main.createSideChat(parent, 'stale'));
	assert.deepEqual(await main.listSideChats(next), []);
	const own = await main.createSideChat(next, 'own');
	const foreign = join(dirname(own.sessionPath), basename(first.sessionPath));
	copyFileSync(first.sessionPath, foreign);
	await assert.rejects(pane.init({ ...paneOptions(next, first), sessionPath: foreign }), /不属于/);
	const linked = join(dirname(own.sessionPath), basename(second.sessionPath));
	linkSync(second.sessionPath, linked);
	await assert.rejects(pane.init(paneOptions(parent, second)), /不属于/);
	assert.deepEqual(await main.listSideChats(next), [own]);
});

test('a pane refuses slash and extension session replacement but still permits navigating its own tree', async t => {
	const { cwd, main, create, SessionManager } = await setup(t);
	const dir = join(cwd, '.pi', 'extensions');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'side-chat-test.ts'), `
		export default function(pi) {
			pi.registerCommand('pane-nav', { handler: async (args, ctx) => {
				const [action, id] = args.split(' ');
				if (action === 'new') await ctx.newSession();
				if (action === 'fork') await ctx.fork(id);
				if (action === 'switch') await ctx.switchSession(id);
				if (action === 'tree') await ctx.navigateTree(id);
			} });
		}
	`);
	await main.init({ cwd, fresh: true });
	assert.ok(main.listSlashCommands().some(command => command.name === 'new'));
	const parent = { cwd, sessionId: main.getSnapshot().sessionId };
	const chat = await main.createSideChat(parent, '侧边聊天 1');
	const child = SessionManager.open(chat.sessionPath);
	const user = child.appendMessage({ role: 'user', content: 'test question', timestamp: Date.now() });
	child.appendMessage({ role: 'user', content: 'another question', timestamp: Date.now() });
	const pane = create();
	await pane.init(paneOptions(parent, chat));
	const run = (name, args) => pane.executeSlashCommand({ cwd, sessionId: chat.id, name, args });
	assert.ok(!pane.listSlashCommands().some(command => command.name === 'new'));
	await assert.rejects(run('new'), /不可用/);
	await assert.rejects(pane.prompt('/new'), /侧边聊天/);
	await assert.rejects(pane.newSession(), /侧边聊天/);
	await assert.rejects(pane.switchSession(main.getSnapshot().sessionPath), /侧边聊天/);
	for (const args of ['new', 'fork ' + user, 'switch other']) await assert.rejects(run('pane-nav', args), /侧边聊天/);
	await run('pane-nav', 'tree ' + user);
	assert.equal(pane.getSnapshot().sessionId, chat.id);
	assert.equal(pane.getSnapshot().sessionPath, chat.sessionPath);
	assert.equal(pane.getSnapshot().messages.length, 0);
});

test('Pi side chat snapshots the selected branch only, hides context and derives its title from its own first user line', async t => {
	const { cwd, main, create, SessionManager } = await setup(t);
	const saved = SessionManager.create(cwd);
	const assistant = content => ({ role: 'assistant', content, api: 'anthropic-messages', provider: 'anthropic', model: 'claude-sonnet-4',
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() });
	const fork = saved.appendMessage({ role: 'user', content: 'prefix' + 'a'.repeat(40_000), timestamp: Date.now() });
	saved.appendMessage(assistant([{ type: 'text', text: 'sibling transcript' }]));
	saved.branch(fork);
	saved.appendMessage({ role: 'user', content: [
		{ type: 'text', text: 'visible prompt\n\n<!-- pi-desktop:attachments-v1 -->\nattachment body' },
		{ type: 'image', mimeType: 'image/png', data: 'image-secret' },
	], timestamp: Date.now() });
	saved.appendMessage(assistant([{ type: 'text', text: 'visible reply' }, { type: 'thinking', thinking: 'hidden thought' },
		{ type: 'toolCall', name: 'unpaired', id: 'pending-tool', arguments: {} }]));
	saved.appendCustomMessageEntry('goal', 'resume work', false);
	saved.appendCustomEntry('pi-desktop-input-queue', { text: 'queued task' });
	await main.init({ cwd, sessionPath: saved.getSessionFile() });
	const parent = { cwd, sessionId: main.getSnapshot().sessionId };
	const chat = await main.createSideChat(parent, '侧边聊天 1');
	const raw = readFileSync(chat.sessionPath, 'utf8');
	assert.doesNotMatch(raw, /sibling transcript|prefix|image-secret|attachment body|hidden thought|pending-tool|resume work|queued task/);
	const child = SessionManager.open(chat.sessionPath);
	const [seed] = child.buildSessionContext().messages;
	assert.equal(seed.role, 'custom');
	assert.equal(seed.display, false);
	assert.match(seed.content, /visible prompt[\s\S]*visible reply/);
	assert.ok(seed.content.length < 32_200);
	const firstLine = '侧边问题' + '🧭'.repeat(65);
	child.appendMessage({ role: 'user', content: firstLine + '\nsecond line', timestamp: Date.now() });
	child.appendMessage(assistant([{ type: 'text', text: 'side reply' }]));
	child.appendMessage({ role: 'user', content: 'another question', timestamp: Date.now() });
	const pane = create();
	await pane.init(paneOptions(parent, chat));
	assert.deepEqual(pane.getSnapshot().messages.map(msg => msg.text), [firstLine + '\nsecond line', 'side reply', 'another question']);
	assert.equal(pane.getSnapshot().thinkingLevel, main.getSnapshot().thinkingLevel);
	assert.equal(pane.getSnapshot().model, main.getSnapshot().model);
	assert.equal((await main.listSideChats(parent))[0].title, '侧边问题' + '🧭'.repeat(52));
	assert.deepEqual((await main.listSessions(cwd)).map(session => session.path), [saved.getSessionFile()]);
	const records = entries(chat.sessionPath);
	records[0].cwd = dirname(cwd);
	writeFileSync(chat.sessionPath, records.map(entry => JSON.stringify(entry)).join('\n') + '\n');
	await assert.rejects(create().init(paneOptions(parent, chat)), /不属于/);
	assert.deepEqual(await main.listSideChats(parent), []);
});

async function until(predicate) {
	const deadline = Date.now() + 15_000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error('Agent did not reach expected state');
		await new Promise(resolve => setTimeout(resolve, 20));
	}
}

test('a busy ACP parent keeps running while its child receives context once and resumes independently', async t => {
	const { cwd, main, create } = await setup(t);
	const fake = fileURLToPath(new URL('./fixtures/acp/fake-agent.mjs', import.meta.url));
	await main.saveAgent({ displayName: 'Fake Agent', command: process.execPath, args: [fake],
		env: { FAKE_ACP_SETTINGS: 'options', FAKE_ACP_LOAD: '1', FAKE_ACP_UNIQUE_SESSIONS: '1' }, enabled: true });
	await main.init({ cwd, fresh: true, agentId: 'fake-agent' });
	await main.prompt('echo branch: parent turn');
	await until(() => main.getSnapshot().status === 'idle' && main.getSnapshot().messages.some(msg => msg.role === 'assistant'));
	await main.setModel('acp:fake-agent', 'fake-small');
	await main.setAgentOption('effort', 'high');
	await main.setAgentOption(AGENT_APPROVAL_OPTION, 'agent');
	await main.prompt('slow');
	await until(() => main.getSnapshot().messages.some(msg => msg.text === 'working'));
	const parent = { cwd, sessionId: main.getSnapshot().sessionId };
	const chat = await main.createSideChat(parent, '侧边聊天 1');
	const records = entries(chat.sessionPath);
	assert.deepEqual(records.find(entry => entry.customType === 'pi-desktop-agent').data, { agentId: 'fake-agent' });
	assert.deepEqual(records.find(entry => entry.customType === 'pi-desktop-agent-settings').data,
		{ model: 'fake-small', options: { effort: 'high', mode: 'ask', [AGENT_APPROVAL_OPTION]: 'agent' } });
	const pane = create();
	await pane.init(paneOptions(parent, chat));
	assert.deepEqual(pane.getSnapshot().messages, []);
	assert.ok(!pane.listSlashCommands().some(command => command.name === 'new'));
	await pane.prompt('echo branch: first child turn');
	await until(() => pane.getSnapshot().status === 'idle' && pane.getSnapshot().messages.some(msg => msg.role === 'assistant'));
	assert.match(pane.getSnapshot().messages.at(-1).text, /blocks=2 prefix=.*[\s\S]*parent turn[\s\S]*slow[\s\S]*first child turn/);
	assert.equal(main.getSnapshot().status, 'busy');
	assert.equal((await main.listSideChats(parent))[0].title, 'echo branch: first child turn');
	const nativeId = path => entries(path).findLast(entry => entry.customType === 'pi-desktop-agent').data.nativeSessionId;
	assert.ok(nativeId(chat.sessionPath));
	assert.notEqual(nativeId(chat.sessionPath), nativeId(main.getSnapshot().sessionPath));
	await pane.prompt('echo branch: second child turn');
	await until(() => pane.getSnapshot().status === 'idle' && pane.getSnapshot().messages.at(-1)?.role === 'assistant');
	assert.match(pane.getSnapshot().messages.at(-1).text, /blocks=1 prefix= text=echo branch: second child turn/);
	await main.abort();
	await pane.dispose();
	const dialogs = [];
	const reopened = create(async request => { dialogs.push(request); return { approved: true, scope: 'once' }; });
	await reopened.init(paneOptions(parent, chat));
	assert.equal(reopened.getSnapshot().model, 'fake-small');
	await reopened.prompt('echo branch: follow up');
	await until(() => reopened.getSnapshot().status === 'idle' && reopened.getSnapshot().messages.at(-1)?.role === 'assistant');
	assert.match(reopened.getSnapshot().messages.at(-1).text, /blocks=1 prefix= text=echo branch: follow up/);
	await reopened.prompt('please run');
	await until(() => reopened.getSnapshot().status === 'idle' && reopened.getSnapshot().activities.some(item => item.id === 'call-1'));
	assert.equal(dialogs.find(item => item.approval)?.approval.command, 'npm test');
	assert.equal(dialogs.find(item => item.approval)?.scope.sessionPath, chat.sessionPath);
	assert.ok(!main.getSnapshot().messages.some(msg => msg.text?.includes('child turn')));
});

test('ACP without session/load restores the child history but never inherits the parent auto mode', async t => {
	const { cwd, main, create } = await setup(t);
	const fake = fileURLToPath(new URL('./fixtures/acp/fake-agent.mjs', import.meta.url));
	await main.saveAgent({ displayName: 'Fake Agent', command: process.execPath, args: [fake],
		env: { FAKE_ACP_SETTINGS: 'options', FAKE_ACP_LOAD: '0' }, enabled: true });
	await main.init({ cwd, fresh: true, agentId: 'fake-agent' });
	await main.prompt('echo branch: initial question');
	await until(() => main.getSnapshot().status === 'idle' && main.getSnapshot().messages.at(-1)?.role === 'assistant');
	await main.setAgentOption('mode', 'auto');
	const parent = { cwd, sessionId: main.getSnapshot().sessionId };
	const chat = await main.createSideChat(parent, '侧边聊天 1');
	const settings = entries(chat.sessionPath).find(entry => entry.customType === 'pi-desktop-agent-settings').data.options;
	assert.equal(settings.mode, undefined);
	assert.equal(settings[AGENT_APPROVAL_OPTION], undefined);
	const pane = create();
	await pane.init(paneOptions(parent, chat));
	await pane.prompt('echo branch: side question');
	await until(() => pane.getSnapshot().status === 'idle' && pane.getSnapshot().messages.at(-1)?.role === 'assistant');
	await pane.dispose();
	const reopened = create();
	await reopened.init(paneOptions(parent, chat));
	await reopened.prompt('echo branch: next question');
	await until(() => reopened.getSnapshot().status === 'idle' && reopened.getSnapshot().messages.at(-1)?.role === 'assistant');
	assert.match(reopened.getSnapshot().messages.at(-1).text, /blocks=2 prefix=.*initial question.*side question.*next question/s);
});
