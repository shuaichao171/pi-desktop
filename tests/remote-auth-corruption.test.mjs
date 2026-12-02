import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises, { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RemoteAuthStore } from '../packages/desktop/src/main/remote/authStore.ts';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'pi-remote-auth-corruption-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'remote-auth.json');
  const store = new RemoteAuthStore(file);
  const first = await store.createPairingGrant({ role: 'read-only' });
  const exchanged = await store.exchangePairingCode({ code: first.code });
  const pending = await store.createPairingGrant({ role: 'full' });
  await store.flush();
  const valid = JSON.parse(await readFile(file, 'utf8'));
  return { directory, file, valid, exchanged, pending };
}

test('malformed credentials are rejected individually while healthy credentials and the environment ID survive', async (t) => {
  const { directory, file, valid, exchanged, pending } = await fixture(t);
  const corruptions = [
    (state) => { state.sessions.push(null); },
    (state) => { state.pairingGrants.push(null); },
    (state) => { state.sessions.push({ ...state.sessions[0], tokenHash: 42 }); },
    (state) => { state.pairingGrants.push({ ...state.pairingGrants[0], codeHash: {} }); },
    (state) => { state.sessions.push({ ...state.sessions[0], scopes: null }); },
    (state) => { state.sessions.push({ ...state.sessions[0], scopes: ['chat:operate'] }); },
    (state) => { state.pairingGrants.push({ ...state.pairingGrants[0], role: 'invalid' }); },
    (state) => { state.sessions.push({ ...state.sessions[0], expiresAt: 'invalid' }); },
  ];
  for (const corrupt of corruptions) {
    const state = structuredClone(valid);
    corrupt(state);
    const original = JSON.stringify(state);
    await writeFile(file, original);
    const previousFiles = await readdir(directory);
    const loaded = new RemoteAuthStore(file);
    assert.equal(loaded.environmentId, valid.environmentId);
    assert.equal(loaded.listSessions().length, 1);
    assert.equal(loaded.listPairingGrants().length, 1);
    assert.ok(loaded.authenticateBearer(`Bearer ${exchanged.accessToken}`));
    await loaded.flush();
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), valid);
    const backups = (await readdir(directory)).filter(name => !previousFiles.includes(name));
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^remote-auth\.json\.corrupt-.*\.bak$/);
    assert.equal(await readFile(join(directory, backups[0]), 'utf8'), original);
    const restarted = new RemoteAuthStore(file);
    assert.equal(restarted.environmentId, valid.environmentId);
    assert.ok(restarted.authenticateBearer(`Bearer ${exchanged.accessToken}`));
    assert.ok(await restarted.exchangePairingCode({ code: pending.code }));
    await restarted.flush();
  }
});

test('a bad credential or collection does not discard the other valid collection', async (t) => {
  const { file, valid, exchanged, pending } = await fixture(t);
  for (const field of ['sessions', 'pairingGrants']) {
    for (const malformed of [null, [null]]) {
      await writeFile(file, JSON.stringify({ ...valid, [field]: malformed }));
      const loaded = new RemoteAuthStore(file);
      assert.equal(loaded.environmentId, valid.environmentId);
      if (field === 'sessions') {
        assert.equal(loaded.authenticateBearer(`Bearer ${exchanged.accessToken}`), null);
        assert.ok(await loaded.exchangePairingCode({ code: pending.code }));
      } else {
        assert.ok(loaded.authenticateBearer(`Bearer ${exchanged.accessToken}`));
        assert.equal(await loaded.exchangePairingCode({ code: pending.code }), null);
      }
      await loaded.flush();
    }
  }
});

