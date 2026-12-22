import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('reply tokens are joined into few updates without losing text, order or snapshot consistency', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'pi-reply-stream-'));
	const cwd = join(root, 'project');
	await mkdir(cwd);
	const saved = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((key) => [key, process.env[key]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	const { AgentService } = await import('../packages/agent/src/index.ts');
	const service = new AgentService();
	t.after(async () => {
		await service.dispose();
		for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value;
		await rm(root, { recursive: true, force: true });
	});
	const events = [];
	service.onEvent((envelope) => events.push(envelope));
	await service.init({ cwd, fresh: true });
	const agent = service.active;
	const message = (text) => ({ role: 'assistant', content: text ? [{ type: 'text', text }] : [], timestamp: 1, stopReason: 'stop' });
	const token = (delta) => agent.onSessionEvent({ type: 'message_update', message: message(''), assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta, partial: message('') } });
	const deltas = () => events.filter(({ event }) => event.type === 'assistant-delta').map(({ event }) => event.delta);

	events.length = 0;
	agent.onSessionEvent({ type: 'message_start', message: message('') });
	token('a');
	assert.deepEqual(deltas(), ['a'], 'the first token is shown at once');
	const words = Array.from({ length: 200 }, (_, index) => `${index} `);
	for (const word of words) token(word);
	assert.equal(deltas().length, 1);

	// A window that opens now replays every event after its snapshot.
	const snapshot = service.getSnapshot();
	await delay(120);
	assert.deepEqual(deltas(), ['a', words.join('')]);
	const later = events.filter(({ sequence, event }) => sequence > snapshot.sequence && event.type === 'assistant-delta').map(({ event }) => event.delta).join('');
	assert.equal(snapshot.messages.at(-1).text + later, `a${words.join('')}`);

	// Another event may not overtake waiting tokens.
	await delay(80);
	token('b'); token('c');
	agent.onSessionEvent({ type: 'tool_execution_start', toolCallId: 'tool', toolName: 'read', args: { path: 'a.txt' } });
	assert.deepEqual(events.slice(-3).map(({ event }) => event.type), ['assistant-delta', 'assistant-delta', 'tool']);
	token('d');
	const full = `a${words.join('')}bcd`;
	agent.onSessionEvent({ type: 'message_end', message: message(full) });
	assert.deepEqual(events.map(({ event }) => event.type).filter((type) => type.startsWith('assistant-')).slice(-2), ['assistant-delta', 'assistant-end']);
	assert.equal(deltas().join(''), full);
	assert.equal(service.getSnapshot().messages.at(-1).text, full);
	const count = events.length;
	await delay(80);
	assert.equal(events.slice(count).filter(({ event }) => event.type === 'assistant-delta').length, 0, 'nothing is delivered twice');

	// An interrupted reply keeps the tokens that were still waiting.
	agent.onSessionEvent({ type: 'message_start', message: message('') });
	token('partial '); token('answer');
	agent.onSessionEvent({ type: 'message_start', message: message('') });
	assert.equal(events.findLast(({ event }) => event.type === 'assistant-end').event.text, 'partial answer');
});
