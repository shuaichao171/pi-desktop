import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

const { AntigravityUpdater, isAntigravityAutoUpdateDisabled } = await import('../packages/agent/src/acp/antigravityUpdater.ts');
const { AgentRegistry } = await import('../packages/agent/src/acp/agentRegistry.ts');

/** Create a fake `agy` executable that records each invocation to `logFile`. */
async function makeFakeAgy(root, logFile, name = 'agy') {
	const script = join(root, `${name}-impl.mjs`);
	await writeFile(script, [
		'import { appendFileSync } from "node:fs";',
		`const logFile = ${JSON.stringify(logFile)};`,
		'const mode = process.env.FAKE_UPDATE_MODE || "latest";',
		'appendFileSync(logFile, JSON.stringify({ argv: process.argv.slice(2), proxy: process.env.HTTPS_PROXY ?? null, disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null, mode }) + "\\n");',
		// Exit on a closed pipe if only the Windows wrapper can be killed.
		'if (mode === "hang") {',
		'  process.stdout.on("error", () => process.exit(1));',
		'  setInterval(() => process.stdout.write("."), 100);',
		'  setTimeout(() => process.exit(1), 10000);',
		'}',
		'else if (mode === "slow") { setTimeout(() => { process.stdout.write("✓ You are already on the latest version.\\n"); process.exit(0); }, 250); }',
		'else if (mode === "slow-compromise") { setTimeout(() => { process.stdout.write("✓ You are already on the latest version.\\n"); process.exit(0); }, 1500); }',
		'else if (mode === "fail") { process.stderr.write("network error\\n"); process.exit(1); }',
		'else if (mode === "updated") { process.stdout.write("Updated agy to 1.6.2\\n"); process.exit(0); }',
		'else if (mode === "ansi-latest") { process.stdout.write("\\u001b[32m✓\\u001b[0m You are \\u001b[1malready on the latest version\\u001b[0m.\\n"); process.exit(0); }',
		'else { process.stdout.write("✓ You are already on the latest version.\\n"); process.exit(0); }',
	].join('\n'));
	if (process.platform === 'win32') {
		const shim = join(root, `${name}.cmd`);
		await writeFile(shim, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`);
		return shim;
	}
	const bin = join(root, name);
	await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
	await chmod(bin, 0o755);
	return bin;
}

const agyAgent = (command, env = {}, extra = {}) => ({
	id: 'antigravity',
	displayName: 'Antigravity',
	command,
	args: ['acp'],
	env,
	enabled: true,
	builtin: true,
	systemProxy: 'https://www.google.com/',
	quota: 'antigravity',
	...extra,
});

async function readRuns(logFile) {
	try {
		const raw = await readFile(logFile, 'utf8');
		return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
	} catch {
		return [];
	}
}

async function waitForRuns(logFile, expectedCount, timeoutMs = 5_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const runs = await readRuns(logFile);
		if (runs.length >= expectedCount) return runs;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`timed out waiting for ${expectedCount} run(s)`);
}

function cleanHostEnv() {
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key.toUpperCase() === 'AGY_CLI_DISABLE_AUTO_UPDATE' || /^(HTTP|HTTPS|ALL)_PROXY$/i.test(key)) delete env[key];
	}
	return env;
}

test('isAntigravityAutoUpdateDisabled respects agent env precedence and Windows case-insensitivity', () => {
	assert.equal(isAntigravityAutoUpdateDisabled(undefined, {}, 'win32'), false);
	assert.equal(isAntigravityAutoUpdateDisabled({}, { agy_cli_disable_auto_update: 'true' }, 'win32'), true);
	assert.equal(isAntigravityAutoUpdateDisabled({ AGY_CLI_DISABLE_AUTO_UPDATE: 'false' }, { agy_cli_disable_auto_update: 'true' }, 'win32'), false);
	assert.equal(isAntigravityAutoUpdateDisabled({ AGY_CLI_DISABLE_AUTO_UPDATE: '   ' }, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, 'win32'), true);
	assert.equal(isAntigravityAutoUpdateDisabled({ AGY_CLI_DISABLE_AUTO_UPDATE: '1' }, {}, 'win32'), false);
	assert.equal(isAntigravityAutoUpdateDisabled({ agy_cli_disable_auto_update: 'true' }, {}, 'linux'), false);
	assert.equal(isAntigravityAutoUpdateDisabled({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, {}, 'linux'), true);
});

test('AntigravityUpdater skips non-Windows by default, non-agy executables, disabled agents, and explicit opt-outs', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pi-agy-updater-skip-'));
	try {
		const logFile = join(root, 'runs.jsonl');
		const cmd = await makeFakeAgy(root, logFile, 'agy');
		const wrapper = await makeFakeAgy(root, logFile, 'my-wrapper');
		const linuxUpdater = new AntigravityUpdater({ workDir: root, platform: 'linux', startDelayMs: 0, env: {} });
		assert.equal(linuxUpdater.schedule(agyAgent(cmd)), false);

		const enabledUpdater = new AntigravityUpdater({ workDir: root, enabled: true, startDelayMs: 0, env: {} });
		assert.equal(enabledUpdater.schedule(agyAgent(cmd, {}, { id: 'codex' })), false);
		assert.equal(enabledUpdater.schedule(agyAgent(cmd, {}, { enabled: false })), false);
		assert.equal(enabledUpdater.schedule(agyAgent(process.execPath)), false, 'non-agy executable (e.g. node in tests) is never invoked with update');
		assert.equal(enabledUpdater.schedule(agyAgent(wrapper)), false, 'custom wrapper name is never invoked with update');
		assert.equal(enabledUpdater.schedule(agyAgent(cmd, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' })), false);

		const hostOptOut = new AntigravityUpdater({ workDir: root, enabled: true, startDelayMs: 0, env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } });
		assert.equal(hostOptOut.schedule(agyAgent(cmd)), false);
		assert.deepEqual(await readRuns(logFile), []);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});

test('AntigravityUpdater runs silent update with proxy, ANSI handling, 1-hour cooldown, failure backoff, and onUpdated', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pi-agy-updater-'));
	let clock = 10_000_000;
	let updatedCount = 0;
	try {
		const logFile = join(root, 'runs.jsonl');
		const cmd = await makeFakeAgy(root, logFile);
		const updater = new AntigravityUpdater({
			workDir: join(root, 'work'),
			enabled: true,
			now: () => clock,
			env: cleanHostEnv(),
			startDelayMs: 0,
			resolveProxy: async (url) => (url === 'https://www.google.com/' ? 'http://127.0.0.1:10808' : null),
			onUpdated: () => { updatedCount += 1; },
		});

		// 1. First run: ANSI-styled "already on the latest version" -> onUpdated NOT called, 1-hour cooldown starts.
		assert.equal(updater.schedule(agyAgent(cmd, { FAKE_UPDATE_MODE: 'ansi-latest' })), true);
		assert.equal(updater.schedule(agyAgent(cmd, { FAKE_UPDATE_MODE: 'latest' })), false, 'single-flight blocks concurrent run');
		await updater.whenIdle();
		assert.equal(updatedCount, 0);

		clock += 59 * 60_000 + 59_000;
		assert.equal(updater.schedule(agyAgent(cmd, { FAKE_UPDATE_MODE: 'updated' })), false, 'blocked inside 1-hour cooldown');

		// 2. After 1 hour: an actual update triggers onUpdated.
		clock += 1_000;
		assert.equal(updater.schedule(agyAgent(cmd, { FAKE_UPDATE_MODE: 'updated' })), true);
		await updater.whenIdle();
		assert.equal(updatedCount, 1);

		// 3. After another hour: a failed run uses the shorter 15-minute backoff and does not fire onUpdated.
		clock += 60 * 60_000;
		assert.equal(updater.schedule(agyAgent(cmd, { FAKE_UPDATE_MODE: 'fail' })), true);
		await updater.whenIdle();
		assert.equal(updatedCount, 1);

		clock += 14 * 60_000;
		assert.equal(updater.schedule(agyAgent(cmd, { FAKE_UPDATE_MODE: 'latest' })), false, 'blocked inside 15-minute failure backoff');
		clock += 60_000;
		assert.equal(updater.schedule(agyAgent(cmd, { FAKE_UPDATE_MODE: 'latest' })), true);
		await updater.whenIdle();

		const runs = await readRuns(logFile);
		assert.equal(runs.length, 4);
		assert.deepEqual(runs.map((run) => run.argv), [['update'], ['update'], ['update'], ['update']]);
		assert.equal(runs[0].proxy, 'http://127.0.0.1:10808');
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});

test('AntigravityUpdater shares cooldown across restarts and prevents concurrent multi-window runs via lockfile', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pi-agy-updater-cross-'));
	let clock = 20_000_000;
	try {
		const logFile = join(root, 'runs.jsonl');
		const workDir = join(root, 'shared-work');
		const cmd = await makeFakeAgy(root, logFile);
		const hostEnv = cleanHostEnv();

		const windowA = new AntigravityUpdater({ workDir, enabled: true, now: () => clock, env: hostEnv, startDelayMs: 0 });
		const windowB = new AntigravityUpdater({ workDir, enabled: true, now: () => clock, env: hostEnv, startDelayMs: 0 });

		// Both windows trigger concurrently: the cross-process lock allows only one `agy update`.
		assert.equal(windowA.schedule(agyAgent(cmd, { FAKE_UPDATE_MODE: 'slow' })), true);
		await waitForRuns(logFile, 1);
		windowB.schedule(agyAgent(cmd, { FAKE_UPDATE_MODE: 'slow' }));
		await Promise.all([windowA.whenIdle(), windowB.whenIdle()]);
		assert.equal((await readRuns(logFile)).length, 1, 'second window skips while first holds the lock');

		// A fresh instance (simulating app restart) honors the persisted 1-hour cooldown.
		clock += 30 * 60_000;
		const restarted = new AntigravityUpdater({ workDir, enabled: true, now: () => clock, env: hostEnv, startDelayMs: 0 });
		assert.equal(restarted.schedule(agyAgent(cmd, { FAKE_UPDATE_MODE: 'latest' })), false, 'persisted cooldown survives restart');

		clock += 30 * 60_000;
		assert.equal(restarted.schedule(agyAgent(cmd, { FAKE_UPDATE_MODE: 'latest' })), true, 'runs once persisted 1-hour cooldown elapses');
		await restarted.whenIdle();
		assert.equal((await readRuns(logFile)).length, 2);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});

test('AntigravityUpdater deduplicates during stagger delay and dispose cancels pending or running updates', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pi-agy-updater-dispose-'));
	try {
		const logFile = join(root, 'runs.jsonl');
		const cmd = await makeFakeAgy(root, logFile);
		const hostEnv = cleanHostEnv();

		// Pending stagger timer is deduplicated and cancelled cleanly on dispose.
		const delayed = new AntigravityUpdater({ workDir: join(root, 'w1'), enabled: true, env: hostEnv, startDelayMs: 5_000 });
		assert.equal(delayed.schedule(agyAgent(cmd)), true);
		assert.equal(delayed.schedule(agyAgent(cmd)), false);
		delayed.dispose();
		assert.equal(delayed.schedule(agyAgent(cmd)), false);
		assert.deepEqual(await readRuns(logFile), []);

		// Wait until the hanging child is confirmed running before disposing it.
		const hanging = new AntigravityUpdater({ workDir: join(root, 'w2'), enabled: true, env: hostEnv, startDelayMs: 0, timeoutMs: 30_000 });
		assert.equal(hanging.schedule(agyAgent(cmd, { FAKE_UPDATE_MODE: 'hang' })), true);
		await waitForRuns(logFile, 1);
		hanging.dispose();
		await hanging.whenIdle();
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});

test('updater cancellation closes inherited pipes without killing a shim that already exited', async t => {
	const root = await mkdtemp(join(tmpdir(), 'pi-agy-updater-pipes-'));
	t.after(() => rm(root, { recursive: true }));
	const cmd = await makeFakeAgy(root, join(root, 'runs.jsonl'));
	let child;
	let kills = 0;
	const spawn = t.mock.method(childProcess, 'spawn', () => {
		child = Object.assign(new EventEmitter(), {
			exitCode: 0, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
			kill: () => { kills++; },
		});
		return child;
	});
	syncBuiltinESMExports();
	t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });

	for (const mode of ['dispose', 'timeout']) {
		const updater = new AntigravityUpdater({
			workDir: join(root, mode), enabled: true, env: cleanHostEnv(),
			startDelayMs: 0, timeoutMs: 20, resolveProxy: async () => null,
		});
		assert.equal(updater.schedule(agyAgent(cmd)), true);
		await new Promise(resolve => setImmediate(resolve));
		// A grandchild still owns the pipes, so 'close' need not follow 'exit'.
		child.emit('exit', 0);
		if (mode === 'dispose') updater.dispose();
		else await new Promise(resolve => setTimeout(resolve, 40));
		try {
			assert.equal(kills, 0);
			assert.equal(child.stdout.destroyed, true);
			assert.equal(child.stderr.destroyed, true);
		} finally {
			child.emit('close', 0);
			await updater.whenIdle();
		}
	}
});

test('AgentRegistry.invalidateProbe clears a cached version so the next status re-probes', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pi-registry-invalidate-'));
	try {
		const verFile = join(root, 'version.txt');
		const script = join(root, 'print-ver.mjs');
		await writeFile(verFile, '1.6.1\n');
		await writeFile(script, `import { readFileSync } from "node:fs"; process.stdout.write(readFileSync(${JSON.stringify(verFile)}, "utf8"));`);
		let cmd;
		if (process.platform === 'win32') {
			cmd = join(root, 'agy.cmd');
			await writeFile(cmd, `@ECHO off\r\n"${process.execPath}" "${script}"\r\n`);
		} else {
			cmd = join(root, 'agy');
			await writeFile(cmd, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`);
			await chmod(cmd, 0o755);
		}
		const registry = new AgentRegistry(join(root, 'desktop-agents.json'));
		registry.save({ id: 'antigravity', displayName: 'Antigravity', command: cmd, args: ['acp'], env: {}, enabled: true });
		const first = await registry.status(registry.get('antigravity'));
		assert.equal(first.version, '1.6.1');

		await writeFile(verFile, '1.6.2\n');
		assert.equal((await registry.status(registry.get('antigravity'))).version, '1.6.1', 'cached until invalidated');
		registry.invalidateProbe('antigravity');
		assert.equal((await registry.status(registry.get('antigravity'))).version, '1.6.2', 're-probed after invalidation');
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});

