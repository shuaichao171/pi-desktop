import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLoadedSessionSwitcher } from '../packages/ui/src/loadedSessionSwitcher.ts';

const entry = name => ({ cwd: 'C:/project', path: `C:/sessions/${name}.jsonl` });
function harness(current = 'a', names = ['a', 'b', 'c']) {
  const env = { entries: names.map(entry), path: current ? entry(current).path : null, blocked: false, accepted: [], changes: [] };
  const controller = createLoadedSessionSwitcher({ entries: () => env.entries, currentPath: () => env.path, blocked: () => env.blocked, changed: state => env.changes.push(state), accept: value => env.accepted.push(value) });
  return { env, controller };
}

test('holding the switcher advances the highlight but navigates exactly once on accept', () => {
  const { env, controller } = harness();
  controller.step(1);
  assert.equal(controller.state.entries[controller.state.index].path, entry('b').path);
  controller.step(1);
  assert.equal(controller.state.entries[controller.state.index].path, entry('c').path);
  controller.step(1);
  assert.equal(controller.state.index, 0);
  controller.step(-1);
  assert.equal(controller.state.index, 2);
  assert.deepEqual(env.accepted, []);
  controller.accept(); controller.accept();
  assert.equal(controller.state, null);
  assert.deepEqual(env.accepted, [entry('c')]);
});

test('reverse, outside-list, empty and single-current lists behave like existing cycling', () => {
  let { controller } = harness('a');
  controller.step(-1); assert.equal(controller.state.index, 2);
  ({ controller } = harness(null)); controller.step(1); assert.equal(controller.state.index, 0);
  ({ controller } = harness(null)); controller.step(-1); assert.equal(controller.state.index, 2);
  ({ controller } = harness(null, [])); controller.step(1); assert.equal(controller.state, null);
  ({ controller } = harness('a', ['a'])); controller.step(1); assert.equal(controller.state, null);
  ({ controller } = harness('other', ['a'])); controller.step(1); assert.equal(controller.state.index, 0);
});

test('Esc/blur cancellation and blocked modals never switch', () => {
  const { env, controller } = harness();
  env.blocked = true; controller.step(1); assert.equal(controller.state, null);
  env.blocked = false; controller.step(1); controller.cancel(); controller.accept();
  assert.deepEqual(env.accepted, []);
  controller.step(1); env.blocked = true; controller.accept();
  assert.equal(controller.state, null); assert.deepEqual(env.accepted, []);
});

test('a gesture freezes its order and a removed or pane-moved target is not reopened', () => {
  const { env, controller } = harness();
  controller.step(1);
  env.entries = [entry('c'), entry('a')];
  assert.deepEqual(controller.state.entries, ['a', 'b', 'c'].map(entry));
  controller.accept();
  assert.deepEqual(env.accepted, []);
  controller.step(1); controller.pick(0); controller.accept();
  assert.deepEqual(env.accepted, [entry('c')]);
});

test('mouse and Home/End selection only accepts valid indices', () => {
  const { env, controller } = harness();
  controller.step(1); controller.pick(-1); controller.pick(99); controller.pick(NaN);
  assert.equal(controller.state.index, 1);
  controller.pick(2); assert.equal(controller.state.index, 2);
  assert.deepEqual(env.accepted, []);
  controller.accept(); assert.deepEqual(env.accepted, [entry('c')]);
});
