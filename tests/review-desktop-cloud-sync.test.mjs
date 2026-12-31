import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Keep provider data and every transport in memory; never read real credentials.
const fixtureKey = '__reviewDesktopCloudSync';
const stub = (source) => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === 'electron') return stub('export const safeStorage = undefined;');
  if (context.parentURL?.endsWith('/cloudSync/cloudSyncService.ts')) {
    if (specifier === '@earendil-works/pi-coding-agent') return stub('export const getAgentDir=()=>"/fixture";');
    if (specifier === 'node:fs/promises') return stub(`
      import { basename } from 'node:path';
      const contents = async path => {
        const f = globalThis.${fixtureKey};
        f.fileReads++;
        await f.fileReadGate;
        f.onFileRead?.(basename(path));
        return Buffer.from(f.fileContents?.[basename(path)] ?? JSON.stringify({providers:{fixture:{models:[]}}}));
      };
      export const open = async path => {
        const f = globalThis.${fixtureKey};
        const data = await contents(path);
        let offset = 0;
        return {
          async stat() { return { size: f.reportedSize ?? data.length, isFile: () => true, mtimeMs: f.fileTime }; },
          async read(buffer, start, length) {
            const bytesRead = data.copy(buffer, start, offset, offset + Math.min(length, f.shortRead ?? length));
            offset += bytesRead;
            f.onChunk?.();
            return { bytesRead };
          },
          async close() { f.closedFiles = (f.closedFiles ?? 0) + 1; },
        };
      };
    `);
    if (specifier === './cloudSyncStore.ts') return stub(`
      export { DEFAULT_REMOTE_PATH, isValidCloudSyncConfig, isValidDnsLabel } from '${new URL(specifier, context.parentURL).href}';
      export const createCloudSyncStore=()=>globalThis.${fixtureKey}.store;
    `);
    if (specifier === './webdav.ts') return stub(`
      export const webdavUpload=async(target,bytes,signal)=>{const f=globalThis.${fixtureKey}; f.uploads++; f.uploadSignal=signal; f.uploadTarget=target; await f.onUpload?.(signal); return {lastModified:null};};
      export const webdavDownload=async(target,signal)=>{const f=globalThis.${fixtureKey};f.downloadSignal=signal;await f.downloadGate;return f.download ?? null;};
      export const testWebdavConnection=async(target,signal)=>{
        const f=globalThis.${fixtureKey};
        f.testSignal=signal;
        await f.testGate;
        return {ok:true,lastModified:null,size:f.download?.bytes.length ?? null};
      };
    `);
    if (specifier === './s3.ts') return stub('export const s3Download=async()=>null;export const s3Upload=async()=>({});export const testS3Connection=async()=>({});');
  }
  return nextResolve(specifier, context);
} });
const { createCloudSyncService } = await import('../packages/desktop/src/main/cloudSync/cloudSyncService.ts');
const settle = () => new Promise((resolve) => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }
function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = { uploads: 0, fileReads: 0, downloadGate: undefined, readGate: undefined,
    config: { kind: 'webdav', autoSync: true, remotePath: 'pi-desktop/backup.json',
      webdav: { url: 'https://example.com/dav', username: 'fixture', password: 'fixture-only' },
      lastUploadAt: null, lastAutoSyncAt: null, lastError: null },
  };
  f.store = { async tryRead() { const config = structuredClone(f.config); await f.onRead?.(); await f.readGate; return config; },
    async write(value) { f.config = structuredClone(value); }, encrypt: (value) => value, decrypt: (value) => value };
  globalThis[fixtureKey] = f;
  f.restore = t.mock.fn(async () => ({ providers: 1, models: 0, credentials: 1 }));
  f.service = createCloudSyncService({ userDataPath: '/fixture', appVersion: 'test', agent: { restoreProviderBackup: f.restore }, onChanged(state) { f.lastState = state; } });
  t.after(async () => { await f.service.dispose(); delete globalThis[fixtureKey]; });
  return f;
}

