import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  compareVersions,
  removeInstalledPendingUpdate,
  versionFromInstallerName,
  windowsUpdaterCacheDir,
} from '../packages/desktop/src/main/updateCacheCleanup.ts';

function temporaryDir(t, prefix = 'pi-updater-cache-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, maxRetries: 3 }));
  return dir;
}

function cacheWithPending(t, fileName) {
  const cacheDir = temporaryDir(t);
  const pending = join(cacheDir, 'pending');
  mkdirSync(pending);
  writeFileSync(join(cacheDir, 'installer.exe'), 'base');
  writeFileSync(join(cacheDir, 'current.blockmap'), 'map');
  if (fileName !== undefined) {
    writeFileSync(join(pending, fileName), 'installer');
    writeFileSync(join(pending, 'update-info.json'), JSON.stringify({ fileName, sha512: 'x', isAdminRightsRequired: false }));
  }
  return { cacheDir, pending };
}

test('installer names yield their version', () => {
  assert.equal(versionFromInstallerName('Pi-Desktop-Setup-0.5.6-x64.exe'), '0.5.6');
  assert.equal(versionFromInstallerName('Pi-Desktop-Setup-1.2.0-rc.3-x64.exe'), '1.2.0-rc.3');
  assert.equal(versionFromInstallerName('Pi-Desktop-0.5.6-arm64.zip'), '0.5.6');
  assert.equal(versionFromInstallerName('setup.exe'), null);
});

test('versions compare numerically with prereleases before releases', () => {
  assert.ok(compareVersions('0.5.10', '0.5.9') > 0);
  assert.equal(compareVersions('0.5.6', '0.5.6'), 0);
  assert.ok(compareVersions('0.6.0-rc.1', '0.6.0') < 0);
  assert.ok(compareVersions('0.6.0-rc.10', '0.6.0-rc.2') > 0);
  assert.equal(compareVersions('latest', '0.5.6'), null);
});

test('the installed version and older pending installers are removed', async t => {
  for (const name of ['Pi-Desktop-Setup-0.5.6-x64.exe', 'Pi-Desktop-Setup-0.5.5-x64.exe']) {
    const { cacheDir, pending } = cacheWithPending(t, name);
    assert.equal(await removeInstalledPendingUpdate(cacheDir, '0.5.6'), true);
    assert.equal(existsSync(pending), false);
    // The differential-download base written by the NSIS installer stays.
    assert.equal(existsSync(join(cacheDir, 'installer.exe')), true);
    assert.equal(existsSync(join(cacheDir, 'current.blockmap')), true);
  }
});

test('a newer downloaded-but-not-installed update is kept', async t => {
  const { cacheDir, pending } = cacheWithPending(t, 'Pi-Desktop-Setup-0.5.7-x64.exe');
  assert.equal(await removeInstalledPendingUpdate(cacheDir, '0.5.6'), false);
  assert.equal(existsSync(join(pending, 'Pi-Desktop-Setup-0.5.7-x64.exe')), true);
});

test('old pending metadata cannot discard another download or a file left by a different update', async t => {
  const old = 'Pi-Desktop-Setup-0.5.6-x64.exe';
  for (const extra of ['Pi-Desktop-Setup-0.5.7-x64.exe', 'temp-new.exe', 'other.txt']) {
    const { cacheDir, pending } = cacheWithPending(t, old);
    writeFileSync(join(pending, extra), 'keep');
    assert.equal(await removeInstalledPendingUpdate(cacheDir, '0.5.6'), false);
    assert.ok(existsSync(join(pending, extra)));
    assert.ok(existsSync(join(pending, old)));
  }
});

test('a pending differential block map belongs to the confirmed installer, not the base cache', async t => {
  const { cacheDir, pending } = cacheWithPending(t, 'Pi-Desktop-Setup-0.5.5-x64.exe');
  writeFileSync(join(pending, 'current.blockmap'), 'pending');
  assert.equal(await removeInstalledPendingUpdate(cacheDir, '0.5.6'), true);
  assert.equal(existsSync(pending), false);
  assert.equal(existsSync(join(cacheDir, 'current.blockmap')), true);
});

test('unknown or missing pending metadata leaves the cache alone', async t => {
  const empty = cacheWithPending(t);
  assert.equal(await removeInstalledPendingUpdate(empty.cacheDir, '0.5.6'), false);
  assert.equal(existsSync(empty.pending), true);

  const odd = cacheWithPending(t, 'setup.exe');
  assert.equal(await removeInstalledPendingUpdate(odd.cacheDir, '0.5.6'), false);
  assert.equal(existsSync(join(odd.pending, 'setup.exe')), true);

  const none = temporaryDir(t);
  assert.equal(await removeInstalledPendingUpdate(none, '0.5.6'), false);
});

test('the cache dir comes from app-update.yml and stays one segment under LOCALAPPDATA', async t => {
  const resources = temporaryDir(t, 'pi-resources-');
  const saved = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = join(tmpdir(), 'fake-local');
  try {
    writeFileSync(join(resources, 'app-update.yml'), "provider: generic\nurl: https://example.com/\nupdaterCacheDirName: '@pidesktopdesktop-updater'\n");
    assert.equal(await windowsUpdaterCacheDir(resources), join(tmpdir(), 'fake-local', '@pidesktopdesktop-updater'));
    writeFileSync(join(resources, 'app-update.yml'), 'updaterCacheDirName: ../escape\n');
    assert.equal(await windowsUpdaterCacheDir(resources), null);
    assert.equal(await windowsUpdaterCacheDir(join(resources, 'missing')), null);
  } finally {
    if (saved === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = saved;
  }
});
