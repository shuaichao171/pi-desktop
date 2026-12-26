import assert from 'node:assert/strict';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { listenForFetch } from './fixtures/loopback-http.mjs';
import { fileURLToPath } from 'node:url';
import { seedTestModel, TEST_MODEL_ID, TEST_MODEL_PROVIDER } from './helpers/testModel.mjs';
import { AGENT_APPROVAL_OPTION } from '../packages/shared/src/agentRuntimes.ts';

async function setup(t, baseUrl) {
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
	models.push({ ...models[0], id: 'text-only', input: ['text'] });
	if (baseUrl) config.providers[TEST_MODEL_PROVIDER].baseUrl = baseUrl;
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

test('a parent switch while saving a side chat leaves no failed tab or transcript behind', async t => {
	const { cwd, main, SessionManager } = await setup(t);
	const { createSideChatFile, sideDirectory } = await import('../packages/agent/src/sideChats.ts');
	await main.init({ cwd, fresh: true });
	const parent = { cwd, sessionId: main.getSnapshot().sessionId };
	const existing = await main.createSideChat(parent, 'existing');
	let checks = 0;
	await assert.rejects(createSideChatFile(parent, 'lost', {
		manager: SessionManager.inMemory(cwd), attachments: () => [], thinkingLevel: 'off', agent: null,
	}, () => '', () => {
		if (++checks === 2) throw new Error('主会话已切换');
	}), /主会话已切换/);
	assert.deepEqual(await main.listSideChats(parent), [existing]);
	assert.deepEqual(await readdir(await sideDirectory(parent, false)), [basename(existing.sessionPath)]);
});

test('an interrupted side chat write removes only its own unfinished file and allows retry', async t => {
	const { cwd, main } = await setup(t);
	await main.init({ cwd, fresh: true });
	const parent = { cwd, sessionId: main.getSnapshot().sessionId };
	const existing = await main.createSideChat(parent, 'existing');
	const handle = await open(existing.sessionPath, 'r');
	const prototype = Object.getPrototypeOf(handle);
	await handle.close();
	const write = prototype.writeFile;
	const fault = t.mock.method(prototype, 'writeFile', async function (data, options) {
		if (!Array.isArray(data)) return write.call(this, data, options);
		await write.call(this, data[0]);
		throw new Error('partial side chat save');
	});
	try { await assert.rejects(main.createSideChat(parent, 'partial'), /partial side chat save/); }
	finally { fault.mock.restore(); }
	assert.deepEqual(await readdir(dirname(existing.sessionPath)), [basename(existing.sessionPath)]);
	const retry = await main.createSideChat(parent, 'retry');
	assert.deepEqual(await main.listSideChats(parent), [existing, retry]);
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
		{ type: 'image', mimeType: 'image/png', data: 'invalid-image-secret!' },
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
	// Before media snapshots, side chats had no offset metadata and used a string context.
	const legacy = entries(chat.sessionPath);
	delete legacy[1].data.seedBytes;
	writeFileSync(chat.sessionPath, legacy.map(entry => JSON.stringify(entry)).join('\n') + '\n');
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

const tinyImage = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const image = (data = tinyImage) => ({ kind: 'image', mimeType: 'image/png', data, name: 'source.png' });
const attachment = text => ({ kind: 'text', name: '引用.txt', text, mimeType: 'text/plain' });

test('a 40,000-character answer does not evict the last user attachments or revive compacted and sibling images', async t => {
	const { cwd, main, SessionManager } = await setup(t);
	const saved = SessionManager.create(cwd);
	const question = (body, data) => saved.appendMessage({ role: 'user', timestamp: Date.now(), content: [
		{ type: 'text', text: 'question\n\n<!-- pi-desktop:attachments-v1 -->\n<attached-file name="a.txt" mime="text/plain" length="'
			+ body.length + '">\n' + body + '\n</attached-file>\n' },
		{ type: 'image', mimeType: 'image/png', data },
	] });
	const fork = question('compacted body', 'Y29tcGFjdGVk');
	question('sibling body', 'c2libGluZw==');
	saved.branch(fork);
	const kept = question('active body', tinyImage);
	saved.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'start' + 'x'.repeat(40_000) + 'end' }],
		api: 'openai-completions', provider: TEST_MODEL_PROVIDER, model: TEST_MODEL_ID,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() });
	saved.appendCompaction('earlier summary', kept, 1234);
	await main.init({ cwd, sessionPath: saved.getSessionFile() });
	const chat = await main.createSideChat({ cwd, sessionId: main.getSnapshot().sessionId }, '侧边聊天');
	const [seed] = SessionManager.open(chat.sessionPath).buildSessionContext().messages;
	assert.deepEqual(seed.content.filter(part => part.type === 'image').map(part => part.data), [tinyImage]);
	const text = seed.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
	assert.match(text, /active body.*xend/s);
	assert.doesNotMatch(text, /start|compacted body|sibling body/);
});

