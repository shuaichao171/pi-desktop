import assert from 'node:assert/strict';
import { mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('./') && context.parentURL && new URL(context.parentURL).pathname.endsWith('.ts') && !/\.[cm]?[jt]s$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
    return nextResolve(specifier, context);
  },
});
const { SessionGroupService } = await import('../packages/desktop/src/main/sessionGroups.ts');
const { normalizeSessionPath } = await import('../packages/desktop/src/main/sessionPaths.ts');

async function fixture(t) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-session-groups-'));
  t.after(async () => {
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true });
  });
  const path = join(root, 'session-groups.json');
  const first = join(root, 'first.jsonl');
  const second = join(root, 'second.jsonl');
  const contents = '{"type":"session","id":"untouched"}\n';
  await Promise.all([writeFile(first, contents), writeFile(second, contents)]);
  const validated = [];
  const backups = [];
  const create = () => new SessionGroupService({
    path,
    validateSessionPath: async (sessionPath) => {
      validated.push(sessionPath);
      if (![first, second].includes(sessionPath)) throw new Error('未找到会话');
    },
    onCorruptState: (backup) => backups.push(backup),
  });
  return { root, path, first, second, contents, validated, backups, create, service: create() };
}

test('custom groups persist names and unique membership while deletion leaves conversations intact', async (t) => {
  const { service, create, first, second, contents } = await fixture(t);
  assert.deepEqual(await service.list(), []);
  const [one] = await service.update({ type: 'create', name: '  工作  ' });
  assert.equal(one.name, '工作');
  assert.ok(one.id);
  assert.deepEqual(one.sessionPaths, []);
  const [two] = await service.update({ type: 'create', name: '个人' });
  await service.update({ type: 'move-session', sessionPath: first, groupId: one.id });
  await service.update({ type: 'move-session', sessionPath: second, groupId: one.id });
  await service.update({ type: 'move-session', sessionPath: first, groupId: two.id });
  await service.update({ type: 'move-session', sessionPath: first, groupId: two.id });
  await service.update({ type: 'rename', id: one.id, name: '  工作项目  ' });
  assert.deepEqual(await create().list(), [
    { id: two.id, name: '个人', sessionPaths: [first] },
    { id: one.id, name: '工作项目', sessionPaths: [second] },
  ], 'restarting the service retains membership and the stable group id');
  await service.update({ type: 'move-session', sessionPath: first, groupId: null });
  assert.deepEqual((await service.list())[0].sessionPaths, []);
  await service.update({ type: 'delete', id: one.id });
  assert.deepEqual(await create().list(), [{ id: two.id, name: '个人', sessionPaths: [] }]);
  assert.equal(await readFile(first, 'utf8'), contents);
  assert.equal(await readFile(second, 'utf8'), contents, 'deleting a nonempty group does not modify or remove session files');
});

test('group moves persist the same path spelling used to look up a session', async t => {
  const { root, path, first, create } = await fixture(t);
  const service = new SessionGroupService({
    path,
    validateSessionPath: async value => assert.equal(normalizeSessionPath(value), first),
  });
  const [one] = await service.update({ type: 'create', name: 'One' });
  const [two] = await service.update({ type: 'create', name: 'Two' });
  await service.update({ type: 'move-session', sessionPath: first, groupId: one.id });
  await service.update({ type: 'move-session', sessionPath: `${root}/./first.jsonl`, groupId: two.id });
  const expected = [[first], []];
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).map(group => group.sessionPaths), expected);
  assert.deepEqual((await create().list()).map(group => group.sessionPaths), expected);
});

test('legacy group path aliases survive a project move and are cleared on deletion', async t => {
  const { service, root, path, first, second, create, backups } = await fixture(t);
  const alias = `${root}/./first.jsonl`;
  const target = join(root, 'moved.jsonl');
  await writeFile(path, JSON.stringify([
    { id: 'one', name: 'One', sessionPaths: [alias, `${root}/./second.jsonl`] },
    { id: 'two', name: 'Two', sessionPaths: [second] },
  ]));
  assert.deepEqual((await service.list()).map(group => group.sessionPaths), [[first], [second]], 'preserve an already visible exact match');
  await service.copyMembership(first, `${root}/./moved.jsonl`);
  await service.removeSession(alias);
  assert.deepEqual((await create().list()).map(group => group.sessionPaths), [[target], [second]]);
  assert.deepEqual(backups, [], 'equivalent paths do not make unrelated groups corrupt');
});

