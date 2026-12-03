import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

test('input prewarm reuses the active empty conversation and refuses stale or started scopes', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-input-prewarm-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(name => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	service = new AgentService(undefined, async () => ({ optionId: 'yes' }));
	const scope = () => { const { cwd, sessionId, sessionPath } = service.getSnapshot(); return { cwd, sessionId, sessionPath }; };
	await service.init({ cwd: workspace, fresh: true });
	assert.equal(service.prewarmSession(scope()), false, 'native runtime is already ready');
	await service.saveAgent({ displayName: 'Prewarm Agent', command: process.execPath,
		args: [fileURLToPath(new URL('./fixtures/acp/fake-agent.mjs', import.meta.url))], env: { FAKE_ACP_LOAD: '1' }, enabled: true });
	await service.setSessionAgent('prewarm-agent');
	assert.equal(await service.stopIdleAgents(), 1, 'release the initial agent so typing must actually start it');
	const original = scope();
	assert.equal(service.prewarmSession({ ...original, sessionId: 'stale-session' }), false);
	assert.equal(service.prewarmSession({ ...original, cwd: join(root, 'elsewhere') }), false);
	assert.equal(await service.stopIdleAgents(), 0, 'stale intent did not start a process');
	assert.equal(service.prewarmSession(original), true);
	assert.equal(service.prewarmSession(original), true, 'duplicate intent reuses the same runtime');
	assert.deepEqual(scope(), original, 'no new conversation or navigation');
	assert.equal(service.getSnapshot().messages.length, 0, 'prewarm does not send input');
	await service.prompt('hello');
	const deadline = Date.now() + 15000;
	while (service.getSnapshot().status !== 'idle') {
		assert.ok(Date.now() < deadline, 'fake agent completes the turn');
		await new Promise(resolve => setTimeout(resolve, 20));
	}
	assert.equal(service.prewarmSession(scope()), false, 'started conversations are not speculative warmup targets');
	assert.equal(service.getSnapshot().messages.filter(message => message.role === 'user').length, 1);
	await service.newSession();
	assert.equal(service.prewarmSession(original), false, 'old scope cannot warm the newly selected session');
});
