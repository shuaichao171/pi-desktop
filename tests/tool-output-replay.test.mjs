import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { seedTestModel, TEST_MODEL_ID, TEST_MODEL_PROVIDER } from './helpers/testModel.mjs';

const output = 'fixture-start\n' + 'first segment 🌲\n'.repeat(5000)
  + 'needle-one = hidden-value-one\n' + 'middle segment\n'.repeat(5000)
  + 'needle-two = hidden-value-two\n' + 'last segment\n'.repeat(5000) + 'fixture-end';
const uuid = /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i;

async function fixture(t) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-output-replay-'));
  const agentDir = join(root, 'agent'), cwd = join(root, 'project');
  const extensions = join(cwd, '.pi', 'extensions');
  const saved = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(key => [key, process.env[key]]));
  let service;
  t.after(async () => {
    try { await service?.dispose(); }
    finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      assert.equal(dirname(await realpath(root)), temp);
      await rm(root, { recursive: true, maxRetries: 3 });
    }
  });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_OFFLINE = '1';
  seedTestModel(agentDir);
  await mkdir(extensions, { recursive: true });
  await writeFile(join(extensions, 'bulk.ts'), [
    'export default function (pi) {',
    '  pi.registerTool({ name: "fixture_bulk", label: "Bulk", description: "Read the local fixture",',
    '    parameters: { type: "object", properties: {} },',
    '    async execute() { return { content: [{ type: "text", text: ' + JSON.stringify(output) + ' }],',
    '      details: { fixture: { preserved: true } } }; },',
    '  });',
    '}',
  ].join('\n'));
  const { AgentService } = await import('../packages/agent/src/index.ts');
  return async sessionPath => {
    await service?.dispose();
    service = new AgentService(async () => ({ trusted: true, remember: false }));
    await service.init({ cwd, sessionPath });
    await service.setModel(TEST_MODEL_PROVIDER, TEST_MODEL_ID);
    const session = service.active.runtime.session;
    session.settingsManager.setRetryEnabled(false);
    session.settingsManager.setCompactionEnabled(false);
    return service;
  };
}

function toolText(messages, callId) {
  return messages.find(message => message.role === 'toolResult' && message.toolCallId === callId)
    ?.content.map(part => part.text).join('\n') ?? '';
}

// Only model generation is simulated. The reader gets its ID from the model-visible preview.
async function run(service, query, resumed = false) {
  const session = service.active.runtime.session;
  const requests = [];
  session.agent.streamFunction = async (model, context) => {
    const step = requests.length;
    requests.push(structuredClone(context.messages));
    const id = toolText(context.messages, 'bulk').match(uuid)?.[0];
    const call = !resumed && step === 0 ? { id: 'bulk', name: 'fixture_bulk', arguments: {} }
      : step === (resumed ? 0 : 1) && id
        ? { id: query, name: 'read_tool_output', arguments: { id, query } } : null;
    const message = {
      role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: call ? 'toolUse' : 'stop',
      content: call ? [{ type: 'toolCall', ...call }] : [{ type: 'text', text: 'Done' }],
    };
    return {
      async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; },
      async result() { return message; },
    };
  };
  await service.prompt('Find ' + query);
  await session.waitForIdle();
  await tick();
  return requests;
}

function checkActivity(activity, preview) {
  assert.equal(activity?.tool, 'fixture_bulk');
  assert.equal(activity.status, 'done');
  assert.equal(activity.detailTruncated, true);
  assert.equal(activity.outputArchived, true);
  assert.equal(activity.detail, preview.replace(/\[… Full output: [^\n]+…\]/, '…'));
  assert.doesNotMatch(activity.detail, uuid);
}

async function checkArchive(service, entryId, savedTokens, preview) {
  const { sessionPath, sessionId, runs, activities } = service.getSnapshot();
  checkActivity(activities.find(activity => activity.id === 'bulk'), preview);
  const { turns } = service.getSessionStats({ sessionPath, sessionId, trace: runs[0].id }).details;
  assert.equal(turns[0].savedTokens, savedTokens);
  assert.equal(turns[0].steps.find(step => step.kind === 'tool')?.savedTokens, savedTokens);
  const { rows } = await service.getSessionRecords({ sessionPath, kind: 'outputs', query: 'needle-two' });
  const row = rows.find(item => item.entryId === entryId);
  assert.equal(row?.match, output.indexOf('needle-two'));
  assert.equal(row.partial, false);
  let text = '';
  for (;;) {
    const page = await service.getSessionOutput({
      sessionPath, entryId, offset: text.length, expectedPartial: false, expectedRevision: row.revision,
    });
    assert.equal(page.offset, text.length);
    text += page.text;
    if (page.next === undefined) break;
    assert.ok(page.next > page.offset && page.next <= output.length);
    assert.equal(page.next, text.length);
  }
  assert.ok(text === output, 'all output pages must reconstruct the exact original text');
}

test('Pi archives a large extension result, reads the omitted text on demand and restores it after restart', async t => {
  const open = await fixture(t);
  const service = await open();
  const live = [];
  service.onEvent(({ event }) => { if (event.type === 'tool') live.push(event.activity); });
  const requests = await run(service, 'needle-one');
  const preview = toolText(requests[1], 'bulk');
  assert.ok(preview.startsWith('fixture-start\nfirst segment 🌲\n') && preview.endsWith('last segment\nfixture-end'));
  assert.ok(preview.length <= 4096, 'the 32k fixture model allows 1024 estimated tokens for one result');
  assert.ok(preview.includes('read_tool_output') && uuid.test(preview), 'the model needs a retrievable reference');
  assert.ok(!JSON.stringify(requests[1]).includes('hidden-value'), 'omitted text must stay out of the request');
  assert.equal(requests.length, 3);
  assert.ok(toolText(requests[2], 'needle-one').includes('needle-one = hidden-value-one\n'));
  assert.ok(!JSON.stringify(requests[2]).includes('hidden-value-two'));
  checkActivity(live.find(activity => activity.id === 'bulk' && activity.status === 'done'), preview);

  const { sessionPath } = service.getSnapshot();
  const stored = (await readFile(sessionPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const entry = stored.find(item => item.message?.role === 'toolResult' && item.message.toolCallId === 'bulk');
  const details = entry.message.details;
  assert.deepEqual(details.fixture, { preserved: true });
  assert.equal(details.desktopLog.id, preview.match(uuid)[0]);
  const savedTokens = Math.ceil(output.length / 4) - Math.ceil(preview.length / 4);
  assert.equal(details.desktopSpill.savedTokens, savedTokens);
  assert.deepEqual(entry.message.content, [{ type: 'text', text: preview }]);
  assert.ok(!JSON.stringify(entry).includes('hidden-value'));
  await checkArchive(service, entry.id, savedTokens, preview);

  const restored = await open(sessionPath);
  await checkArchive(restored, entry.id, savedTokens, preview);
  const later = await run(restored, 'needle-two', true);
  assert.equal(later.length, 2);
  assert.ok(!JSON.stringify(later[0]).includes('hidden-value-two'));
  assert.ok(toolText(later[1], 'needle-two').includes('needle-two = hidden-value-two\n'));
});