test('concurrent group updates and reads cannot overwrite one another, and failures do not poison the queue', async (t) => {
  const { service, create, first, second } = await fixture(t);
  await Promise.all(Array.from({ length: 12 }, (_, index) => service.update({ type: 'create', name: `Group ${index}` })));
  const groups = await service.list();
  assert.equal(groups.length, 12);
  const mutations = [
    service.update({ type: 'move-session', sessionPath: first, groupId: groups[0].id }),
    service.update({ type: 'move-session', sessionPath: second, groupId: groups[0].id }),
    service.update({ type: 'move-session', sessionPath: first, groupId: groups[1].id }),
    service.update({ type: 'rename', id: groups[0].id, name: 'Renamed' }),
  ];
  const reading = service.list();
  await Promise.all(mutations);
  const saved = await reading;
  assert.deepEqual(saved[0], { id: groups[0].id, name: 'Renamed', sessionPaths: [second] });
  assert.deepEqual(saved[1].sessionPaths, [first]);
  const failed = service.update({ type: 'create', name: 'renamed' });
  const recovered = service.update({ type: 'create', name: 'After failed mutation' });
  await assert.rejects(failed, /名称已存在/);
  await recovered;
  await service.flush();
  assert.equal((await create().list()).length, 13);
});

test('stale group reorders cannot remove newly created groups or their membership', async (t) => {
  const { service, create, path, first } = await fixture(t);
  const [one] = await service.update({ type: 'create', name: 'One' });
  const [two] = await service.update({ type: 'create', name: 'Two' });
  const [three] = await service.update({ type: 'create', name: 'Created by another window' });
  await service.update({ type: 'move-session', sessionPath: first, groupId: three.id });
  const before = await readFile(path, 'utf8');
  for (const ids of [[one.id, two.id], [one.id, two.id, two.id], [one.id, two.id, 'unknown']]) {
    await assert.rejects(service.update({ type: 'reorder-groups', ids }), /分组顺序无效/);
    assert.equal(await readFile(path, 'utf8'), before);
  }
  await service.update({ type: 'reorder-groups', ids: [one.id, three.id, two.id] });
  const saved = await create().list();
  assert.deepEqual(saved.map(group => group.id), [one.id, three.id, two.id]);
  assert.deepEqual(saved[1].sessionPaths, [first]);
});

test('invalid requests and unknown sessions cannot change persisted groups', async (t) => {
  const { service, root, path, first, validated } = await fixture(t);
  const [one] = await service.update({ type: 'create', name: 'Group' });
  const [two] = await service.update({ type: 'create', name: 'Other' });
  const before = await readFile(path, 'utf8');
  const invalid = [
    null, [], {}, { type: 'unexpected' },
    { type: 'create', name: 42 }, { type: 'create', name: '  ' },
    { type: 'create', name: 'x'.repeat(81) }, { type: 'create', name: 'bad\nname' },
    { type: 'create', name: 'GROUP' },
    { type: 'rename', id: one.id, name: ' other ' },
    { type: 'rename', id: 'missing', name: 'Valid' },
    { type: 'delete', id: 'missing' }, { type: 'delete', id: {} },
    { type: 'move-session', sessionPath: first, groupId: 'missing' },
    { type: 'move-session', sessionPath: first },
    { type: 'move-session', sessionPath: {}, groupId: one.id },
    { type: 'move-session', sessionPath: 'bad\0path', groupId: one.id },
    { type: 'move-session', sessionPath: join(root, 'unknown.jsonl'), groupId: two.id },
    { type: 'move-session', sessionPath: join(root, 'unknown.jsonl'), groupId: null },
  ];
  for (const change of invalid) await assert.rejects(service.update(change));
  assert.equal(await readFile(path, 'utf8'), before);
  assert.deepEqual(validated, [join(root, 'unknown.jsonl'), join(root, 'unknown.jsonl')], 'malformed requests are rejected before session lookup');
  await service.update({ type: 'rename', id: one.id, name: '  Group  ' });
  assert.equal((await service.list()).find((group) => group.id === one.id).name, 'Group', 'renaming a group to its own name is valid');
});

