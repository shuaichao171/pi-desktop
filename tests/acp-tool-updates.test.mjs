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
