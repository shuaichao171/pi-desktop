import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { beforeEach, test } from 'node:test';

const uri = 'memory:/pidesktop-remote-envs.json';
const files = new Map();
const secrets = new Map();
const platform = { OS: 'android' };
let fail;

globalThis.__environmentStorage = {
  platform,
  fileSystem: {
    getInfoAsync: async path => ({ exists: files.has(path) }),
    readAsStringAsync: async path => files.get(path),
    writeAsStringAsync: async (path, value) => {
      if (fail === 'write') {
        if (platform.OS === 'android') files.set(path, value.slice(0, value.length >> 1));
        throw new Error('write failed');
      }
      files.set(path, value);
    },
    moveAsync: async ({ from, to }) => {
      assert.equal(platform.OS, 'android');
      assert.equal(to, uri);
      assert.notEqual(from, uri);
      if (fail === 'move') throw new Error('move failed');
      files.set(to, files.get(from));
      files.delete(from);
    },
    deleteAsync: async path => files.delete(path),
  },
  secureStore: {
    getItemAsync: async key => {
      if (fail === 'get:' + key) throw new Error('read failed');
      return secrets.get(key) ?? null;
    },
    setItemAsync: async (key, value) => {
      if (fail === 'rollback' && value === 'private-access-1') throw new Error('restore failed');
      secrets.set(key, value);
      if (fail === 'rollback' && value === 'private-read-2') throw new Error('write failed');
      if (fail === 'set:' + key) {
        fail = null;
        throw new Error('secure write failed');
      }
    },
    deleteItemAsync: async key => secrets.delete(key),
  },
};

const mocks = new Map([
  ['react-native', 'export const Platform = globalThis.__environmentStorage.platform'],
  ['expo-file-system', 'export const documentDirectory = "memory:/"; export const { getInfoAsync, readAsStringAsync, writeAsStringAsync, moveAsync, deleteAsync } = globalThis.__environmentStorage.fileSystem'],
  ['expo-secure-store', 'export const { getItemAsync, setItemAsync, deleteItemAsync } = globalThis.__environmentStorage.secureStore'],
]);
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (!mocks.has(specifier)) return next(specifier, context);
  return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mocks.get(specifier)) };
} });
const { saveEnvironment, loadSavedEnvironments, removeSavedEnvironment } = await import('../src/runtime/storage.ts');
hooks.deregister();

function fixture(environmentId = 'one', revision = 1) {
  return {
    environmentId, label: 'host-' + revision, accessToken: 'private-access-' + revision,
    directory: { url: 'https://fixture.invalid', publicKey: 'fixture', readToken: 'private-read-' + revision },
    routes: [{
      id: 'fixture', kind: 'relay', label: 'relay', learned: false,
      httpBaseUrl: 'https://fixture.invalid', wsBaseUrl: 'wss://fixture.invalid',
      relay: { url: 'wss://fixture.invalid/relay', room: 'one', hostPublicKey: 'fixture', key: 'private-relay-' + revision },
    }],
  };
}

beforeEach(() => {
  platform.OS = 'android';
  files.clear();
  secrets.clear();
  fail = null;
});

for (const [os, fault] of [['android', 'write'], ['android', 'move'], ['ios', 'write']]) {
  test(os + ' ' + fault + ' failure leaves the previous pairing readable and the queue usable', async () => {
    platform.OS = os;
    await saveEnvironment(fixture());
    const before = new Map(files);
    fail = fault;
    const failed = saveEnvironment(fixture('one', 2));
    const queuedRead = loadSavedEnvironments();
    await assert.rejects(failed, new RegExp(fault + ' failed'));
    assert.deepEqual(await queuedRead, [fixture()]);
    assert.deepEqual(files, before);
    fail = null;
    assert.deepEqual(await saveEnvironment(fixture('one', 3)), [fixture('one', 3)]);
    assert.equal(files.size, 1);
    assert.doesNotMatch(files.get(uri), /private-/);
  });
}

test('a rejected secure write rolls back changed and newly created items', async () => {
  await saveEnvironment(fixture());
  const before = new Map(secrets);
  for (const id of ['one', 'two']) {
    fail = 'set:pidesktop_remote_directory_' + id;
    await assert.rejects(saveEnvironment(fixture(id, 2)), /secure write failed/);
    assert.deepEqual(secrets, before);
    assert.deepEqual(await loadSavedEnvironments(), [fixture()]);
  }
});

test('one failed rollback is reported after the other credentials have been restored', async () => {
  await saveEnvironment(fixture());
  fail = 'rollback';
  await assert.rejects(saveEnvironment(fixture('one', 2)), /Pair the desktop again/);
  assert.equal(secrets.get('pidesktop_remote_relay_one'), 'private-relay-1');
  assert.equal(secrets.get('pidesktop_remote_directory_one'), 'private-read-1');
  fail = null;
  assert.deepEqual(await saveEnvironment(fixture('one', 3)), [fixture('one', 3)]);
});

test('a failed initial migration preserves the legacy index for the next load', async () => {
  const index = 'pidesktop_remote_env_index_v1';
  const meta = 'pidesktop_remote_meta_one';
  secrets.set(index, JSON.stringify(['one']));
  secrets.set(meta, JSON.stringify({ environmentId: 'one', routes: [] }));
  secrets.set('pidesktop_remote_tok_one', 'private-access-1');
  const before = new Map(secrets);
  fail = 'write';
  await assert.rejects(loadSavedEnvironments(), /write failed/);
  assert.equal(files.size, 0);
  assert.deepEqual(secrets, before);
  fail = null;
  assert.deepEqual(await loadSavedEnvironments(), [{ environmentId: 'one', routes: [], accessToken: 'private-access-1' }]);
  assert.equal(secrets.has(index), false);
  assert.equal(secrets.has(meta), false);
  assert.doesNotMatch(files.get(uri), /private-/);
});

test('a failed Android forget does not truncate metadata or erase credentials', async () => {
  await saveEnvironment(fixture());
  await saveEnvironment(fixture('two'));
  fail = 'write';
  await assert.rejects(removeSavedEnvironment('one'), /write failed/);
  assert.deepEqual(await loadSavedEnvironments(), [fixture('two'), fixture()]);
  assert.deepEqual([...files.keys()], [uri]);
});

test('a read failure on another host cannot silently commit a rejected save or forget', async () => {
  await saveEnvironment(fixture());
  await saveEnvironment(fixture('two'));
  const before = new Map(secrets);
  fail = 'get:pidesktop_remote_tok_two';
  await assert.rejects(saveEnvironment(fixture('one', 2)), /read failed/);
  assert.deepEqual(secrets, before);
  await assert.rejects(removeSavedEnvironment('one'), /read failed/);
  fail = null;
  assert.deepEqual(await loadSavedEnvironments(), [fixture('two'), fixture()]);
});

test('a malformed route does not hide other hosts or get erased by a later save', async () => {
  await saveEnvironment(fixture());
  await saveEnvironment(fixture('two'));
  const raw = JSON.parse(files.get(uri));
  raw.environments[0].routes = [null];
  files.set(uri, JSON.stringify(raw));
  assert.deepEqual(await loadSavedEnvironments(), [fixture()]);
  assert.deepEqual(await saveEnvironment(fixture('three')), [fixture('three'), fixture()]);
  assert.deepEqual(JSON.parse(files.get(uri)).environments.find(item => item.environmentId === 'two').routes, [null]);
});