function backup(value) {
  return { lastModified: null, bytes: Buffer.from(JSON.stringify({
    format: 'pi-desktop.provider-backup', version: 1, appVersion: 'test', uploadedAt: '2026-01-01T00:00:00.000Z',
    files: { 'models.json': '{"providers":{"fixture":{"models":[]}}}', 'auth.json': JSON.stringify({ fixture: { value } }), 'model-prefs.json': null },
  })) };
}

test('restore requires a full preview, even when the connection test found a backup', async (t) => {
  const f = fixture(t);
  assert.equal((await f.service.inspect()).revision, null);
  f.download = backup('one');
  const { remote } = await f.service.testConnection(f.config);
  assert.equal(remote.revision, null);
  await assert.rejects(f.service.restore(remote.revision), /预览并确认/);
  await assert.rejects(f.service.restore(), /预览并确认/);
  assert.equal(f.restore.mock.callCount(), 0);
});

test('restore rejects changed credentials with identical backup metadata until the replacement is previewed', async (t) => {
  const f = fixture(t);
  f.download = backup('one');
  const { revision, ...summary } = await f.service.inspect();
  f.download = backup('two');
  await assert.rejects(f.service.restore(revision), /已更改.*重新预览并确认/);
  assert.equal(f.restore.mock.callCount(), 0);

  const { revision: next, ...replacement } = await f.service.inspect();
  assert.deepEqual(replacement, summary);
  assert.notEqual(next, revision);
  await f.service.restore(next);
  assert.equal(f.restore.mock.callCount(), 1);
  assert.equal(f.restore.mock.calls[0].arguments[0].authJson, '{"fixture":{"value":"two"}}');
});

test('preview and restore use the remote date when present and never invent an upload time', async t => {
  const f = fixture(t);
  const envelope = JSON.parse(backup('fixture').bytes.toString());
  envelope.uploadedAt = 'unknown';
  const bytes = Buffer.from(JSON.stringify(envelope));
  for (const [lastModified, expected] of [[null, null], ['unknown', null], ['2026-02-01T12:00:00Z', '2026-02-01T12:00:00.000Z']]) {
    f.download = { bytes, lastModified };
    const preview = await f.service.inspect();
    assert.equal(preview.uploadedAt, expected);
    assert.equal((await f.service.restore(preview.revision)).uploadedAt, expected);
  }
});

test('provider edits during a restore download require a fresh preview before replacing local changes', async t => {
  const f = fixture(t), gate = deferred();
  f.config.autoSync = false;
  f.download = backup('one');
  const { revision } = await f.service.inspect();
  f.downloadGate = gate.promise;
  const restoring = f.service.restore(revision);
  await settle();
  f.service.onProviderDatabaseChanged();
  gate.resolve();
  await assert.rejects(restoring, /已更改.*重新预览/);
  assert.equal(f.restore.mock.callCount(), 0);
  await f.service.restore((await f.service.inspect()).revision);
  assert.equal(f.restore.mock.callCount(), 1);
});

test('a completed restore invalidates its preview and drops only uploads for the replaced database', async t => {
  const f = fixture(t);
  f.download = backup('one');
  f.service.onProviderDatabaseChanged();
  await settle();
  const { revision } = await f.service.inspect();
  await f.service.restore(revision);
  t.mock.timers.tick(2000); await settle();
  assert.equal(f.uploads, 0);
  assert.equal((await f.service.getState()).status.pending, false);
  await assert.rejects(f.service.restore(revision), /重新预览/);
  f.service.onProviderDatabaseChanged(); await settle();
  t.mock.timers.tick(2000); await settle();
  assert.equal(f.uploads, 1);
});

