import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { readSessionContext, readSessionPreview } from '../packages/desktop/src/main/searchService.ts';
import { seedTestModel, TEST_MODEL_ID, TEST_MODEL_PROVIDER } from './helpers/testModel.mjs';

// Only the provider is replaced. Admission, queue consumption, events and JSONL writes use Pi.
async function fixture(t, name) {
  const recording = JSON.parse(await readFile(new URL(`./fixtures/session-replay/${name}.json`, import.meta.url), 'utf8'));
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pi-replay-'));
  const saved = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(key => [key, process.env[key]]));
  const agentDir = join(root, 'agent'), cwd = join(root, 'workspace');
  let service;
  t.after(async () => {
    await service?.dispose();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, maxRetries: 3 });
  });
  await mkdir(cwd);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_OFFLINE = '1';
  seedTestModel(agentDir);
  const { AgentService } = await import('../packages/agent/src/index.ts');
  const open = async sessionPath => {
    await service?.dispose();
    service = new AgentService();
    await service.init({ cwd, sessionPath });
    return service;
  };
  return { recording, cwd, sessions: join(agentDir, 'sessions'), open };
}

function assistant(text) {
  return {
    role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: Date.now(),
    api: 'openai-completions', provider: TEST_MODEL_PROVIDER, model: TEST_MODEL_ID,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

function replay(session, replies, beforeReply) {
  const requests = [];
  session.settingsManager.setRetryEnabled(false);
  session.agent.streamFunction = async (_model, context) => {
    const index = requests.length;
    requests.push(structuredClone(context.messages));
    assert.ok(index < replies.length, 'unexpected extra model request');
    await beforeReply?.(index);
    const message = assistant(replies[index]);
    return {
      async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop', message }; },
      async result() { return message; },
    };
  };
  return requests;
}

test('branch replay keeps the selected answer across preview, prompt assembly and restart', async t => {
  const { recording: data, cwd, sessions, open } = await fixture(t, 'branch-reference');
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const source = SessionManager.create(cwd);
  const question = source.appendMessage({ role: 'user', content: data.question, timestamp: Date.now() });
  const selected = source.appendMessage(assistant(data.selected));
  source.branch(question);
  source.appendMessage(assistant(data.latest));
  const path = source.getSessionFile();
  const service = await open(path);
  assert.equal(service.getSnapshot().messages.at(-1).text, data.latest);
  await service.switchSessionBranch(selected);
  const head = service.getSessionBranchHeads()[path];
  assert.equal(head, selected);
  const preview = await readSessionPreview(sessions, cwd, path, head);
  const attachment = await readSessionContext(sessions, cwd, path, head);
  assert.equal(preview.lastAssistant, data.selected);
  assert.ok(attachment.text.includes(preview.lastAssistant));
  assert.ok(!attachment.text.includes(data.latest));

  await service.newSession();
  const session = service.active.runtime.session;
  const requests = replay(session, [data.reply]);
  await service.submitInput({ id: 'reference-01', sessionId: session.sessionId, text: data.followUp, attachments: [attachment] });
  await session.waitForIdle();
  await tick();
  assert.equal(requests.length, 1);
  const prompt = JSON.stringify(requests[0].findLast(message => message.role === 'user'));
  assert.ok(prompt.includes(data.selected) && !prompt.includes(data.latest));
  const restored = (await open(session.sessionFile)).getSnapshot();
  assert.deepEqual(restored.messages.map(row => row.text), [data.followUp, data.reply]);
  assert.deepEqual(restored.messages[0].attachments, [attachment]);
});

test('idle forks keep the full tree but continue the selected branch in a fresh session', async t => {
  const { recording: data, cwd, open } = await fixture(t, 'branch-reference');
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const service = await open();
  const source = SessionManager.create(cwd);
  source.appendSessionInfo('Original');
  const question = source.appendMessage({ role: 'user', content: data.question, timestamp: Date.now() });
  const selected = source.appendMessage(assistant(data.selected));
  source.branch(question);
  const latest = source.appendMessage(assistant(data.latest));
  const path = source.getSessionFile();
  const original = await readFile(path);

  const cold = SessionManager.open(await service.forkSession(path, cwd, 'Saved selection', selected));
  assert.equal(cold.getBranch().at(-2).id, selected);
  assert.equal(cold.getSessionName(), 'Saved selection');
  for (const head of ['gone', question, null]) {
    const copy = SessionManager.open(await service.forkSession(path, cwd, undefined, head));
    assert.equal(copy.getLeafId(), latest, 'a stale selection must not hide newer replies');
  }
  assert.deepEqual(await readFile(path), original);

  await service.switchSession(path);
  await service.switchSessionBranch(selected);
  const beforeFork = await readFile(path);
  const copy = SessionManager.open(await service.forkSession(path, cwd, undefined, latest));
  assert.equal(copy.getSessionName(), 'Original');
  assert.ok(copy.getEntry(selected) && copy.getEntry(latest), 'both sibling branches survive');
  assert.deepEqual(await readFile(path), beforeFork);
  const external = SessionManager.open(path);
  external.branch(selected);
  const continued = external.appendMessage({ role: 'user', content: data.followUp, timestamp: Date.now() });
  const refreshed = SessionManager.open(await service.forkSession(path, cwd, undefined, selected));
  assert.equal(refreshed.getLeafId(), continued, 'a stale resident view cannot hide a newer turn from another host');
  const restored = await open(copy.getSessionFile());
  assert.equal(restored.getSnapshot().messages.at(-1).text, data.selected);
  const session = restored.active.runtime.session;
  const requests = replay(session, [data.reply]);
  await restored.prompt(data.followUp);
  await session.waitForIdle();
  assert.deepEqual(requests[0].filter(message => message.role === 'assistant').map(message => message.content[0].text), [data.selected]);
});

test('mobile replay loses replies, retries pending and queued inputs, restarts, then intentionally repeats the same text', async t => {
  const { recording: data, cwd, open } = await fixture(t, 'mobile-retry');
  let service = await open();
  const desktopPath = service.getSnapshot().sessionPath;
  await service.remoteNewSession(cwd);
  const { sessionPath, sessionId } = service.getRemoteSnapshot();
  const scope = { sessionPath, sessionId, cwd };
  assert.notEqual(sessionPath, desktopPath);
  const submit = input => service.remotePrompt(input.text, input.behavior, input.attachments, sessionId, scope, input.inputId);
  const session = service.remote.runtime.session;
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const requests = replay(session, data.replies.slice(0, 2), async index => {
    if (index === 0) { started.resolve(); await release.promise; }
  });
  try {
    // A duplicated RPC can arrive even before the first has returned from preflight.
    const [lost, retry] = await Promise.all([submit(data.first), submit(data.first)]);
    assert.equal(retry.id, data.first.inputId);
    assert.deepEqual(retry, lost);
    await started.promise;
    assert.equal((await submit(data.first)).state, 'consumed');
    await submit(data.queued);
    assert.deepEqual(await submit(data.queued), { id: data.queued.inputId, state: 'accepted' });
    await assert.rejects(submit({ ...data.queued, attachments: [] }), /相同输入 ID/);
    assert.deepEqual(service.getRemoteInputQueue(scope).items.map(item => item.id), [data.queued.inputId]);
    assert.equal(service.getSnapshot().messages.length, 0, 'the desktop foreground did not receive the phone prompt');
  } finally {
    release.resolve();
  }
  await session.waitForIdle();
  await tick();
  assert.equal(requests.length, 2);
  assert.deepEqual(service.getRemoteSnapshot().messages.filter(row => row.role === 'user').map(row => row.text), data.expectedUsers.slice(0, 2));

  service = await open(sessionPath);
  assert.equal(service.getRemoteSnapshot().sessionId, sessionId);
  const resumed = service.remote.runtime.session;
  const later = replay(resumed, data.replies.slice(2));
  for (const input of [data.first, data.queued]) {
    assert.deepEqual(await submit(input), { id: input.inputId, state: 'consumed' });
  }
  assert.equal(later.length, 0, 'lost acknowledgements must not start another run after restart');
  await submit({ ...data.first, inputId: data.intentionalRepeatId });
  await resumed.waitForIdle();
  await tick();
  assert.equal(later.length, 1);
  // Simulate a stop between the durable reservation and the SDK acknowledgement.
  const interrupted = data.interrupted;
  service.remote.inputQueue.begin({ id: interrupted.inputId, sessionId, text: interrupted.text });
  service = await open(sessionPath);
  const restored = service.getRemoteSnapshot();
  const unexpected = replay(service.remote.runtime.session, []);
  const uncertain = await submit(interrupted);
  assert.equal(uncertain.state, 'recovered');
  assert.deepEqual(service.getRemoteInputQueue(scope).items.map(row => row.id), [interrupted.inputId]);
  assert.equal(unexpected.length, 0, 'uncertain delivery needs user review before execution');
  assert.deepEqual(restored.messages.filter(row => row.role === 'user').map(row => row.text), data.expectedUsers);
  assert.deepEqual(restored.messages.filter(row => row.role === 'assistant').map(row => row.text), data.replies);
  assert.equal(restored.runs.length, data.expectedUsers.length);
});
