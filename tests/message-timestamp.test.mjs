import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { formatMessageTimestamp } from '../packages/ui/src/messageTimestamp.ts';
import { useChatStore } from '../packages/ui/src/store.ts';
import { applyRemoteAgentEvent } from '../packages/shared/src/remoteClient.ts';

const monday = new Date(2026, 10, 30, 2, 33, 18).getTime();
const assistant = timestamp => ({
  role: 'assistant', content: [{ type: 'text', text: 'Answer' }], api: 'anthropic-messages', provider: 'anthropic', model: 'claude-sonnet-4',
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: 'stop', timestamp,
});

test('message timestamps use the viewer locale, 24-hour time, and an unambiguous full date', () => {
  const zh = formatMessageTimestamp(monday, 'zh-CN');
  assert.equal(zh.label, '星期一 02:33');
  assert.ok(zh.title.includes('2026') && zh.title.includes('02:33:18'));
  assert.equal(zh.iso, new Date(monday).toISOString());
  const en = formatMessageTimestamp(monday, 'en-US');
  assert.equal(en.label, 'Monday 02:33');
  assert.ok(en.title.includes('2026') && en.title.includes('02:33:18'));
  for (const invalid of [undefined, null, '', '2026-11-30', NaN, Infinity, 9e15]) assert.equal(formatMessageTimestamp(invalid, 'zh-CN'), null);
  assert.ok(formatMessageTimestamp(0, 'en-US'), 'epoch zero is still a recorded timestamp');
});