test('an incomplete or unreadable configuration cannot replace the working destination', async t => {
  const f = fixture(t);
  const original = structuredClone(f.config);
  const draft = { kind: 's3', autoSync: true, remotePath: 'backup.json',
    s3: { region: 'auto', bucket: 'fixture', accessKeyId: 'fixture' } };
  f.service.onProviderDatabaseChanged(); await settle();
  assert.equal(f.lastState.status.pending, true);
  await assert.rejects(f.service.saveConfig(draft), /配置|连接信息/);
  assert.equal(f.lastState.status.pending, false);
  await assert.rejects(f.service.saveConfig({ ...draft, s3: { ...draft.s3, secretAccessKey: 'x'.repeat(8001) } }), /配置|连接信息/);
  assert.deepEqual(f.config, original);
});

test('sync status follows its destination when saving settings', async t => {
  const f = fixture(t);
  f.config.lastUploadAt = f.config.lastAutoSyncAt = '2026-01-01T00:00:00.000Z';
  f.config.lastError = 'previous error';
  const same = await f.service.saveConfig({ ...f.config, autoSync: false });
  assert.equal(same.status.lastUploadAt, '2026-01-01T00:00:00.000Z');
  const changed = await f.service.saveConfig({ ...f.config, remotePath: 'elsewhere.json' });
  assert.deepEqual(changed.status, { lastUploadAt: null, lastAutoSyncAt: null, lastError: null, pending: false });
});

test('disabling automatic sync cancels a pending upload but keeps manual uploads usable', async (t) => {
  const f = fixture(t);
  f.service.onProviderDatabaseChanged(); await settle();
  assert.equal((await f.service.getState()).status.pending, true);
  await f.service.saveConfig({ ...f.config, autoSync: false });
  t.mock.timers.tick(2000); await settle();
  assert.equal(f.uploads, 0);
  assert.equal((await f.service.getState()).status.pending, false);
  await f.service.upload();
  assert.equal(f.uploads, 1);
});

test('saving settings cancels an automatic upload already waiting behind a cloud operation', async (t) => {
  const f = fixture(t), gate = deferred();
  f.downloadGate = gate.promise;
  const inspection = f.service.inspect();
  f.service.onProviderDatabaseChanged(); await settle();
  t.mock.timers.tick(2000); await settle();
  const saved = f.service.saveConfig({ ...f.config, autoSync: false });
  gate.resolve(); await inspection; await saved; await settle();
  assert.equal(f.uploads, 0);
});

test('disposal prevents an in-flight configuration read from recreating an upload timer', async (t) => {
  const f = fixture(t), gate = deferred();
  f.readGate = gate.promise;
  f.service.onProviderDatabaseChanged();
  await f.service.dispose();
  gate.resolve(); await settle();
  f.readGate = undefined;
  t.mock.timers.tick(2000); await settle();
  f.service.onProviderDatabaseChanged(); await settle();
  t.mock.timers.tick(2000); await settle();
  assert.equal(f.uploads, 0);
  assert.equal((await f.service.getState()).status.pending, false);
});

test('enabled automatic sync still debounces multiple database changes into one upload', async (t) => {
  const f = fixture(t);
  f.service.onProviderDatabaseChanged(); await settle();
  t.mock.timers.tick(1500);
  f.service.onProviderDatabaseChanged(); await settle();
  t.mock.timers.tick(1500); await settle();
  assert.equal(f.uploads, 0);
  t.mock.timers.tick(500); await settle();
  assert.equal(f.uploads, 1);
  assert.equal((await f.service.getState()).status.pending, false);
});

test('a burst of changes shares one settings read and restarts the existing debounce', async t => {
  const f = fixture(t), gate = deferred();
  let reads = 0;
  f.onRead = () => { reads++; };
  f.readGate = gate.promise;
  for (let i = 0; i < 1_000; i++) f.service.onProviderDatabaseChanged();
  await settle();
  const simultaneous = reads;
  gate.resolve(); await settle();
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(1200);
    f.service.onProviderDatabaseChanged(); await settle();
  }
  assert.equal(simultaneous, 1);
  assert.equal(reads, 1);
  assert.equal(f.uploads, 0);
  t.mock.timers.tick(1999); await settle();
  assert.equal(f.uploads, 0);
  t.mock.timers.tick(1); await settle();
  assert.equal(f.uploads, 1);
});

