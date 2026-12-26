import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcpTurnAssembler } from '../packages/agent/src/acp/turnAssembler.ts';

const content = text => [{ type: 'content', content: { type: 'text', text } }];
const create = () => new AcpTurnAssembler({ cwd: process.cwd(), provider: 'acp:fixture', model: 'fixture' });

test('status-only completion retains the latest streamed tool output in history and the final event', () => {
  const assembler = create();
  assembler.update({ sessionUpdate: 'tool_call', toolCallId: 'call', kind: 'execute' });
  assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'in_progress', content: content('first output') });
  assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', content: content('complete output') });
  const result = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed' });
  assert.equal(result.persist[0].content[0].text, 'complete output');
  assert.equal(result.events[0].result.content[0].text, 'complete output');
});

test('failed status preserves initial raw output when the final update omits it or sends null', () => {
  for (const update of [{}, { rawOutput: null }]) {
    const assembler = create();
    assembler.update({ sessionUpdate: 'tool_call', toolCallId: 'call', kind: 'execute', rawOutput: { stderr: 'unused', output: 'command failed' } });
    const result = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'failed', ...update });
    assert.equal(result.persist[0].content[0].text, 'command failed');
    assert.equal(result.persist[0].isError, true);
  }
});

test('explicitly replaced or cleared tool content wins over earlier output', () => {
  for (const finalContent of [content('replacement'), []]) {
    const assembler = create();
    assembler.update({ sessionUpdate: 'tool_call', toolCallId: 'call', kind: 'read', content: content('old output') });
    const result = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed', content: finalContent });
    assert.equal(result.persist[0].content[0].text, finalContent.length ? 'replacement' : '');
  }
});

test('new raw output replaces earlier content in the final event and history', () => {
  const assembler = create();
  assembler.update({ sessionUpdate: 'tool_call', toolCallId: 'call', kind: 'execute' });
  assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', content: content('intermediate output') });
  const result = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed', rawOutput: { output: 'final output' } });
  assert.equal(result.persist[0].content[0].text, 'final output');
  assert.equal(result.events[0].result.content[0].text, 'final output');
});

test('status-only completion keeps the latest output across content/rawOutput switches', () => {
  for (const updates of [
    [{ content: content('old') }, { rawOutput: { stdout: 'latest' } }],
    [{ rawOutput: { output: 'old' } }, { content: content('latest') }],
  ]) {
    const assembler = create();
    assembler.update({ sessionUpdate: 'tool_call', toolCallId: 'call', kind: 'execute', ...updates[0] });
    const partial = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', ...updates[1] });
    assert.equal(partial.events[0].partialResult.content[0].text, 'latest');
    const result = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed', content: null, rawOutput: null });
    assert.equal(result.persist[0].content[0].text, 'latest');
    assert.equal(result.events[0].result.content[0].text, 'latest');
  }
});

test('explicit empty output clears older output from either field', () => {
  for (const update of [{ content: [] }, { rawOutput: '' }]) {
    const assembler = create();
    assembler.update({ sessionUpdate: 'tool_call', toolCallId: 'call', kind: 'execute', content: content('old content'), rawOutput: 'old raw output' });
    const partial = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', ...update });
    assert.equal(partial.events[0].partialResult.content[0].text, '');
    const result = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed' });
    assert.equal(result.persist[0].content[0].text, '');
    assert.equal(result.events[0].result.content[0].text, '');
  }
});

test('metadata-only completion leaves previously streamed output intact', () => {
  const assembler = create();
  assembler.update({ sessionUpdate: 'tool_call', toolCallId: 'call', kind: 'execute' });
  assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', content: content('test report') });
  const result = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed', rawOutput: { exitCode: 0 } });
  assert.equal(result.persist[0].content[0].text, 'test report');
  assert.deepEqual(result.events[0].result.content, result.persist[0].content);
});

test('command results retain stderr even without stdout and prefer a combined output when supplied', () => {
  for (const [rawOutput, expected] of [
    [{ stderr: 'missing input' }, 'missing input'],
    [{ stdout: 'starting\n', stderr: 'missing input' }, 'starting\nmissing input'],
    [{ stdout: 'starting', stderr: 'missing input' }, 'starting\nmissing input'],
    [{ stdout: 'starting', stderr: 'missing input', aggregated_output: 'all output' }, 'all output'],
  ]) {
    const assembler = create();
    assembler.update({ sessionUpdate: 'tool_call', toolCallId: 'call', kind: 'execute' });
    const result = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'failed', rawOutput });
    assert.equal(result.persist[0].content[0].text, expected);
    assert.deepEqual(result.events[0].result.content, result.persist[0].content);
  }
});

test('a cancelled or interrupted tool keeps its last streamed result alongside its status', () => {
  for (const stopReason of ['cancelled', 'error', 'end_turn']) {
    const assembler = create();
    assembler.update({ sessionUpdate: 'tool_call', toolCallId: 'call', kind: 'execute' });
    assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', rawOutput: { stdout: 'last diagnostic' } });
    const result = assembler.finish(stopReason);
    const tool = result.persist[0];
    assert.equal(tool.isError, true);
    assert.match(tool.content[0].text, /last diagnostic/);
    assert.match(tool.content[0].text, stopReason === 'cancelled' ? /已取消/ : /未完成/);
    assert.deepEqual(result.events[0].result.content, tool.content);
  }
});

test('ACP tool images keep their position in partial and final output without reappearing after a clear', () => {
  const image = { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' };
  const blocks = [...content('preview'), { type: 'content', content: image }, ...content('caption')];
  for (const clear of [false, true]) {
    const assembler = create();
    assembler.update({ sessionUpdate: 'tool_call', toolCallId: 'call', kind: 'read' });
    const partial = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', content: blocks });
    const expected = [{ type: 'text', text: 'preview' }, image, { type: 'text', text: 'caption' }];
    assert.deepEqual(partial.events[0].partialResult.content, expected);
    if (clear) assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', content: [] });
    const done = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed' });
    assert.deepEqual(done.persist[0].content, clear ? [{ type: 'text', text: '' }] : expected);
    assert.deepEqual(done.events[0].result.content, done.persist[0].content);
  }
});

test('metadata-only completion cannot turn different full results into a repeated tool warning', () => {
  const assembler = create();
  const counts = ['a', 'a', 'b', 'b', 'b'].map((suffix, index) => {
    const toolCallId = String(index);
    assembler.update({ sessionUpdate: 'tool_call', toolCallId, kind: 'execute', rawInput: { command: 'inspect' } });
    assembler.update({ sessionUpdate: 'tool_call_update', toolCallId, rawOutput: { stdout: 'x'.repeat(48_000) + suffix } });
    const result = assembler.update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: { exitCode: 0 } });
    return result.events[0].repeatCount;
  });
  assert.deepEqual(counts, [undefined, undefined, undefined, undefined, 3]);
});
