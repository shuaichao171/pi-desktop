import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProjectMetadata, projectMetadataFor } from '../packages/ui/src/projectMetadata.ts';

const settle = () => new Promise(setImmediate);
const name = nickname => ({ nickname, hasWorkspaceFile: true });
function fixture() {
  const names = [], styles = [];
  const bridge = {
    async getProjectNickname(path) { names.push(path); return name(path); },
    async getProjectAppearance(path) { styles.push(path); return { bar: '#123', anim: 'pulse' }; },
    async setProjectNickname() {},
    async setProjectAppearance() {},
  };
  return { bridge, names, styles, cache: createProjectMetadata(bridge) };
}

test('membership changes read only added projects and discard removed entries', async () => {
  const { cache, names, styles } = fixture();
  cache.sync(['/a', '/b'], '/a');
  cache.sync(['/b', '/a'], '/b'); // coalesce in-flight requests
  await settle();
  const snapshot = cache.getSnapshot();
  cache.sync(['/a', '/b'], '/a');
  await settle();
  assert.equal(cache.getSnapshot(), snapshot, 'a warm switch does not republish');
  cache.sync(['/b', '/c'], '/c');
  await settle();
  assert.deepEqual(cache.getSnapshot(), {
    names: { '/b': name('/b'), '/c': name('/c') },
    bars: { '/b': '#123', '/c': '#123' },
    anims: { '/b': 'pulse', '/c': 'pulse' },
  });
  cache.sync(['/a', '/b', '/c'], '/a');
  await settle();
  assert.deepEqual(names, ['/a', '/b', '/c', '/a']);
  assert.deepEqual(styles, names);
});

test('subscribers share a cache only within the same bridge', async () => {
  const a = fixture().bridge, b = fixture().bridge;
  const first = projectMetadataFor(a), other = projectMetadataFor(b);
  assert.equal(projectMetadataFor(a), first);
  first.sync(['/a'], '/a');
  other.sync(['/a'], '/a');
  await settle();
  let notifications = 0;
  const unsubscribe = projectMetadataFor(a).subscribe(() => { notifications++; });
  await first.rename('/a', 'Local');
  unsubscribe();
  await first.rename('/a', 'Later');
  assert.equal(notifications, 1);
  assert.equal(projectMetadataFor(a).getSnapshot().names['/a'].nickname, 'Later');
  assert.equal(other.getSnapshot().names['/a'].nickname, '/a');
  assert.deepEqual(projectMetadataFor(null).getSnapshot(), { names: {}, bars: {}, anims: {} });
});

test('expiry revalidates only the newly active project', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const { cache, names, styles } = fixture();
  const paths = ['/a', '/b', '/c'];
  cache.sync(paths, '/a');
  await settle();
  now += 59_999;
  cache.sync(paths, '/b');
  await settle();
  assert.deepEqual(names, paths);
  now++;
  cache.sync(paths, '/c');
  await settle();
  cache.sync(paths, '/c');
  await settle();
  assert.deepEqual(names, [...paths, '/c']);
  assert.deepEqual(styles, names);
});

test('a late read preserves local edits and fills in the untouched appearance field', async () => {
  const { cache, bridge } = fixture();
  const pending = Promise.withResolvers();
  bridge.getProjectAppearance = () => pending.promise;
  cache.sync(['/a'], '/a');
  await cache.rename('/a', 'New name');
  await cache.applyAppearance('/a', { bar: '#456' });
  pending.resolve({ bar: '#123', anim: 'pulse' });
  await settle();
  const { names, bars, anims } = cache.getSnapshot();
  assert.deepEqual(names['/a'], name('New name'), 'late metadata retains the saved nickname and its workspace-file origin');
  assert.equal(bars['/a'], '#456');
  assert.equal(anims['/a'], 'pulse');
});

test('a failed metadata read retries without invalidating healthy projects', async () => {
  const { cache, bridge, styles } = fixture();
  let attempts = 0;
  const read = bridge.getProjectNickname;
  bridge.getProjectNickname = async path => {
    if (path === '/b' && ++attempts === 1) throw new Error('temporary read failure');
    return read(path);
  };
  cache.sync(['/a', '/b'], '/a');
  await settle();
  assert.equal(cache.getSnapshot().names['/a'].nickname, '/a');
  assert.equal(cache.getSnapshot().bars['/b'], '#123');
  cache.sync(['/a', '/b'], '/b');
  await settle();
  assert.equal(cache.getSnapshot().names['/b'].nickname, '/b');
  assert.equal(attempts, 2);
  assert.equal(styles.filter(path => path === '/a').length, 1);
});

test('a failed bar write rolls back even when a later animation write succeeds', async () => {
  const { cache, bridge } = fixture();
  const stored = { bar: '#123', anim: 'pulse' };
  bridge.getProjectAppearance = async () => ({ ...stored });
  bridge.setProjectAppearance = async (_path, patch) => {
    if (patch.bar) throw new Error('temporary write failure');
    Object.assign(stored, patch);
  };
  cache.sync(['/a'], '/a');
  await settle();
  const first = cache.applyAppearance('/a', { bar: '#456' });
  const second = cache.applyAppearance('/a', { anim: 'flow' });
  assert.equal(cache.getSnapshot().bars['/a'], '#456', 'the pending write is previewed');
  await Promise.all([first, second]);
  await settle();
  assert.deepEqual(stored, { bar: '#123', anim: 'flow' });
  assert.equal(cache.getSnapshot().bars['/a'], stored.bar);
  assert.equal(cache.getSnapshot().anims['/a'], stored.anim);
});
