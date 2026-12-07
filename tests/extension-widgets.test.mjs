import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { seedTestModel } from './helpers/testModel.mjs';
import { parseTodoWidget } from '../packages/shared/src/todoWidget.ts';

const TODO_KEY = 'pi-todo-widget';
const PLAN = ['Todo 1/3 completed · rev 2', '✓ Inspect #1', '◐ Implement #2 ← #1', '○ Verify #3 ← #2'];
// The agent attaches the parsed plan whenever the text follows the pi-todo layout.
const widget = (lines = PLAN, key = TODO_KEY, placement = 'aboveEditor') => ({ key, lines, placement, ...(parseTodoWidget(lines) ? { todo: parseTodoWidget(lines) } : {}) });

// The public pi-todo RPC seam: plain text setWidget calls, branch-owned state,
// and session_start/session_shutdown restoration. No model or network needed.
const extension = `export default function (pi) {
  const key = 'pi-todo-widget';
  const restore = (_event, ctx) => {
    const saved = [...ctx.sessionManager.getBranch()].reverse().find(entry => entry.type === 'custom' && entry.customType === 'widget-fixture');
    ctx.ui.setWidget(key, saved?.data.lines, { placement: 'aboveEditor' });
  };
  pi.on('session_start', (event, ctx) => {
    pi.appendEntry('widget-start-probe', { reason: event.reason });
    restore(event, ctx);
  });
  pi.on('session_tree', restore);
  pi.on('session_shutdown', (_event, ctx) => ctx.ui.setWidget(key, undefined));
  pi.registerCommand('widget-reload', { handler: async (_args, ctx) => { await ctx.reload(); } });
  pi.registerCommand('widget-fixture', { handler: async (args, ctx) => {
    if (ctx.mode !== 'rpc' || !ctx.hasUI) throw new Error('Expected the desktop RPC UI');
    const input = JSON.parse(args);
    if (input.persist) pi.appendEntry('widget-fixture', { lines: input.lines });
    if (input.oversized) {
      ctx.ui.setWidget(key, Array.from({ length: 1000 }, () => 'x'.repeat(10000)));
    } else if (input.factory) {
      ctx.ui.setWidget(input.key ?? key, () => { throw new Error('TUI factories must not run in the desktop renderer'); });
    } else {
      ctx.ui.setWidget(input.key ?? key, input.lines, input.placement ? { placement: input.placement } : undefined);
    }
  } });
}`;

async function fixture(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'pi-extension-widgets-'));
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent');
  const extensionPath = join(agentDir, 'extensions', 'widget-fixture.ts');
  mkdirSync(cwd); mkdirSync(join(agentDir, 'extensions'), { recursive: true });
  writeFileSync(extensionPath, extension);
  seedTestModel(agentDir);
  const previous = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_OFFLINE = '1';
  const { AgentService } = await import('../packages/agent/src/index.ts');
  const events = [];
  const f = { AgentService, root, cwd, extensionPath, events, service: new AgentService() };
  f.subscribe = () => f.service.onEvent(({ event }) => events.push(event));
  f.subscribe();
  t.after(async () => {
    await f.service.dispose();
    for (const [key, value] of previous) value === undefined ? delete process.env[key] : process.env[key] = value;
    if (!resolve(root).startsWith(realpathSync.native(tmpdir()) + sep)) throw new Error('Unsafe widget fixture cleanup');
    rmSync(root, { recursive: true, force: true });
  });
  await f.service.init({ cwd });
  f.command = (name, args) => f.service.executeSlashCommand({ cwd, sessionId: f.service.getSnapshot().sessionId, name, args });
  f.run = input => f.command('widget-fixture', JSON.stringify(input));
  f.widgets = () => f.service.getSnapshot().extensionWidgets;
  f.startCount = () => f.service.active.runtime.session.sessionManager.getBranch()
    .filter(entry => entry.type === 'custom' && entry.customType === 'widget-start-probe').length;
  return f;
}