test('message times survive stored history, paging, SDK live events and ACP live events', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-message-timestamp-'));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(name => [name, process.env[name]]));
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  process.env.PI_OFFLINE = '1';
  let service;
  t.after(async () => {
    await service?.dispose();
    await rm(root, { recursive: true, force: true });
    for (const [name, value] of environment) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  const [{ AgentService }, { SessionManager }, { AcpTurnAssembler }] = await Promise.all([
    import('../packages/agent/src/index.ts'), import('@earendil-works/pi-coding-agent'), import('../packages/agent/src/acp/turnAssembler.ts'),
  ]);
  const saved = SessionManager.create(cwd);
  const userId = saved.appendMessage({ role: 'user', content: 'Stored user', timestamp: monday });
  const legacyId = saved.appendMessage({ role: 'user', content: 'Legacy user' });
  const unknownId = saved.appendMessage({ role: 'user', content: 'Unknown time' });
  const replyId = saved.appendMessage(assistant(monday + 60_000));
  const legacyTime = Date.parse(saved.getEntry(legacyId).timestamp);
  const lines = (await readFile(saved.getSessionFile(), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  lines.find(entry => entry.id === unknownId).timestamp = 'unknown';
  await writeFile(saved.getSessionFile(), lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  service = new AgentService();
  const events = [];
  service.onEvent(({ event }) => events.push(event));
  await service.init({ cwd, sessionPath: saved.getSessionFile() });
  const expected = [[userId, monday], [legacyId, legacyTime], [unknownId, undefined], [replyId, monday + 60_000]];
  assert.deepEqual(service.getSnapshot().messages.map(message => [message.id, message.timestamp]), expected);
  assert.deepEqual(service.getHistoryPage(0, 10).messages.map(message => [message.id, message.timestamp]), expected);
  service.active.onSessionEvent({ type: 'message_start', message: { role: 'user', content: 'Live user', timestamp: monday + 120_000 } });
  assert.equal(events.findLast(event => event.type === 'user-message').timestamp, monday + 120_000);
  assert.equal(service.getSnapshot().messages.at(-1).timestamp, monday + 120_000);
  service.active.onSessionEvent({ type: 'message_start', message: assistant(monday + 180_000) });
  assert.equal(events.findLast(event => event.type === 'assistant-start').timestamp, monday + 180_000);
  assert.equal(service.getSnapshot().messages.at(-1).timestamp, monday + 180_000);
  service.active.onSessionEvent({ type: 'message_end', message: assistant(monday + 180_000) });
  assert.equal(service.getSnapshot().messages.at(-1).timestamp, monday + 180_000);
  const assembler = new AcpTurnAssembler({ cwd, provider: 'acp:test', model: 'test' });
  const output = assembler.userMessage('ACP user');
  for (const event of output.events) service.active.onSessionEvent(event);
  assert.equal(service.getSnapshot().messages.at(-1).timestamp, output.persist[0].timestamp);
});

test('desktop and remote event reducers retain message times without inventing legacy dates', () => {
  useChatStore.setState(useChatStore.getInitialState(), true);
  let snapshot = { sequence: 0, messages: [], activities: [], status: 'idle', error: null };
  const events = [
    { type: 'user-message', id: 'user', order: 0, text: 'Question', timestamp: monday },
    { type: 'assistant-start', id: 'reply', order: 1, timestamp: monday + 60_000 },
    { type: 'assistant-delta', id: 'reply', delta: 'Answer' },
    { type: 'assistant-end', id: 'reply', text: 'Answer' },
    { type: 'user-message', id: 'legacy', order: 2, text: 'No date from an older host' },
  ];
  events.forEach((event, index) => {
    useChatStore.getState().handleEvent(event);
    snapshot = applyRemoteAgentEvent(snapshot, { sequence: index + 1, event });
  });
  const expected = [['user', monday], ['reply', monday + 60_000], ['legacy', undefined]];
  assert.deepEqual(useChatStore.getState().messages.map(message => [message.id, message.timestamp]), expected);
  assert.deepEqual(snapshot.messages.map(message => [message.id, message.timestamp]), expected);
  useChatStore.setState(useChatStore.getInitialState(), true);
});

test('user and assistant actions render the recorded timestamp and hide unavailable dates', async () => {
  const uiRequire = createRequire(new URL('../packages/ui/package.json', import.meta.url));
  const desktopRequire = createRequire(new URL('../packages/desktop/package.json', import.meta.url));
  const { createServer } = await import(pathToFileURL(desktopRequire.resolve('vite')).href);
  const { createElement } = await import(pathToFileURL(uiRequire.resolve('react')).href);
  const { renderToStaticMarkup } = await import(pathToFileURL(uiRequire.resolve('react-dom/server')).href);
  const server = await createServer({ root: fileURLToPath(new URL('../packages/ui', import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom' });
  try {
    const { MessageItem } = await server.ssrLoadModule('/src/components/MessageItem.tsx');
    for (const role of ['user', 'assistant']) {
      const render = timestamp => renderToStaticMarkup(createElement(MessageItem, {
        message: { id: role, order: 0, role, text: 'Example', status: 'done', timestamp },
      }));
      const html = render(monday);
      assert.match(html, /class="pd-message-timestamp"/);
      assert.match(html, /星期一 02:33/);
      assert.ok(html.includes(`dateTime="${new Date(monday).toISOString()}"`));
      assert.doesNotMatch(render(undefined), /pd-message-timestamp/);
      assert.doesNotMatch(render(NaN), /pd-message-timestamp/);
    }
  } finally { await server.close(); }
});

test('message action buttons stay visible while timestamps reveal on hover or keyboard focus', async () => {
  const css = await readFile(new URL('../packages/ui/src/styles.css', import.meta.url), 'utf8');
  const actionsRule = css.match(/^\.pd-message-actions\s*\{([^}]*)\}/m);
  const timestampRule = css.match(/^\.pd-message-timestamp\s*\{([^}]*)\}/m);
  assert.ok(actionsRule, 'expected .pd-message-actions rule');
  assert.ok(timestampRule, 'expected .pd-message-timestamp rule');
  assert.doesNotMatch(actionsRule[1], /\bopacity\s*:\s*0\b/);
  assert.match(timestampRule[1], /\bopacity\s*:\s*0\b/);
  assert.match(css, /\.pd-message-row\.is-user:hover \.pd-message-timestamp[\s\S]*\.pd-message-row\.is-assistant:hover \.pd-message-timestamp[\s\S]*\.pd-message-actions:focus-within \.pd-message-timestamp\s*\{[^}]*\bopacity\s*:\s*1\b/);
  assert.match(css, /\.pd-message-row\.is-user \.pd-message-timestamp\s*\{[^}]*\border\s*:\s*-1\b/);
});