test('corrupt group data is preserved before recovery and cannot create duplicate membership', async (t) => {
  const { service, root, path, first, backups } = await fixture(t);
  const invalid = JSON.stringify([
    { id: 'first', name: 'First', sessionPaths: [first] },
    { id: 'second', name: 'Second', sessionPaths: [first] },
  ]);
  await writeFile(path, invalid);
  const [firstRead, secondRead] = await Promise.all([service.list(), service.list()]);
  assert.deepEqual(firstRead, []);
  assert.deepEqual(secondRead, []);
  assert.equal(backups.length, 1, 'concurrent reads perform recovery only once');
  assert.equal(await readFile(backups[0], 'utf8'), invalid);
  await service.update({ type: 'create', name: 'Recovered' });
  assert.equal(await readFile(backups[0], 'utf8'), invalid);
  assert.ok((await readdir(root)).every((name) => !name.endsWith('.tmp')), 'atomic writes leave no temporary files');
});

test('a staged conversation keeps its group position after either commit or rollback', async t => {
  const { service, create, root, first, second } = await fixture(t);
  const target = join(root, 'copy.jsonl');
  const [group] = await service.update({ type: 'create', name: 'Work' });
  const place = sessionPath => service.update({ type: 'move-session', sessionPath, groupId: group.id });
  const [, , staged, repeated, rolledBack] = await Promise.all([
    place(first), place(second), service.copyMembership(first, target),
    service.copyMembership(first, target), service.removeSession(target),
  ]);
  assert.deepEqual(staged[0].sessionPaths, [first, target, second]);
  assert.deepEqual(repeated, staged);
  assert.deepEqual(rolledBack[0].sessionPaths, [first, second]);
  await service.copyMembership(first, target);
  await service.removeSession(first);
  assert.deepEqual((await create().list())[0].sessionPaths, [target, second]);
});

test('copying group membership leaves an existing destination or ungrouped session alone', async t => {
  const { service, root, path, first, second } = await fixture(t);
  const [one] = await service.update({ type: 'create', name: 'First' });
  const [two] = await service.update({ type: 'create', name: 'Second' });
  await service.update({ type: 'move-session', sessionPath: first, groupId: one.id });
  await service.update({ type: 'move-session', sessionPath: second, groupId: two.id });
  const original = await service.list();
  assert.deepEqual(await service.copyMembership(first, second), original);
  assert.deepEqual(await service.copyMembership(join(root, 'other.jsonl'), join(root, 'new.jsonl')), original);
  await assert.rejects(service.copyMembership(first, ''), /路径/);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), original);
});

test('a group copy rejects failed writes without losing membership or poisoning the queue', async t => {
  const { service, path, first, second } = await fixture(t);
  const [group] = await service.update({ type: 'create', name: 'Work' });
  await service.update({ type: 'move-session', sessionPath: first, groupId: group.id });
  const handle = await open(path, 'r');
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const failure = new Error('group write interrupted');
  const sync = t.mock.method(prototype, 'sync', async () => { throw failure; });
  try { await assert.rejects(service.copyMembership(first, second), error => error === failure); }
  finally { sync.mock.restore(); }
  assert.deepEqual((await service.list())[0].sessionPaths, [first]);
  assert.deepEqual((await service.copyMembership(first, second))[0].sessionPaths, [first, second]);
});

test('removeSessions drops multiple deleted sessions across groups in one write', async (t) => {
  const { service, create, first, second } = await fixture(t);
  const [one] = await service.update({ type: 'create', name: 'One' });
  const [two] = await service.update({ type: 'create', name: 'Two' });
  await service.update({ type: 'move-session', sessionPath: first, groupId: one.id });
  await service.update({ type: 'move-session', sessionPath: second, groupId: two.id });
  assert.equal((await service.removeSessions([])).length, 2, 'empty batch is a no-op');
  const next = await service.removeSessions([first, second, first]);
  assert.deepEqual(next.map((group) => group.sessionPaths), [[], []]);
  assert.deepEqual((await create().list()).map((group) => group.sessionPaths), [[], []]);
});
