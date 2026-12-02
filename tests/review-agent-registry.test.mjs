import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentRegistry } from '../packages/agent/src/acp/agentRegistry.ts';

const request = (displayName, extra = {}) => ({ displayName, command: process.execPath, args: [], enabled: true, ...extra });

function registries(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-registry-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'desktop-agents.json');
  return { first: new AgentRegistry(file), second: new AgentRegistry(file), read: () => new AgentRegistry(file) };
}

test('saving from another agent host preserves newer agents and generates a fresh id', (t) => {
  const { first, second, read } = registries(t);
  const earlier = first.save(request('Shared agent'));
  const later = second.save(request('Shared agent'));
  assert.notEqual(later.id, earlier.id);
  assert.equal(read().get(earlier.id)?.displayName, 'Shared agent');
  assert.equal(read().get(later.id)?.displayName, 'Shared agent');

  first.save(request('Changed agent', { id: later.id, enabled: false }));
  assert.equal(read().get(later.id)?.enabled, false, 'an agent added by another host can be edited');
  second.save(request('Codex override', { id: 'codex' }));
  assert.equal(read().get(later.id)?.enabled, false, 'an unrelated write keeps another host\'s edits');
});

test('removing from another agent host preserves newer configuration and does not resurrect removals', (t) => {
  const { first, second, read } = registries(t);
  const removed = first.save(request('Remove me'));
  const retained = second.save(request('Keep me'));
  second.remove(removed.id);
  assert.equal(read().get(removed.id), undefined);
  assert.equal(read().get(retained.id)?.displayName, 'Keep me');

  first.save(request('Codex override', { id: 'codex' }));
  assert.equal(read().get(removed.id), undefined, 'a stale host must not resurrect a removed agent');
  assert.equal(read().get(retained.id)?.displayName, 'Keep me');
  assert.throws(() => first.save(request('Remove me', { id: removed.id })), /不存在/);
});