test('unparseable authentication state is backed up byte for byte before creating defaults', async (t) => {
  const { directory, file } = await fixture(t);
  const original = Buffer.from('{"version":1,\n"environmentId":');
  await writeFile(file, original);
  const loaded = new RemoteAuthStore(file);
  assert.deepEqual(loaded.listSessions(), []);
  assert.deepEqual(loaded.listPairingGrants(), []);
  await loaded.flush();
  const backups = (await readdir(directory)).filter(name => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  assert.deepEqual(await readFile(join(directory, backups[0])), original);
  assert.equal(new RemoteAuthStore(file).environmentId, loaded.environmentId);
});

test('a transient read error never overwrites the file, including after a later pairing attempt', async (t) => {
  const { directory, file, valid, exchanged } = await fixture(t);
  const original = await readFile(file, 'utf8');
  const read = fs.readFileSync;
  const failure = Object.assign(new Error('temporarily unreadable'), { code: 'EACCES' });
  const mock = t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path === file) throw failure;
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(console, 'error', () => {});
  const loaded = new RemoteAuthStore(file);
  mock.mock.restore();
  syncBuiltinESMExports();
  await assert.rejects(loaded.createPairingGrant({ role: 'full' }), /temporarily unreadable/);
  await assert.rejects(loaded.flush(), /temporarily unreadable/);
  assert.deepEqual(loaded.listPairingGrants(), []);
  assert.equal(await readFile(file, 'utf8'), original);
  assert.deepEqual(await readdir(directory), ['remote-auth.json']);
  const restarted = new RemoteAuthStore(file);
  assert.equal(restarted.environmentId, valid.environmentId);
  assert.ok(restarted.authenticateBearer(`Bearer ${exchanged.accessToken}`));
  await restarted.flush();
});

test('a failed recovery write leaves the source available for the next startup', async (t) => {
  const { directory, file, valid, exchanged } = await fixture(t);
  const original = JSON.stringify({ ...valid, pairingGrants: [...valid.pairingGrants, null] });
  await writeFile(file, original);
  const rename = fsPromises.rename;
  const mock = t.mock.method(fsPromises, 'rename', async (from, to) => {
    if (to === file) throw new Error('recovery write blocked');
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(console, 'error', () => {});
  const loaded = new RemoteAuthStore(file);
  await assert.rejects(loaded.flush(), /recovery write blocked/);
  assert.equal(await readFile(file, 'utf8'), original);
  const backups = (await readdir(directory)).filter(name => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  assert.equal(await readFile(join(directory, backups[0]), 'utf8'), original);
  mock.mock.restore();
  syncBuiltinESMExports();
  const restarted = new RemoteAuthStore(file);
  assert.equal(restarted.environmentId, valid.environmentId);
  assert.ok(restarted.authenticateBearer(`Bearer ${exchanged.accessToken}`));
  await restarted.flush();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), valid);
});

test('a failed corruption backup preserves the source and prevents later writes, but permits in-memory revocation', async (t) => {
  const { directory, file, valid, exchanged, pending } = await fixture(t);
  const original = JSON.stringify({ ...valid, pairingGrants: [...valid.pairingGrants, null] });
  await writeFile(file, original);
  const copy = fs.copyFileSync;
  const mock = t.mock.method(fs, 'copyFileSync', (from, ...args) => {
    if (from === file) throw new Error('backup blocked');
    return copy(from, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(console, 'error', () => {});
  const loaded = new RemoteAuthStore(file);
  mock.mock.restore();
  syncBuiltinESMExports();
  assert.equal(loaded.environmentId, valid.environmentId);
  assert.ok(loaded.authenticateBearer(`Bearer ${exchanged.accessToken}`));
  await assert.rejects(loaded.exchangePairingCode({ code: pending.code }), /backup blocked/);
  await assert.rejects(loaded.createPairingGrant({ role: 'full' }), /backup blocked/);
  const revoked = [];
  loaded.onSessionRevoked(id => revoked.push(id));
  const ticket = loaded.mintWebSocketTicket(exchanged.session.sessionId);
  await assert.rejects(loaded.revokeSession(exchanged.session.sessionId), /backup blocked/);
  assert.deepEqual(revoked, [exchanged.session.sessionId]);
  assert.equal(loaded.authenticateBearer(`Bearer ${exchanged.accessToken}`), null);
  assert.equal(loaded.consumeWebSocketTicket(ticket.ticket), null);
  await assert.rejects(loaded.flush(), /backup blocked/);
  assert.equal(await readFile(file, 'utf8'), original);
  assert.deepEqual(await readdir(directory), ['remote-auth.json']);
});
