// B6 未聚焦降频轮询：纯逻辑（聚焦双档间隔 + 空闲截止）+ 应用点约定。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import * as polling from '../packages/ui/src/focusAwarePolling.ts';
const { FOCUS_AWARE_POLL_DEFAULTS, focusAwarePollDelayMs, focusRegainedDelayMs } = polling;

// Drive the real scheduler without changing process globals or waiting on wall time.
function mountPoll(interval, options) {
	const ts = createRequire(new URL('../packages/ui/package.json', import.meta.url))('typescript');
	const source = ts.transpileModule(readFileSync(new URL('../packages/ui/src/focusStore.ts', import.meta.url), 'utf8'), {
		compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
	}).outputText;
	let now = 0, timer, cleanup, calls = 0;
	const events = {}, exports = {};
	const react = { useRef: current => ({ current }), useEffect: effect => { cleanup = effect(); } };
	runInNewContext(source, {
		exports, require: name => name === 'react' ? react : polling,
		window: { addEventListener(name, handler) { events[name] = handler; } }, document: { hasFocus: () => true },
		Date: { now: () => now },
		setTimeout(fn, delay) {
			assert.ok(!timer, 'only one timer may be pending');
			assert.ok(delay > 0 && delay <= 2 ** 31 - 1, 'delay must fit in a browser timer: ' + delay);
			return timer = { fn, at: now + delay };
		},
		clearTimeout(id) { if (id === timer) timer = undefined; },
	});
	exports.useFocusAwarePoll(() => calls++, interval, options);
	return {
		...events, calls: () => calls, pending: () => Boolean(timer), dispose: cleanup,
		advance(ms) {
			const until = now + ms;
			while (timer && timer.at <= until) {
				const { fn, at } = timer;
				timer = undefined;
				now = at;
				fn();
			}
			now = until;
		},
	};
}

test('long provider refresh intervals survive timer limits and refocusing without an early request', () => {
	const interval = 100_800 * 60_000;
	const poll = mountPoll(interval);
	poll.advance(60_000);
	poll.blur();
	poll.advance(60_000);
	poll.focus();
	poll.advance(interval - 120_001);
	assert.equal(poll.calls(), 0);
	poll.advance(1);
	assert.equal(poll.calls(), 1);
	poll.dispose();
	assert.equal(poll.pending(), false);
});

test('a scheduled tick beyond the idle cutoff stays paused until the next focus', () => {
	const poll = mountPoll(5 * 60_000);
	poll.blur();
	poll.advance(15 * 60_000);
	assert.equal(poll.calls(), 0);
	assert.equal(poll.pending(), false);
	poll.focus();
	assert.equal(poll.calls(), 1);
	poll.advance(5 * 60_000);
	assert.equal(poll.calls(), 2);
	poll.dispose();
});

test('focused windows poll at the base interval', () => {
	assert.equal(focusAwarePollDelayMs(60_000, { focused: true, unfocusedMs: 0 }), 60_000);
	assert.equal(focusAwarePollDelayMs(1_000, { focused: true, unfocusedMs: 999_999 }), 1_000, 'focus ignores idle time');
});

test('unfocused windows stretch the interval by the multiplier', () => {
	assert.equal(focusAwarePollDelayMs(60_000, { focused: false, unfocusedMs: 1_000 }), 180_000);
	assert.equal(focusAwarePollDelayMs(60_000, { focused: false, unfocusedMs: 1_000 }, { unfocusedMultiplier: 5 }), 300_000);
	assert.equal(focusAwarePollDelayMs(60_000, { focused: false, unfocusedMs: 1_000 }, { unfocusedMultiplier: 0.5 }), 60_000, 'multipliers below one clamp to the base interval');
});