test('Pi RPC widgets update, clear and remain separate from subagent protocol payloads', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.widgets(), []);
  await f.run({ lines: PLAN });
  assert.deepEqual(f.widgets(), [widget()]);
  const first = f.service.getSnapshot();
  assert.deepEqual(f.events.findLast(event => event.type === 'extension-widgets'), {
    type: 'extension-widgets', widgets: [widget()], sessionId: first.sessionId, sessionPath: first.sessionPath,
  });

  await f.run({ key: 'footer-note', lines: ['Background task ready'], placement: 'belowEditor' });
  assert.deepEqual(f.widgets(), [widget(), widget(['Background task ready'], 'footer-note', 'belowEditor')]);
  await f.run({ lines: ['Todo 3/3 completed · rev 3', '✓ Verify'] });
  assert.equal(f.widgets().length, 2, 'updating a key replaces only that widget');
  assert.equal(f.widgets()[0].lines[0], 'Todo 3/3 completed · rev 3');
  // pi-todo RPC text becomes a structured plan for the desktop renderer.
  assert.deepEqual(f.widgets()[0].todo, { done: 3, total: 3, revision: 3, hidden: 2, items: [{ subject: 'Verify', status: 'completed' }] });
  await f.run({ lines: ['Todo 1/3 completed', '✓ Verify', 'plain text the layout does not know'] });
  assert.equal(f.widgets()[0].todo, undefined, 'unknown lines keep the plain text renderer');
  assert.deepEqual(f.widgets()[0].lines, ['Todo 1/3 completed', '✓ Verify', 'plain text the layout does not know']);
  await f.run({ lines: ['Todo 3/3 completed · rev 3', '✓ Verify'] });
  assert.equal(f.widgets().length, 2, 'the footer note is untouched');
  assert.deepEqual(f.widgets()[0], widget(['Todo 3/3 completed · rev 3', '✓ Verify']));

  // A renderer reconnect receives detached arrays, not aliases into extension state.
  const snapshot = f.service.getSnapshot();
  snapshot.extensionWidgets[0].lines.push('renderer-local mutation');
  snapshot.extensionWidgets.push(widget(['local-only'], 'local'));
  assert.equal(f.widgets().length, 2);
  assert.equal(f.widgets()[0].lines.length, 2);

  const previous = f.widgets();
  await f.run({ factory: true });
  await f.run({ lines: ['partial-valid', 42] });
  await f.run({ lines: 'not-an-array' });
  assert.deepEqual(f.widgets(), previous, 'unsupported or malformed widgets preserve the last usable content');
  await f.run({ key: 'subagent-async', lines: ['PI_SUBAGENT_ASYNC_JSON:{}'] });
  await f.run({ key: 'subagent-inspect', lines: ['PI_SUBAGENT_INSPECT_JSON:{}'] });
  assert.deepEqual(f.widgets(), previous, 'dedicated subagent wire messages never leak into text widgets');

  await f.run({ lines: [] });
  assert.deepEqual(f.widgets(), [widget(['Background task ready'], 'footer-note', 'belowEditor')]);
  await f.run({ key: 'footer-note' });
  assert.deepEqual(f.widgets(), []);
});

test('Pi RPC widget text strips terminal escapes and bounds extension-owned payloads', async t => {
  const f = await fixture(t);
  await f.run({ lines: ['\u001b[32m✓ Verify\u001b[0m', '\u001b]8;;https://example.invalid\u0007plain text\u001b]8;;\u0007'] });
  assert.deepEqual(f.widgets()[0].lines, ['✓ Verify', 'plain text']);
  await f.run({ oversized: true });
  const bounded = f.widgets()[0];
  assert.ok(bounded.lines.length <= 200, 'a single extension cannot send unbounded line counts to the renderer');
  assert.ok(JSON.stringify(bounded).length < 200_000, 'IPC and renderer payloads remain bounded');
  assert.ok(bounded.lines.every(line => typeof line === 'string'));
});