test('an edit during a settings save observes the new automatic backup destination', async t => {
  const f = fixture(t), gate = deferred();
  f.config.autoSync = false;
  const write = f.store.write;
  f.store.write = async value => { await gate.promise; await write(value); };
  const saved = f.service.saveConfig({ ...f.config, autoSync: true, remotePath: 'new.json' });
  await settle();
  f.service.onProviderDatabaseChanged(); await settle();
  gate.resolve(); await saved; await settle();
  t.mock.timers.tick(2000); await settle();
  assert.equal(f.uploads, 1);
  assert.equal(f.uploadTarget.remotePath, 'new.json');
});

test('cancelled settings reads cannot clear a newer pending read', async t => {
  const f = fixture(t), first = deferred(), second = deferred();
  let reads = 0;
  f.onRead = () => { reads++; };
  f.readGate = first.promise;
  f.service.onProviderDatabaseChanged(); await settle();
  f.readGate = undefined;
  await f.service.saveConfig({ ...f.config, remotePath: 'next.json' });
  f.readGate = second.promise;
  f.service.onProviderDatabaseChanged(); await settle();
  first.resolve(); await settle();
  f.service.onProviderDatabaseChanged(); await settle();
  const total = reads;
  second.resolve(); await settle();
  t.mock.timers.tick(2000); await settle();
  assert.equal(total, 3);
  assert.equal(f.uploads, 1);
  assert.equal(f.uploadTarget.remotePath, 'next.json');
});

test('settings saved during the upload configuration read prevent any old-target request', async (t) => {
  const f = fixture(t), gate = deferred();
  f.service.onProviderDatabaseChanged(); await settle();
  let reads = 0;
  // The first read is the queued precheck; the second is inside performUpload.
  f.onRead = () => { if (++reads === 2) return gate.promise; };
  t.mock.timers.tick(2000); await settle();
  assert.equal(reads, 2);
  const saved = f.service.saveConfig({ ...f.config, autoSync: false });
  gate.resolve(); await saved; await settle();
  assert.equal(f.uploads, 0);
  assert.equal(f.config.lastError, null);
});

for (const change of ['disable', 'destination', 'dispose']) {
  test(`${change} during local database reads cancels the automatic backup before transport`, async (t) => {
    const f = fixture(t), gate = deferred();
    f.fileReadGate = gate.promise;
    f.service.onProviderDatabaseChanged(); await settle();
    t.mock.timers.tick(2000); await settle();
    assert.equal(f.fileReads, 1, 'upload is waiting on the local database');
    const saved = change === 'dispose' ? f.service.dispose() : f.service.saveConfig({
      ...f.config, autoSync: change !== 'disable',
      webdav: { ...f.config.webdav, url: 'https://example.com/new-target' },
    });
    gate.resolve(); await saved; await settle();
    assert.equal(f.uploads, 0);
    assert.equal(f.config.lastError, null);
    assert.equal((await f.service.getState()).status.pending, false);
    if (change === 'destination') {
      f.service.onProviderDatabaseChanged(); await settle();
      t.mock.timers.tick(2000); await settle();
      assert.equal(f.uploads, 1);
      assert.equal(f.uploadTarget.url, 'https://example.com/new-target');
    }
  });
}

test('closing ignores late probe and download results before they can replace the local database', async t => {
  const f = fixture(t), gate = deferred();
  f.download = backup('one');
  const preview = await f.service.inspect();
  f.downloadGate = f.testGate = gate.promise;
  const results = Promise.allSettled([f.service.restore(preview.revision), f.service.testConnection(f.config), f.service.inspect()]);
  await settle();
  const closed = f.service.dispose();
  const downloadCancelled = f.downloadSignal?.aborted;
  const probeCancelled = f.testSignal?.aborted;
  // Some transports may still fulfill after cancellation.
  gate.resolve();
  await closed;
  assert.equal(f.restore.mock.callCount(), 0);
  assert.equal(downloadCancelled, true);
  assert.equal(probeCancelled, true);
  assert.ok((await results).every(item => item.status === 'rejected'));
});