test('AntigravityUpdater survives a compromised lockfile during a long update without throwing uncaught exceptions', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pi-agy-updater-compromised-'));
	const uncaught = [];
	const onUncaught = (error) => { uncaught.push(error); };
	process.on('uncaughtException', onUncaught);
	try {
		const logFile = join(root, 'runs.jsonl');
		const workDir = join(root, 'work');
		const cmd = await makeFakeAgy(root, logFile);
		const updater = new AntigravityUpdater({
			workDir,
			enabled: true,
			env: cleanHostEnv(),
			startDelayMs: 0,
			timeoutMs: 10_000,
			// proper-lockfile clamps stale >= 2000ms and runs updateLock at stale / 2 = 1000ms.
			lockStaleMs: 2_000,
		});
		assert.equal(updater.schedule(agyAgent(cmd, { FAKE_UPDATE_MODE: 'slow-compromise' })), true);
		await waitForRuns(logFile, 1);
		// Remove the lockfile while the child is still running so updateLock hits ENOENT at ~1000ms.
		await rm(join(workDir, 'antigravity-update.json.lock'), { recursive: true, force: true });
		await updater.whenIdle();
		assert.deepEqual(uncaught, [], 'compromised lock must never throw an uncaught exception');
	} finally {
		process.off('uncaughtException', onUncaught);
		await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});