test('Pi delivers the saved image and file to a local model on reopen, skips images on text-only models and indexes past large snapshots', async t => {
	const received = [];
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		received.push(body);
		response.writeHead(200, { 'content-type': 'text/event-stream' });
		const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({ id: 'local', object: 'chat.completion.chunk',
			model: body.model, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
		response.end(frame({ role: 'assistant', content: 'OK' }, null) + frame({}, 'stop') + 'data: [DONE]\n\n');
	});
	await listenForFetch(server);
	t.after(() => { server.closeAllConnections(); server.close(); });
	const { cwd, main, create } = await setup(t, 'http://127.0.0.1:' + server.address().port + '/v1');
	const send = async (service, text, files) => {
		const previous = received.length;
		await service.prompt(text, undefined, files);
		await until(() => received.length > previous && service.getSnapshot().status === 'idle');
		return received.at(-1).messages.filter(message => message.role === 'user').flatMap(message =>
			typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content);
	};
	await main.init({ cwd, fresh: true });
	await main.setModel(TEST_MODEL_PROVIDER, TEST_MODEL_ID, false);
	// Keep each fixture under Pi's auto-resize threshold while the total exceeds a single-image budget.
	const data = [1, 2, 3, 4, 5].map(value => Buffer.concat([Buffer.from(tinyImage, 'base64'), Buffer.alloc(2_200_000, value)]).toString('base64'));
	const source = join(cwd, 'local-only.txt');
	writeFileSync(source, 'do not open the source');
	const original = await send(main, '请看附件', [...data.map(image), { ...attachment('already attached content'), mimeType: 'text/x-pi-file-reference',
		source: { kind: 'file', workspace: cwd, path: source } }]);
	assert.deepEqual(original.filter(block => block.type === 'image_url').map(block => block.image_url.url.length),
		data.map(content => content.length + 'data:image/png;base64,'.length));
	const parent = { cwd, sessionId: main.getSnapshot().sessionId };
	const chat = await main.createSideChat(parent, '侧边聊天 1');
	assert.ok(readFileSync(chat.sessionPath).length > 14_000_000);
	const pane = create();
	await pane.init(paneOptions(parent, chat));
	assert.deepEqual(pane.getSnapshot().messages, []);
	const check = (blocks, vision) => {
		const images = blocks.filter(part => part.type === 'image_url');
		const text = blocks.filter(part => part.type === 'text').map(part => part.text).join('\n');
		assert.equal(images.length, vision ? data.length : 0);
		if (vision) assert.ok(images.every((image, index) => image.image_url.url === 'data:image/png;base64,' + data[index]));
		assert.match(text, /引用\.txt[\s\S]*already attached content/);
		assert.doesNotMatch(text, /local-only\.txt|do not open the source/);
	};
	check(await send(pane, '读取大图'), true);
	assert.equal((await main.listSideChats(parent))[0].title, '读取大图');
	await pane.setModel(TEST_MODEL_PROVIDER, 'text-only');
	check(await send(pane, '只看正文'), false);
	await pane.dispose();
	const reopened = create();
	await reopened.init(paneOptions(parent, chat));
	await reopened.setModel(TEST_MODEL_PROVIDER, TEST_MODEL_ID);
	check(await send(reopened, '再次读取图片'), true);
	assert.ok(!reopened.getSnapshot().messages.some(message => message.text === '请看附件'));
});

for (const vision of [true, false]) test('ACP delivers side attachments only to supported inputs, including cold recovery (vision=' + vision + ')', async t => {
	const { cwd, main, create } = await setup(t);
	const adapter = join(cwd, 'capture-agent.mjs'), log = join(cwd, 'received.jsonl');
	writeFileSync(adapter, `
		import { appendFileSync } from 'node:fs';
		import { createInterface } from 'node:readline';
		const send = payload => console.log(JSON.stringify({ jsonrpc: '2.0', ...payload }));
		createInterface({ input: process.stdin }).on('line', line => {
			const { method, id, params } = JSON.parse(line);
			if (id === undefined) return;
			let result = {};
			if (method === 'initialize') result = { protocolVersion: 1, authMethods: [],
				agentCapabilities: { loadSession: false, promptCapabilities: { image: ${vision} } } };
			if (method === 'session/new') result = { sessionId: 'native-' + process.pid };
			if (method === 'session/prompt') {
				appendFileSync(process.argv[2], JSON.stringify(params.prompt) + '\\n');
				send({ method: 'session/update', params: { sessionId: params.sessionId,
					update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } } } });
				result = { stopReason: 'end_turn' };
			}
			send({ id, result });
		});
	`);
	await main.saveAgent({ displayName: 'Capture', command: process.execPath, args: [adapter, log], enabled: true });
	await main.init({ cwd, fresh: true, agentId: 'capture' });
	const send = async (service, text, files) => {
		const count = existsSync(log) ? entries(log).length : 0;
		await service.prompt(text, undefined, files);
		await until(() => existsSync(log) && entries(log).length > count && service.getSnapshot().status === 'idle');
		return entries(log).at(-1);
	};
	await send(main, 'initial question', [attachment('parent body'), image()]);
	const parent = { cwd, sessionId: main.getSnapshot().sessionId };
	const chat = await main.createSideChat(parent, '侧边聊天 1');
	const pane = create();
	await pane.init(paneOptions(parent, chat));
	const first = await send(pane, 'first question');
	const textOf = blocks => blocks.filter(item => item.type === 'text').map(item => item.text).join('\n');
	const imagesOf = blocks => blocks.filter(item => item.type === 'image').map(item => item.data);
	assert.match(textOf(first), /initial question.*引用\.txt.*parent body.*first question/s);
	assert.deepEqual(imagesOf(first), vision ? [tinyImage] : []);
	const second = await send(pane, 'second question', [attachment('child body')]);
	assert.doesNotMatch(textOf(second), /parent body/);
	assert.deepEqual(imagesOf(second), []);
	await pane.dispose();
	const reopened = create();
	await reopened.init(paneOptions(parent, chat));
	const resumed = await send(reopened, 'third question');
	assert.match(textOf(resumed), /parent body.*first question.*second question.*child body.*third question/s);
	assert.deepEqual(imagesOf(resumed), vision ? [tinyImage] : []);
	assert.ok(!reopened.getSnapshot().messages.some(message => message.text === 'initial question'));
	assert.equal((await main.listSideChats(parent))[0].title, 'first question');
});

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