test('closing waits for a database replacement that has already started', async t => {
  const f = fixture(t), gate = deferred();
  f.download = backup('one');
  const preview = await f.service.inspect();
  f.restore.mock.mockImplementation(async () => {
    await gate.promise;
    return { providers: 1, models: 2, credentials: 3 };
  });
  const restore = f.service.restore(preview.revision);
  await settle();
  let closed = false;
  const closing = f.service.dispose().then(() => { closed = true; });
  await settle();
  const early = closed;
  gate.resolve();
  assert.equal((await restore).credentials, 3);
  await closing;
  assert.equal(early, false);
  assert.equal(f.restore.mock.callCount(), 1);
});

test('closing drains accepted manual writes and rejects new work, including probes', async t => {
  const f = fixture(t), gate = deferred();
  let closed = false;
  f.onUpload = () => gate.promise;
  const upload = f.service.upload();
  await settle();
  const closing = f.service.dispose().then(() => { closed = true; });
  await settle();
  const early = closed;
  gate.resolve(); await Promise.all([upload, closing]);
  assert.equal(early, false);
  assert.ok(f.config.lastUploadAt);
  for (const run of [() => f.service.saveConfig(f.config), () => f.service.upload(),
    () => f.service.inspect(), () => f.service.restore('old'), () => f.service.testConnection(f.config)]) {
    await assert.rejects(run(), /关闭/);
  }
  assert.equal(f.uploads, 1);
  assert.equal(f.testSignal, undefined);
});

