/// <reference path="../types/proper-lockfile.d.ts" />
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lockSync } from 'proper-lockfile';
import type { UiAgentConfig } from '@pidesktop/shared';
import { killProcessTree } from '../shellInterrupt.ts';
import { agentProxyProbeUrl, resolveAgentSystemProxy, withSystemProxy } from './agentProxy.ts';
import { isAntigravityExecutable, mergeProcessEnv, resolveCommand, spawnResolved, withAgentSearchPath } from './command.ts';

/**
 * Silent, throttled background updater for the Antigravity CLI (`agy update`)
 * on Windows. Because hidden `agy` invocations disable its built-in 15-minute
 * auto-updater (which otherwise flashes a Windows Terminal window), creating a
 * fresh Antigravity conversation schedules a silent `agy update` check after a
 * short stagger delay so it neither blocks startup nor races `agy acp`.
 */

const AGY_DISABLE_AUTO_UPDATE_VAR = 'AGY_CLI_DISABLE_AUTO_UPDATE';
const STATE_FILE_NAME = 'antigravity-update.json';
const DEFAULT_COOLDOWN_MS = 60 * 60_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_START_DELAY_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 90_000;
const OUTPUT_LIMIT = 64 * 1024;
// CSI / OSC escape sequences (same pattern as AgentInstallService).
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const NO_UPDATE_PATTERN = /\balready on the latest version\b|\bup[- ]to[- ]date\b/i;

interface PersistedUpdateState {
	lastFinishedAt: number;
	lastOutcome: 'success' | 'failed';
}

export interface AntigravityUpdaterDeps {
	/** Working directory for the short-lived `agy update` process and cross-window state/lock files. */
	workDir: string;
	now?: () => number;
	platform?: NodeJS.Platform;
	/** Defaults to `platform === 'win32'` (macOS/Linux retain native `agy acp` auto-update). */
	enabled?: boolean;
	env?: NodeJS.ProcessEnv;
	/** Minimum interval after a successful check before running another (default 1 hour). */
	cooldownMs?: number;
	/** Shorter retry backoff after a failed check (capped to `cooldownMs`). */
	failureCooldownMs?: number;
	/** Stagger delay before spawning so `agy update` does not race `agy acp` startup. */
	startDelayMs?: number;
	timeoutMs?: number;
	/** Override lockfile stale threshold (primarily for tests exercising compromised-lock handling). */
	lockStaleMs?: number;
	resolveProxy?: (url?: string) => Promise<string | null>;
	/** Called when `agy update` exits 0 and appears to have installed a newer version. */
	onUpdated?: () => void;
}

function readEnv(env: NodeJS.ProcessEnv | undefined, name: string, platform: NodeJS.Platform): string | undefined {
	if (!env) return undefined;
	if (platform !== 'win32') return env[name];
	let found: string | undefined;
	for (const [key, value] of Object.entries(env)) {
		if (key.toUpperCase() === name.toUpperCase()) found = value;
	}
	return found;
}

/** True when the user explicitly disabled `agy` auto-updates in agent or host env. */
export function isAntigravityAutoUpdateDisabled(
	agentEnv: Record<string, string> | undefined,
	hostEnv: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const fromAgent = readEnv(agentEnv, AGY_DISABLE_AUTO_UPDATE_VAR, platform);
	const effective = fromAgent !== undefined && fromAgent.trim() !== ''
		? fromAgent
		: readEnv(hostEnv, AGY_DISABLE_AUTO_UPDATE_VAR, platform);
	return effective?.trim() === 'true';
}

export class AntigravityUpdater {
	private readonly deps: Required<Omit<AntigravityUpdaterDeps, 'onUpdated' | 'lockStaleMs'>> & Pick<AntigravityUpdaterDeps, 'onUpdated' | 'lockStaleMs'>;
	private readonly stateFile: string;
	private workDirReady = false;
	private disposed = false;
	private delayTimer: ReturnType<typeof setTimeout> | null = null;
	private inflight: Promise<boolean> | null = null;
	private activeChild: ChildProcess | null = null;
	private lastState: PersistedUpdateState | null = null;