test('todo widgets restore after reload and cold open, and disabling the extension clears stale UI', async t => {
  const f = await fixture(t);
  await f.run({ lines: PLAN, persist: true });
  const before = f.service.getSnapshot();
  assert.equal(f.startCount(), 1, 'the initial binding emits session_start once');
  const catalogReload = async () => {
    const catalog = await f.service.mutatePlugin({ cwd: f.cwd, action: 'reload' });
    assert.deepEqual(catalog.warnings, []);
  };
  // Repeat the first path: the SDK retains its original host UI binding across
  // reloads, so passing once does not prove later runner generations can render.
  for (const [label, reload] of [
    ['catalog reload', catalogReload],
    ['second catalog reload', catalogReload],
    ['builtin /reload', () => f.command('reload')],
    ['extension ctx.reload()', () => f.command('widget-reload')],
  ]) {
    const oldUi = f.service.active.runtime.session.extensionRunner.createContext().ui;
    const starts = f.startCount();
    f.events.length = 0;
    await reload();
    assert.equal(f.startCount(), starts + 1, `${label} emits session_start exactly once`);
    assert.deepEqual(f.widgets(), [widget()], `${label} restores the persisted plan`);
    const readyIndex = f.events.findLastIndex(event => event.type === 'ready');
    const replayIndex = f.events.findLastIndex(event => event.type === 'extension-widgets');
    assert.ok(replayIndex > readyIndex, `${label} replays widgets after ready scopes the UI`);
    assert.equal(f.events[replayIndex].sessionId, before.sessionId);
    oldUi.setWidget(TODO_KEY, ['Late callback from the replaced extension']);
    assert.deepEqual(f.widgets(), [widget()], `${label} invalidates the previous extension UI`);
    await f.run({ lines: [`Live update after ${label}`] });
    assert.deepEqual(f.widgets(), [widget([`Live update after ${label}`])], `${label} accepts new callbacks`);
  }

  await f.service.dispose();
  f.service = new f.AgentService(); f.subscribe();
  await f.service.init({ cwd: f.cwd, sessionPath: before.sessionPath });
  assert.deepEqual(f.widgets(), [widget()], 'session_start restores the plugin-owned persisted branch state');

  await f.service.mutatePlugin({ cwd: f.cwd, action: 'set-enabled', path: f.extensionPath, kind: 'extensions', scope: 'user', enabled: false });
  assert.deepEqual(f.widgets(), [], 'disabling a loaded extension cannot leave its last task plan visible');
});

test('warm session switches replay only the selected plan and in-place replacement rejects old callbacks', async t => {
  const f = await fixture(t);
  await f.run({ lines: PLAN, persist: true });
  const first = f.service.getSnapshot();
  const firstContext = f.service.active;
  await f.service.newSession();
  assert.notEqual(f.service.getSnapshot().sessionId, first.sessionId);
  assert.deepEqual(f.widgets(), [], 'fresh conversations do not inherit a previous plan');
  assert.deepEqual(firstContext.getSnapshot().extensionWidgets, [widget()], 'warm background contexts keep their own plan');
  f.events.length = 0;
  await f.service.switchSession(first.sessionPath);
  assert.equal(f.service.active, firstContext);
  assert.deepEqual(f.widgets(), [widget()]);
  const replay = f.events.findLast(event => event.type === 'extension-widgets');
  assert.deepEqual(replay.widgets, [widget()]);
  assert.equal(replay.sessionId, first.sessionId);
  assert.equal(replay.sessionPath, first.sessionPath);
  assert.ok(f.events.indexOf(replay) > f.events.findLastIndex(event => event.type === 'ready'));

  const oldUi = firstContext.runtime.session.extensionRunner.createContext().ui;
  await firstContext.newSession();
  oldUi.setWidget(TODO_KEY, ['Late callback from the old session']);
  assert.deepEqual(f.widgets(), [], 'a replaced runtime cannot publish a previous session widget');
});