test('AntigravityUpdater Windows env handling suppresses nested auto-update by default and deduplicates case-differing overrides', { skip: process.platform !== 'win32' }, async () => {
	const root = await mkdtemp(join(tmpdir(), 'pi-agy-updater-win-env-'));
	try {
		const logFile = join(root, 'runs.jsonl');
		const cmd = await makeFakeAgy(root, logFile);

		// Default hidden Windows spawn injects AGY_CLI_DISABLE_AUTO_UPDATE=true into `agy update`.
		const defaultUpdater = new AntigravityUpdater({ workDir: join(root, 'w1'), enabled: true, env: cleanHostEnv(), startDelayMs: 0 });
		assert.equal(defaultUpdater.schedule(agyAgent(cmd)), true);
		await defaultUpdater.whenIdle();

		// Uppercase agent.env override replaces lowercase host env entry without leaving duplicate keys.
		const overrideUpdater = new AntigravityUpdater({
			workDir: join(root, 'w2'),
			enabled: true,
			env: { ...cleanHostEnv(), agy_cli_disable_auto_update: 'true' },
			startDelayMs: 0,
		});
		assert.equal(overrideUpdater.schedule(agyAgent(cmd, { AGY_CLI_DISABLE_AUTO_UPDATE: 'false' })), true);
		await overrideUpdater.whenIdle();

		const runs = await readRuns(logFile);
		assert.equal(runs.length, 2);
		assert.equal(runs[0].disableAutoUpdate, 'true');
		assert.equal(runs[1].disableAutoUpdate, 'false');
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});