	constructor(deps: AntigravityUpdaterDeps) {
		const platform = deps.platform ?? process.platform;
		const cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
		this.deps = {
			workDir: deps.workDir,
			now: deps.now ?? Date.now,
			platform,
			enabled: deps.enabled ?? platform === 'win32',
			env: deps.env ?? process.env,
			cooldownMs,
			failureCooldownMs: Math.min(deps.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS, cooldownMs),
			startDelayMs: deps.startDelayMs ?? DEFAULT_START_DELAY_MS,
			timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			lockStaleMs: deps.lockStaleMs,
			resolveProxy: deps.resolveProxy ?? resolveAgentSystemProxy,
			onUpdated: deps.onUpdated,
		};
		this.stateFile = join(this.deps.workDir, STATE_FILE_NAME);
	}

	/**
	 * Schedule a silent background `agy update` when eligible (enabled, agent active
	 * and pointing at `agy`, not explicitly disabled by user env, no active/pending
	 * run, cooldown elapsed). Returns true if a run was scheduled (or started when delay is 0).
	 */
	schedule(agent: UiAgentConfig): boolean {
		if (this.disposed || !this.deps.enabled) return false;
		if (agent.id !== 'antigravity' || !agent.enabled) return false;
		if (!isAntigravityExecutable(agent.command.trim(), this.deps.platform)) return false;
		if (isAntigravityAutoUpdateDisabled(agent.env, this.deps.env, this.deps.platform)) return false;
		if (this.delayTimer || this.inflight) return false;
		if (this.inCooldown()) return false;

		const snapshot: UiAgentConfig = { ...agent, args: [...agent.args], ...(agent.env ? { env: { ...agent.env } } : {}) };
		const launch = () => {
			this.delayTimer = null;
			if (this.disposed || this.inflight || this.inCooldown()) return;
			const run = this.runUpdate(snapshot).finally(() => {
				if (this.inflight === run) this.inflight = null;
			});
			this.inflight = run;
		};
		if (this.deps.startDelayMs <= 0) {
			launch();
		} else {
			this.delayTimer = setTimeout(launch, this.deps.startDelayMs);
			this.delayTimer.unref?.();
		}
		return true;
	}

	/** Wait for any currently running update check to finish (primarily for tests). */
	whenIdle(): Promise<void> {
		return this.inflight ? this.inflight.then(() => undefined) : Promise.resolve();
	}

	/** Cancel any pending timer and terminate an in-flight update process. */
	dispose(): void {
		this.disposed = true;
		if (this.delayTimer) {
			clearTimeout(this.delayTimer);
			this.delayTimer = null;
		}
		const child = this.activeChild;
		if (child) {
			this.activeChild = null;
			this.stopChild(child);
		}
	}

	private stopChild(child: ChildProcess): void {
		// A shim may have exited while a descendant still holds its pipes.
		// Don't target the old PID or keep the host alive waiting for EOF.
		if (child.exitCode === null && child.signalCode === null) {
			if (child.pid) killProcessTree(child.pid, child);
			else child.kill();
		}
		child.stdout?.destroy();
		child.stderr?.destroy();
	}

	private ensureWorkDir(): void {
		if (this.workDirReady) return;
		mkdirSync(this.deps.workDir, { recursive: true });
		this.workDirReady = true;
	}

	private readPersistedState(): PersistedUpdateState | null {
		try {
			const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<PersistedUpdateState>;
			if (
				typeof parsed?.lastFinishedAt === 'number'
				&& Number.isFinite(parsed.lastFinishedAt)
				&& (parsed.lastOutcome === 'success' || parsed.lastOutcome === 'failed')
			) {
				return { lastFinishedAt: parsed.lastFinishedAt, lastOutcome: parsed.lastOutcome };
			}
		} catch { /* missing or unreadable */ }
		return null;
	}

