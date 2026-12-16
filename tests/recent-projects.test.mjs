import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readRecentProjects, recentProjectList, saveRecentProjects } from '../packages/ui/src/recentProjects.ts';

const time = day => new Date(Date.UTC(2026, 11, day)).toISOString();
const visit = (workspace, day) => ({ workspace, openedAt: time(day) });

test('recent projects follow visits, drop removed roots and resolve aliases to registered paths', () => {
  const projects = ['D:/Client', '/src/Web', '/src/web', 'C:/New'];
  const history = [visit('c:\\new\\', 8), visit('/src/web', 7), visit('/gone', 6), visit('/src/Web', 4),
    visit('D:\\CLIENT', 3), visit('C:/New', 2)];
  assert.deepEqual(recentProjectList(projects, history), [
    visit('C:/New', 8), visit('/src/web', 7), visit('/src/Web', 4), visit('D:/Client', 3),
  ]);
  assert.deepEqual(recentProjectList([], history), []);
});

test('initial history uses one latest unarchived session per registered project after actual visits', () => {
  const projects = ['/empty', '/a', '/b', '/c', '/d', '/e', '/f'];
  const session = (workspace, day) => ({ workspace, modified: time(day) });
  const sessions = [session('/home', 20), session('/a', 3), session('/a', 7), session('/b', 6),
    { ...session('/f', 10), archived: true }, { workspace: '/f', modified: 'bad' },
    session('/c', 8), session('/d', 9), session('/e', 5)];
  assert.deepEqual(recentProjectList(projects, [visit('/empty', 1)], sessions), [
    visit('/empty', 1), visit('/d', 9), visit('/c', 8), visit('/a', 7), visit('/b', 6),
  ]);
  assert.deepEqual(recentProjectList(['/f'], [], sessions), []);
});

test('legacy visits keep their order and can still be filled once after upgrading', () => {
  const visits = [visit('/b', 1), visit('/a', 3)];
  const items = new Map([['pi-desktop.recent-projects.v1', JSON.stringify(visits)]]);
  const storage = { getItem: key => items.get(key) ?? null, setItem: (key, value) => items.set(key, value) };
  assert.deepEqual(readRecentProjects(storage), { visits, seeded: false });
  saveRecentProjects({ visits: [], seeded: true }, storage);
  assert.deepEqual(readRecentProjects(storage), { visits: [], seeded: true });
});

test('recent project storage is bounded and tolerates invalid or blocked data', () => {
  let data;
  const storage = { getItem: () => data, setItem: (_key, value) => { data = value; } };
  const visits = Array.from({ length: 7 }, (_, i) => visit('/p' + i, 12 - i));
  saveRecentProjects({ visits, seeded: true }, storage);
  assert.deepEqual(readRecentProjects(storage), { visits: visits.slice(0, 5), seeded: true });
  assert.equal(JSON.parse(data).visits.length, 5);
  data = JSON.stringify({ visits: [null, {}, visit(123, 3), visit('', 4), { workspace: '/a', openedAt: 'bad' }, visits[2]], seeded: 'true' });
  assert.deepEqual(readRecentProjects(storage), { visits: [visits[2]], seeded: false });
  data = '{';
  assert.deepEqual(readRecentProjects(storage), { visits: [], seeded: false });
  const blocked = { getItem() { throw new Error('unavailable'); }, setItem() { throw new Error('full'); } };
  assert.deepEqual(readRecentProjects(blocked), { visits: [], seeded: false });
  assert.doesNotThrow(() => saveRecentProjects({ visits, seeded: false }, blocked));
});