for (const change of ['save', 'dispose']) {
  test(`${change} aborts an automatic request already in flight without reporting an error`, async (t) => {
    const f = fixture(t);
    f.onUpload = (signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    f.service.onProviderDatabaseChanged(); await settle();
    t.mock.timers.tick(2000); await settle();
    assert.equal(f.uploads, 1);
    assert.equal(f.uploadSignal.aborted, false);
    await (change === 'dispose' ? f.service.dispose() : f.service.saveConfig({ ...f.config, autoSync: false }));
    assert.equal(f.uploadSignal.aborted, true);
    assert.equal(f.config.lastError, null);
    assert.equal(f.config.lastAutoSyncAt, null);
    assert.equal((await f.service.getState()).status.pending, false);
  });
}

test('upload and preview reject malformed provider files before replacing a usable backup or offering restore', async t => {
  const f = fixture(t);
  for (const [file, text] of [
    ['models.json', '{"providers":{}} /* unterminated'],
    ['models.json', '{"providers":{"fixture":"not-a-provider"}}'],
    ['models.json', '{"providers":{"fixture":{"models":[{"id":"  "}]}}}'],
    ['models.json', '{"providers":{"fixture":{"models":{}}}}'],
    ['models.json', '{"providers":{"fixture":{"baseUrl":false}}}'],
    ['auth.json', '{"fixture":"partial'],
    ['auth.json', '{"fixture":"not-an-object"}'],
    ['model-prefs.json', '[]'],
    ['model-prefs.json', '{"disabled":{"fixture":[42]}}'],
  ]) {
    f.fileContents = { [file]: text };
    const failed = error => error.message.includes(file) && !error.message.includes(text);
    await assert.rejects(f.service.upload(), failed);
    assert.equal(f.uploads, 0);
    assert.equal(f.config.lastUploadAt, null);
    const envelope = JSON.parse(backup('fixture').bytes.toString());
    envelope.files[file] = text;
    f.download = { bytes: Buffer.from(JSON.stringify(envelope)), lastModified: null };
    await assert.rejects(f.service.inspect(), failed);
  }
  f.fileContents = {
    'models.json': '\uFEFF/* valid JSONC */ {"providers":{"fixture":{"models":[{"id":"m"}]}}}',
    'auth.json': '{}',
    'model-prefs.json': '{"disabled":{"fixture":["m"]}}',
  };
  const result = await f.service.upload();
  assert.equal(result.models, 1);
  assert.equal(f.uploads, 1);
  assert.equal(f.config.lastError, null);
});

test('invalid UTF-8 inside a credential cannot silently become a replacement character during preview', async t => {
  const f = fixture(t);
  f.download = backup('x-corrupt');
  const offset = f.download.bytes.indexOf('x-corrupt');
  assert.ok(offset > 0);
  f.download.bytes[offset] = 0xff;
  await assert.rejects(f.service.inspect(), /UTF-8|已损坏/);
  assert.equal(f.restore.mock.callCount(), 0);
  f.download = backup('中😀\uFFFD');
  assert.ok((await f.service.inspect()).revision);
});

test('local invalid UTF-8 and files changed during a read are never uploaded', async t => {
  const f = fixture(t);
  const auth = Buffer.from('{"fixture":{"value":"damaged"}}');
  auth[auth.indexOf('damaged')] = 0xff;
  f.fileContents = { 'auth.json': auth };
  await assert.rejects(f.service.upload(), /UTF-8|已损坏/);
  assert.equal(f.closedFiles, 2);
  f.fileContents = { 'auth.json': '{"fixture":{"value":"中😀"}}' };
  f.shortRead = 3;
  f.fileTime = 1;
  f.onChunk = () => { f.fileTime++; };
  await assert.rejects(f.service.upload(), /已更改/);
  assert.equal(f.uploads, 0);
  assert.equal(f.closedFiles, 3);
  f.onChunk = undefined;
  assert.equal((await f.service.upload()).credentials, 1);
  assert.equal(f.closedFiles, 6);
});

test('an oversized local file is rejected before reading it and a premature EOF aborts the upload', async t => {
  const f = fixture(t);
  let chunks = 0;
  f.onChunk = () => { chunks++; };
  f.reportedSize = 128 * 1024 * 1024;
  await assert.rejects(f.service.upload(), /过大|大小限制/);
  assert.equal(chunks, 0);
  f.reportedSize = 1024;
  await assert.rejects(f.service.upload(), /已更改/);
  assert.equal(f.closedFiles, 2);
  assert.equal(f.uploads, 0);
});

test('a provider change between local file reads prevents a mixed manual backup even with auto-sync off', async t => {
  const f = fixture(t);
  f.config.autoSync = false;
  f.onFileRead = file => {
    if (file !== 'auth.json') return;
    f.onFileRead = undefined;
    f.fileContents = { 'models.json': '{"providers":{}}', 'auth.json': '{}' };
    f.service.onProviderDatabaseChanged();
  };
  await assert.rejects(f.service.upload(), /已更改|已变化/);
  assert.equal(f.uploads, 0);
  assert.equal(f.config.lastUploadAt, null);
  assert.equal((await f.service.upload()).providers, 0);
  assert.equal(f.uploads, 1);
});

test('upload rejects an oversized serialized backup before replacing a restorable remote backup', async (t) => {
  const f = fixture(t);
  // Both files satisfy the per-file character limits, but their UTF-8 backup
  // exceeds the download limit and would otherwise overwrite a usable backup.
  const nonAscii = '中'.repeat(4_100_000);
  f.fileContents = {
    'models.json': JSON.stringify({ providers: {}, note: nonAscii }),
    'auth.json': JSON.stringify({ note: nonAscii }),
  };
  await assert.rejects(f.service.upload(), /大小限制/);
  assert.equal(f.uploads, 0);
  assert.equal(f.config.lastUploadAt, null);
  assert.match(f.config.lastError, /大小限制/);
});

test('built-in-provider-only users without models.json can upload, inspect, and restore backups', async (t) => {
  const f = fixture(t);
  f.fileContents = {
    'models.json': '',
    'auth.json': JSON.stringify({ openai: { type: 'api_key', key: 'sk-test' } }),
    'model-prefs.json': JSON.stringify({ disabled: { openai: ['gpt-4'] } }),
  };
  const uploaded = await f.service.upload();
  assert.equal(uploaded.providers, 0);
  assert.equal(uploaded.credentials, 1);
  assert.equal(f.uploads, 1);

  f.download = {
    lastModified: null,
    bytes: Buffer.from(JSON.stringify({
      format: 'pi-desktop.provider-backup', version: 1, appVersion: 'test', uploadedAt: '2026-01-01T00:00:00.000Z',
      files: { 'models.json': null, 'auth.json': f.fileContents['auth.json'], 'model-prefs.json': f.fileContents['model-prefs.json'] },
    })),
  };
  const info = await f.service.inspect();
  assert.equal(info.providers, 0);
  assert.equal(info.credentials, 1);
  assert.ok(info.revision);
  await f.service.restore(info.revision);
  assert.equal(f.restore.mock.callCount(), 1);
  assert.equal(f.restore.mock.calls[0].arguments[0].modelsJson, null);
  assert.equal(f.restore.mock.calls[0].arguments[0].authJson, f.fileContents['auth.json']);
});

test('saveConfig and isValidCloudSyncConfig reject malformed S3 regions and host-injecting R2 account IDs', async (t) => {
  const f = fixture(t);
  for (const accountId of ['attacker.example#', 'user@evil.test?', 'https://abc.r2.cloudflarestorage.com', 'bad id', '-leading']) {
    await assert.rejects(f.service.saveConfig({
      kind: 'r2', autoSync: false, remotePath: 'backup.json',
      r2: { accountId, bucket: 'my-bucket', accessKeyId: 'ak', secretAccessKey: 'sk' },
    }), /账户 ID/);
  }
  for (const region of ['us-east-1#evil.com', 'us east 1', 'https://s3.us-east-1.amazonaws.com', 'a/b']) {
    await assert.rejects(f.service.saveConfig({
      kind: 's3', autoSync: false, remotePath: 'backup.json',
      s3: { endpoint: '', region, bucket: 'my-bucket', accessKeyId: 'ak', secretAccessKey: 'sk' },
    }), /区域/);
  }
  const ok = await f.service.saveConfig({
    kind: 'r2', autoSync: false, remotePath: 'backup.json',
    r2: { accountId: '0123456789abcdef0123456789abcdef', bucket: 'my-bucket', accessKeyId: 'ak', secretAccessKey: 'sk' },
  });
  assert.equal(ok.configured, true);

  const { isValidCloudSyncConfig } = await import('../packages/desktop/src/main/cloudSync/cloudSyncStore.ts');
  const base = { autoSync: false, remotePath: 'backup.json', lastUploadAt: null, lastAutoSyncAt: null, lastError: null };
  assert.equal(isValidCloudSyncConfig({ ...base, kind: 's3', s3: { endpoint: '', region: ' us-east-1 ', bucket: 'my-bucket', accessKeyId: 'ak', secretAccessKey: 'sk' } }), false);
  assert.equal(isValidCloudSyncConfig({ ...base, kind: 's3', s3: { endpoint: '', region: 'us-east-1', bucket: 'attacker.example#', accessKeyId: 'ak', secretAccessKey: 'sk' } }), false);
  assert.equal(isValidCloudSyncConfig({ ...base, kind: 'r2', r2: { accountId: ' abc123 ', bucket: 'my-bucket', accessKeyId: 'ak', secretAccessKey: 'sk' } }), false);
  assert.equal(isValidCloudSyncConfig({ ...base, kind: 'r2', r2: { accountId: 'abc123', bucket: 'attacker.example#', accessKeyId: 'ak', secretAccessKey: 'sk' } }), false);
});
