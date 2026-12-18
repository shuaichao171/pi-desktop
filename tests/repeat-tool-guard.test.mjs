import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { AcpTurnAssembler } from '../packages/agent/src/acp/turnAssembler.ts';
import { RepeatToolGuard, repeatToolGuardExtension } from '../packages/agent/src/repeatToolGuard.ts';
import { seedTestModel, TEST_MODEL_ID, TEST_MODEL_PROVIDER } from './helpers/testModel.mjs';

test('detects consecutive identical calls and outcomes, with sorted object keys and ordered arrays', () => {
  const guard = new RepeatToolGuard();
  const call = (input, result = 'same', failed = false, name = 'read') => guard.observe(name, input, result, failed);
  const a = { paths: ['a', 'b'], options: { start: 1, limit: 20 } };
  const b = { options: { limit: 20, start: 1 }, paths: ['a', 'b'] };
  assert.deepEqual(Array.from({ length: 10 }, (_, i) => call(i % 2 ? a : b)).filter(Boolean), [3, 5, 8]);
  for (const [input, output, failed, name] of [
    [{ ...a, paths: ['b', 'a'] }, 'same', false, 'read'],
    [a, 'same', false, 'read'],
    [a, 'different', false, 'read'],
    [a, 'different', true, 'read'],
    [a, 'different', true, 'grep'],
  ]) {
    assert.deepEqual(Array.from({ length: 3 }, () => call(input, output, failed, name)), [undefined, undefined, 3]);
  }
  const cyclic = {}; cyclic.ref = cyclic;
  assert.equal(call(a, cyclic), undefined);
  assert.equal(call(a, 'different', true, 'grep'), undefined);
});

test('successful waits and polling reset the sequence, failed waits still count', () => {
  const guard = new RepeatToolGuard();
  const read = () => guard.observe('read', { path: 'notes' }, 'same', false);
  for (const [name, args] of [
    ['wait_agent'], ['job_output'], ['ask_user_question'], ['mcp__worker__getStatus'], ['poll-job'],
    ['powershell', { command: 'Start-Sleep -Seconds 2' }], ['bash', { command: 'sleep 3 && tail log' }],
  ]) {
    assert.equal(read(), undefined);
    assert.equal(read(), undefined);
    for (let i = 0; i < 8; i++) assert.equal(guard.observe(name, args, 'ok', false), undefined);
  }
  assert.deepEqual(Array.from({ length: 3 }, () => guard.observe('wait_agent', {}, 'invalid id', true)), [undefined, undefined, 3]);
});

test('Pi reminders are model-only, preserve structured results and reset for a new user message', () => {
  const hooks = {};
  repeatToolGuardExtension({ on: (name, callback) => { hooks[name] = callback; } });
  const send = message => hooks.message_end({ message });
  const assistant = { role: 'assistant', content: [{ type: 'toolCall', name: 'read', id: 'tool', arguments: { path: 'secret-path' } }] };
  const result = { role: 'toolResult', toolName: 'read', toolCallId: 'tool', content: [{ type: 'text', text: 'secret-output' }], details: { progress: 1 }, isError: false };
  const step = () => {
    send(assistant);
    send(result);
    const messages = [assistant, result];
    const original = structuredClone(messages);
    const annotated = hooks.context({ messages });
    assert.deepEqual(messages, original);
    return annotated?.messages.at(-1);
  };
  assert.equal(step(), undefined);
  assert.equal(step(), undefined);
  result.details.progress++;
  assert.equal(step(), undefined);
  assert.equal(step(), undefined);
  send({ role: 'user', content: 'New instruction' });
  assert.equal(step(), undefined);
  assert.equal(step(), undefined);
  const noted = step();
  assert.deepEqual({ ...noted, content: noted.content.slice(0, -1) }, result);
  assert.doesNotMatch(noted.content.at(-1).text, /secret/);
  assert.match(noted.content.at(-1).text, /连续 3 次/);
  assert.equal(step(), undefined);
  hooks.agent_end();
  assert.equal(step(), undefined);
});