	private recordState(outcome: 'success' | 'failed'): void {
		const state: PersistedUpdateState = { lastFinishedAt: this.deps.now(), lastOutcome: outcome };
		this.lastState = state;
		const temp = `${this.stateFile}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
		try {
			this.ensureWorkDir();
			writeFileSync(temp, `${JSON.stringify(state)}\n`, 'utf8');
			renameSync(temp, this.stateFile);
		} catch {
			try { rmSync(temp, { force: true }); } catch { /* best effort */ }
		}
	}

	private effectiveState(): PersistedUpdateState | null {
		const disk = this.readPersistedState();
		if (disk && (!this.lastState || disk.lastFinishedAt >= this.lastState.lastFinishedAt)) {
			this.lastState = disk;
		}
		return this.lastState;
	}

	private inCooldown(): boolean {
		const state = this.effectiveState();
		if (!state) return false;
		const limit = state.lastOutcome === 'success' ? this.deps.cooldownMs : this.deps.failureCooldownMs;
		const elapsed = this.deps.now() - state.lastFinishedAt;
		return elapsed >= 0 && elapsed < limit;
	}

	private tryAcquireCrossProcessLock(): (() => void) | null {
		try {
			this.ensureWorkDir();
			const stale = this.deps.lockStaleMs ?? Math.max(10_000, this.deps.timeoutMs + 30_000);
			return lockSync(this.stateFile, {
				realpath: false,
				stale,
				// Held across async proxy lookup and child execution: never throw an
				// uncaught ECOMPROMISED into the event loop if the lock file is removed
				// or goes stale across sleep/hibernate.
				onCompromised: () => {},
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ELOCKED') return null;
			// Unexpected filesystem error: fail open for the current process only if not locked.
			return () => {};
		}
	}

	private async runUpdate(agent: UiAgentConfig): Promise<boolean> {
		let releaseLock: (() => void) | null = null;
		let attempted = false;
		try {
			releaseLock = this.tryAcquireCrossProcessLock();
			if (!releaseLock) return false;
			// Re-check cooldown after acquiring the lock in case another window just finished.
			if (this.disposed || this.inCooldown()) return false;

			const proxy = await this.deps.resolveProxy(agentProxyProbeUrl(agent, this.deps.env));
			if (this.disposed) return false;
			const base = withAgentSearchPath(mergeProcessEnv(this.deps.env, agent.env, this.deps.platform));
			const env = withSystemProxy(base, proxy, this.deps.platform);
			const resolved = resolveCommand(agent.command, env);
			if (!resolved || !isAntigravityExecutable(resolved, this.deps.platform)) return false;

			attempted = true;
			const result = await new Promise<{ code: number | null; output: string }>((resolve) => {
				// On Windows, `spawnResolved` with `windowsHide: true` also sets
				// `AGY_CLI_DISABLE_AUTO_UPDATE=true` unless explicitly overridden, so
				// explicit `agy update` never spawns a nested visible auto-updater window.
				const child = spawnResolved(resolved, ['update'], {
					cwd: this.deps.workDir,
					env,
					stdio: ['ignore', 'pipe', 'pipe'],
					windowsHide: true,
					detached: this.deps.platform !== 'win32',
				});
				this.activeChild = child;
				let output = '';
				let settled = false;
				const finish = (code: number | null) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					if (this.activeChild === child) this.activeChild = null;
					resolve({ code, output });
				};
				const timer = setTimeout(() => {
					if (this.activeChild === child) this.stopChild(child);
					finish(null);
				}, this.deps.timeoutMs);
				timer.unref?.();
				const collect = (chunk: string) => { if (output.length < OUTPUT_LIMIT) output += chunk; };
				child.stdout?.setEncoding('utf8');
				child.stdout?.on('data', collect);
				child.stderr?.setEncoding('utf8');
				child.stderr?.on('data', collect);
				child.once('error', () => finish(null));
				child.once('close', (code) => finish(code));
			});
			if (this.disposed) return false;

			const ok = result.code === 0;
			this.recordState(ok ? 'success' : 'failed');
			const cleanOutput = result.output.replace(ANSI, '');
			if (ok && !NO_UPDATE_PATTERN.test(cleanOutput)) {
				this.deps.onUpdated?.();
			}
			return ok;
		} catch {
			if (!this.disposed && attempted) this.recordState('failed');
			return false;
		} finally {
			if (releaseLock) {
				try { releaseLock(); } catch { /* already released or gone */ }
			}
		}
	}
}
