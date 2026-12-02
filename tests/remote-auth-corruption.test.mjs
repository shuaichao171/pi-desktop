import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RemoteAuthStore } from '../packages/desktop/src/main/remote/authStore.ts';

test('malformed persisted remote credentials fail closed without crashing startup or authentication', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-remote-auth-corruption-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'remote-auth.json');
  const store = new RemoteAuthStore(file);
  const first = await store.createPairingGrant({ role: 'read-only' });
  const exchanged = await store.exchangePairingCode({ code: first.code });
  const pending = await store.createPairingGrant({ role: 'full' });
  await store.flush();
  const valid = JSON.parse(await readFile(file, 'utf8'));
  const corruptions = [
    (state) => { state.sessions = [null]; },
    (state) => { state.pairingGrants = [null]; },
    (state) => { state.sessions[0].tokenHash = 42; },
    (state) => { state.pairingGrants[0].codeHash = {}; },
    (state) => { state.sessions[0].scopes = null; },
    (state) => { state.sessions[0].scopes.push('chat:operate'); },
    (state) => { state.pairingGrants[0].role = 'invalid'; },
    (state) => { state.sessions[0].expiresAt = 'invalid'; },
  ];
  for (const corrupt of corruptions) {
    const state = structuredClone(valid);
    corrupt(state);
    await writeFile(file, JSON.stringify(state));
    const loaded = new RemoteAuthStore(file);
    assert.deepEqual(loaded.listSessions(), []);
    assert.deepEqual(loaded.listPairingGrants(), []);
    assert.equal(loaded.authenticateBearer(`Bearer ${exchanged.accessToken}`), null);
    assert.equal(await loaded.exchangePairingCode({ code: pending.code }), null);
    await loaded.flush();
  }
  await writeFile(file, JSON.stringify(valid));
  const loaded = new RemoteAuthStore(file);
  assert.ok(loaded.authenticateBearer(`Bearer ${exchanged.accessToken}`));
  assert.ok(await loaded.exchangePairingCode({ code: pending.code }));
  await loaded.flush();
});
