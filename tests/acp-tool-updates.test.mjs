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
