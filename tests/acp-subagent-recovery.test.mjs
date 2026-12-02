import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resumeInterruptedRuns } from '../packages/ui/src/interruptedRunResume.ts';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === './stateFiles' && context.parentURL?.includes('/desktop/src/main/')) return nextResolve('./stateFiles.ts', context);
		return nextResolve(specifier, context);
	},
});
const { InterruptedRunTracker, isRunningRuntime } = await import('../packages/desktop/src/main/interruptedRuns.ts');
const agentFile = fileURLToPath(new URL('./fixtures/acp/codex-children.mjs', import.meta.url));

async function until(check) {
	const end = Date.now() + 5000;
	while (Date.now() < end) {
		if (await check()) return;
		await wait(20);
	}
	assert.fail('timed out waiting for ACP child work transition');
}

async function fixture(t, initialState) {
	const dir = await mkdtemp(join(tmpdir(), 'pi-codex-unknown-'));
	const log = join(dir, 'child-work.log');
	const control = join(dir, 'report-unknown');
	const recoveryFile = join(dir, 'interrupted-runs.json');
	const tracker = new InterruptedRunTracker(recoveryFile);
	const events = [];
	const models = [];
	const vars = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(key => [key, process.env[key]]));
	process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [key, value] of vars) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 });
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	service = new AgentService(undefined, async () => true);
	service.onEvent(({ event }) => {
		if (event.type === 'model') models.push(event.agent);
		if (event.type !== 'session-runtime') return;
		events.push(event);
		tracker.update('main', { cwd: event.cwd, path: event.path, running: isRunningRuntime(event.runtime) });
	});
	await service.saveAgent({ id: 'codex', displayName: 'Codex', command: process.execPath, args: [agentFile, log, control], enabled: true });
	await service.init({ cwd: dir, fresh: true });
	await service.setSessionAgent('codex');
	await service.prompt(`delegate ${initialState} then unknown`);
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().runs.at(-1)?.status === 'completed');
	return { dir, log, control, recoveryFile, tracker, events, models, service };
}

test('an unobserved Codex child does not keep its parent active or restart it without further updates', async t => {
	for (const initialState of ['pending', 'running']) {
		for (const cleanQuit of [false, true]) {
			await t.test(`${initialState} child, ${cleanQuit ? 'clean quit' : 'crash'}`, async t => {
				const { dir, log, control, recoveryFile, tracker, events, models, service } = await fixture(t, initialState);
				const before = service.getSnapshot();
				const path = before.sessionPath;
				const runs = before.runs.map(run => [run.id, run.status]);
				assert.equal(before.agent?.hasCancellableSubagents, true);
				assert.equal(events.at(-1)?.runtime.subagentRunning, true);
				assert.deepEqual(tracker.snapshot(), [{ cwd: dir, path }], 'child work was persisted after the parent finished');
				assert.equal(service.hasRunningSessions(), true);
				assert.equal(await service.stopIdleAgents(), 0, 'confirmed child work keeps its adapter alive');

				const transitionStart = events.length;
				await writeFile(control, 'unknown');
				await until(async () => (await readFile(log, 'utf8')).includes('unknown unobserved-child'));
				await until(() => events.slice(transitionStart).some(event => event.path === path && event.runtime.subagentRunning === false));
				const after = service.getSnapshot();
				assert.equal(after.status, 'idle');
				assert.equal(after.subagentFleet?.runs.find(node => node.id === 'unobserved-child')?.state, 'paused');
				assert.equal(after.activities.find(activity => activity.id === 'codex-subagent:unobserved-child')?.status, 'interrupted');
				assert.equal(Boolean(after.agent?.hasCancellableSubagents), initialState === 'running',
					'unknown drops speculative pending work but preserves an advertised cancel control');
				assert.equal(Boolean(models.at(-1)?.hasCancellableSubagents), initialState === 'running');
				assert.equal(after.sessionRuntimes.find(item => item.path === path)?.runtime.subagentRunning, false);
				assert.equal(service.hasRunningSessions(), false);
				assert.deepEqual(after.runs.map(run => [run.id, run.status]), runs, 'unknown does not reopen or cancel the completed parent');
				assert.ok(!after.messages.some(message => message.systemKind === 'subagent-notify'), 'unknown is not a completion or failure notice');
				assert.deepEqual(tracker.snapshot(), [], 'runtime events clear recovery even when the stop control remains available');

				if (cleanQuit) tracker.freeze();
				// Read before releasing the service, as a new process would after a crash.
				const next = new InterruptedRunTracker(recoveryFile);
				const sent = [], selected = [];
				const result = await resumeInterruptedRuns(next.take(), {
					current: () => ({ cwd: dir, path }),
					select: async (...args) => { selected.push(args); return true; },
					send: async text => { sent.push(text); },
				});
				assert.deepEqual(result, { resumed: [], failed: [] });
				assert.deepEqual(sent, [], 'no automatic continue prompt is sent for unknown work');
				assert.deepEqual(selected, []);
				assert.equal(await service.stopIdleAgents(), 1, 'unknown work no longer prevents automatic adapter cleanup');
				assert.equal(Boolean(service.getSnapshot().agent?.hasCancellableSubagents), false, 'cleanup removes stale cancellation availability from the snapshot');
				assert.equal(Boolean(models.at(-1)?.hasCancellableSubagents), false, 'cleanup publishes the unavailable stop control to the renderer');
				assert.deepEqual(new InterruptedRunTracker(recoveryFile).take(), []);
			});
		}
	}
});