test('a non-finite multiplier falls back to the default instead of scheduling immediately', () => {
	// Math.max(1, NaN) = NaN 会让 setTimeout 立即触发；非有限倍率按默认值处理。
	assert.equal(focusAwarePollDelayMs(60_000, { focused: false, unfocusedMs: 1_000 }, { unfocusedMultiplier: Number.NaN }), 180_000);
	assert.equal(focusAwarePollDelayMs(60_000, { focused: false, unfocusedMs: 1_000 }, { unfocusedMultiplier: Number.POSITIVE_INFINITY }), 180_000);
});

test('sustained unfocused time pauses the poll at the idle cutoff', () => {
	const justBefore = FOCUS_AWARE_POLL_DEFAULTS.idleCutoffMs - 1;
	assert.equal(focusAwarePollDelayMs(60_000, { focused: false, unfocusedMs: justBefore }), 180_000);
	assert.equal(focusAwarePollDelayMs(60_000, { focused: false, unfocusedMs: FOCUS_AWARE_POLL_DEFAULTS.idleCutoffMs }), null, 'null pauses: no timer is scheduled');
	assert.equal(focusAwarePollDelayMs(60_000, { focused: false, unfocusedMs: Number.MAX_SAFE_INTEGER }, { idleCutoffMs: null }), 180_000, 'an explicit null cutoff never pauses');
	assert.equal(focusAwarePollDelayMs(60_000, { focused: false, unfocusedMs: 60_000 }, { idleCutoffMs: 0 }), null, 'a zero cutoff pauses as soon as the window blurs');
});

test('disabled polls never schedule', () => {
	assert.equal(focusAwarePollDelayMs(0, { focused: true, unfocusedMs: 0 }), null);
	assert.equal(focusAwarePollDelayMs(-5, { focused: true, unfocusedMs: 0 }), null);
	assert.equal(focusAwarePollDelayMs(Number.NaN, { focused: false, unfocusedMs: 0 }), null);
});

test('non-critical polls adopt the scheduler; time-sensitive schedulers keep fixed timers', () => {
	const metrics = readFileSync(new URL('../packages/ui/src/components/ConversationMetrics.tsx', import.meta.url), 'utf8');
	assert.ok((metrics.match(/useFocusAwarePoll\(/g) ?? []).length >= 2, 'usage query and session stats both poll focus-aware');
	assert.doesNotMatch(metrics, /setInterval/, 'no raw interval polling remains in the metrics dock');
	const automation = readFileSync(new URL('../packages/desktop/src/main/automationService.ts', import.meta.url), 'utf8');
	assert.doesNotMatch(automation, /focusAwarePolling/, 'the automation scheduler stays time-sensitive');
});

test('useFocusAwarePoll stays at component top level, never inside an effect callback', () => {
	// 结构性防回归（P0-1）：hook 调用行缩进恰好一个 tab = 组件函数体顶层；
	// effect 内调用会更深，React 19.3 下抛 Invalid hook call 并击穿整个对话视图。
	const metrics = readFileSync(new URL('../packages/ui/src/components/ConversationMetrics.tsx', import.meta.url), 'utf8');
	const callLines = metrics.split('\n').filter((line) => line.includes('useFocusAwarePoll('));
	assert.ok(callLines.length >= 2, 'both call sites remain present');
	for (const line of callLines) {
		assert.match(line, /^\tuseFocusAwarePoll\(/, 'hook calls sit at exactly one tab of indentation (component top level)');
	}
});

test('regaining focus refreshes at once only when a tick is due', () => {
	// 用量查询等按用户配置间隔运行：频繁切回窗口不得每次都额外请求。
	assert.equal(focusRegainedDelayMs(300_000, 10_000), 290_000, 'a recent run waits out the rest of the interval');
	assert.equal(focusRegainedDelayMs(300_000, 300_000), 0, 'a due tick fires immediately');
	assert.equal(focusRegainedDelayMs(300_000, 11 * 60_000), 0, 'after the idle pause the refresh is immediate');
	assert.equal(focusRegainedDelayMs(1_000, Number.NaN), 0);
	assert.equal(focusRegainedDelayMs(1_000, -5), 0, 'clock skew never delays past the interval');
});