test('ACP only flags completed calls with full matching inputs and results, without changing transcript messages', () => {
  const assembler = new AcpTurnAssembler({ cwd: '.', provider: 'fixture', model: 'local' });
  let id = 0;
  function run(rawOutput, rawInput = { command: 'inspect' }) {
    const toolCallId = String(++id);
    assembler.update({ sessionUpdate: 'tool_call', kind: 'execute', toolCallId, rawInput });
    assembler.update({ sessionUpdate: 'tool_call_update', toolCallId, rawOutput, status: 'in_progress' });
    const end = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
    assert.deepEqual(end.persist.map(item => item.role), ['toolResult']);
    assert.equal(end.persist[0].repeatCount, undefined);
    assert.deepEqual(end.events[0].result.content, end.persist[0].content);
    assert.equal(end.events.length, 1);
    return end.events[0].repeatCount;
  }
  const prefix = 'p'.repeat(48_000);
  assert.equal(run(prefix + 'a'), undefined);
  assert.equal(run(prefix + 'a'), undefined);
  assert.equal(run(prefix + 'b'), undefined, 'progress beyond the preview cap matters');
  assert.equal(run(prefix + 'b'), undefined);
  assembler.update({ sessionUpdate: 'tool_call', kind: 'execute', toolCallId: 'old', rawInput: { command: 'inspect' } });
  assembler.userMessage('Continue');
  assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'old', status: 'completed', rawOutput: prefix + 'b' });
  assert.deepEqual(Array.from({ length: 4 }, () => run(prefix + 'b')), [undefined, undefined, 3, undefined]);
  for (let i = 0; i < 4; i++) assert.equal(run('pending', { CommandLine: 'Start-Sleep 1' }), undefined);
  for (let i = 0; i < 4; i++) assert.equal(run('unknown', null), undefined);
});

test('real Pi SDK receives 3/5/8 reminders without a new user message or any change to stored tool results', async t => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-repeat-tool-'));
  const cwd = join(root, 'project');
  const saved = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(key => [key, process.env[key]]));
  let service;
  t.after(async () => {
    await service?.dispose();
    for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value;
    assert.equal(dirname(await realpath(root)), temp);
    await rm(root, { recursive: true });
  });
  await mkdir(cwd);
  await writeFile(join(cwd, 'notes.txt'), 'local content');
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  process.env.PI_OFFLINE = '1';
  seedTestModel(process.env.PI_CODING_AGENT_DIR);
  const { AgentService } = await import('../packages/agent/src/index.ts');
  service = new AgentService();
  await service.init({ cwd });
  await service.setModel(TEST_MODEL_PROVIDER, TEST_MODEL_ID);
  const session = service.active.runtime.session;
  session.settingsManager.setRetryEnabled(false);
  const requests = [];
  session.agent.streamFunction = async (model, context) => {
    const step = requests.length;
    requests.push(structuredClone(context.messages));
    const message = {
      role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: step < 8 ? 'toolUse' : 'stop',
      content: step < 8 ? [{ type: 'toolCall', id: 'read-' + step, name: 'read', arguments: { path: 'notes.txt' } }] : [{ type: 'text', text: 'Done' }],
    };
    return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; }, async result() { return message; } };
  };
  await service.prompt('Inspect the local file');
  await session.waitForIdle();
  assert.equal(requests.length, 9);
  requests.forEach((messages, step) => {
    assert.equal(messages.filter(m => m.role === 'user').length, 1);
    const reminders = messages.filter(m => m.role === 'toolResult').flatMap(m => m.content).filter(part => part.text?.includes('[Pi Desktop]'));
    assert.equal(reminders.length, [3, 5, 8].includes(step) ? 1 : 0, 'request following read ' + step);
    if (reminders.length) assert.ok(reminders[0].text.includes('连续 ' + step + ' 次'));
  });
  const history = session.sessionManager.getBranch().filter(entry => entry.type === 'message').map(entry => entry.message);
  assert.equal(history.filter(m => m.role === 'user').length, 1);
  const stored = history.filter(m => m.role === 'toolResult');
  assert.equal(stored.length, 8);
  for (const message of stored) assert.deepEqual(message.content, [{ type: 'text', text: 'local content' }]);

  // Deliver an ACP event through the same desktop service. Its notice must stay out of both model contexts.
  const before = session.sessionManager.buildSessionContext().messages;
  service.active.onAgentEvent(session, {
    type: 'tool_execution_end', toolCallId: 'acp-3', toolName: 'read', result: { content: [{ type: 'text', text: 'secret' }] },
    isError: false, repeatCount: 3,
  });
  const notice = service.getSnapshot().messages.at(-1);
  assert.equal(notice.systemKind, 'extension-notice');
  assert.match(notice.text, /连续 3 次/);
  assert.doesNotMatch(notice.text, /secret/);
  assert.deepEqual(session.sessionManager.buildSessionContext().messages, before);
  assert.equal(session.sessionManager.getBranch().at(-1).type, 'custom');
  const { renderHandoffContext } = await import('../packages/agent/src/acp/handoff.ts');
  assert.doesNotMatch(renderHandoffContext(session.sessionManager.getBranch(), 'local'), /连续 3 次/);
});
