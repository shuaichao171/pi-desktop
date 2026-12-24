import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@pidesktop/shared/')) {
      return nextResolve(new URL(`../../../packages/shared/src/${specifier.split('/').at(-1)}.ts`, import.meta.url).href, context);
    }
    return nextResolve(specifier, context);
  },
});

const { androidApkFileName } = await import('../../../packages/shared/src/mobileApp.ts');
const appUpdateModel = await import('../src/runtime/appUpdateModel.ts');
const { androidReleaseFromGitHub, compareVersions, downloadPercent, githubLatestReleaseApiUrl, isNewerVersion, parseStableVersion } = appUpdateModel;

function githubRelease(overrides = {}) {
  return {
    tag_name: 'v0.5.35',
    name: 'v0.5.35',
    body: '## 0.5.35\n\n- Fix remote pairing\n',
    draft: false,
    prerelease: false,
    assets: [
      { name: 'Pi-Desktop-0.5.35-win-setup.exe', size: 123, browser_download_url: 'https://github.com/shuaichao171/pi-desktop/releases/download/v0.5.35/win.exe' },
      { name: 'Pi-Desktop-Remote-0.5.35-android-x86_64.apk', size: 456, browser_download_url: 'https://github.com/x/y' },
      { name: androidApkFileName('0.5.35'), size: 78_900_000, browser_download_url: 'https://github.com/shuaichao171/pi-desktop/releases/download/v0.5.35/Pi-Desktop-Remote-0.5.35-android-arm64.apk' },
    ],
    ...overrides,
  };
}

test('the update check targets the latest release of the repository that publishes the APK', () => {
  assert.equal(githubLatestReleaseApiUrl(), 'https://api.github.com/repos/shuaichao171/pi-desktop/releases/latest');
  assert.equal(githubLatestReleaseApiUrl('https://github.com/owner/repo/releases/'), 'https://api.github.com/repos/owner/repo/releases/latest');
  assert.equal(githubLatestReleaseApiUrl('https://gitlab.com/owner/repo/releases'), null);
});

test('only stable X.Y.Z tags are versions', () => {
  assert.deepEqual(parseStableVersion('v0.5.34'), [0, 5, 34]);
  assert.deepEqual(parseStableVersion('1.20.3'), [1, 20, 3]);
  assert.equal(parseStableVersion('0.6.0-beta.1'), null);
  assert.equal(parseStableVersion('v0.5'), null);
  assert.equal(parseStableVersion(5), null);
  assert.equal(parseStableVersion(null), null);
});

test('version order follows numbers, not strings', () => {
  assert.equal(isNewerVersion('v0.5.35', '0.5.34'), true);
  assert.equal(isNewerVersion('0.10.0', '0.9.9'), true);
  assert.equal(isNewerVersion('1.0.0', '0.9.9'), true);
  assert.equal(isNewerVersion('0.5.34', 'v0.5.34'), false);
  assert.equal(isNewerVersion('0.5.33', '0.5.34'), false);
  assert.equal(isNewerVersion('dev-build', '0.5.34'), false);
  assert.ok(compareVersions([0, 5, 34], [0, 5, 35]) < 0);
});

test('the arm64 phone APK is picked from the release assets by its published name', () => {
  const release = androidReleaseFromGitHub(githubRelease());
  assert.equal(release.version, '0.5.35');
  assert.equal(release.asset.name, 'Pi-Desktop-Remote-0.5.35-android-arm64.apk');
  assert.equal(release.asset.size, 78_900_000);
  assert.ok(release.asset.url.startsWith('https://github.com/shuaichao171/pi-desktop/releases/download/v0.5.35/'));
  assert.equal(release.notes, '## 0.5.35\n\n- Fix remote pairing');
});

test('a release without the phone APK is no update at all', () => {
  const assets = githubRelease().assets.filter((asset) => !asset.name.includes('arm64'));
  assert.equal(androidReleaseFromGitHub(githubRelease({ assets })), null);
  assert.equal(androidReleaseFromGitHub(githubRelease({ assets: [] })), null);
  assert.equal(androidReleaseFromGitHub({ tag_name: 'v0.5.35' }), null);
});

test('drafts, prereleases, odd tags and plain-file links never count', () => {
  assert.equal(androidReleaseFromGitHub(githubRelease({ draft: true })), null);
  assert.equal(androidReleaseFromGitHub(githubRelease({ prerelease: true })), null);
  assert.equal(androidReleaseFromGitHub(githubRelease({ tag_name: 'v0.6.0-beta.1' })), null);
  const insecure = githubRelease().assets.map((asset) => (asset.name.includes('arm64') ? { ...asset, browser_download_url: 'http://example.com/a.apk' } : asset));
  assert.equal(androidReleaseFromGitHub(githubRelease({ assets: insecure })), null);
});

test('a missing asset size is reported as unknown, not as zero bytes', () => {
  const assets = githubRelease().assets.map((asset) => (asset.name.includes('arm64') ? { name: asset.name, browser_download_url: asset.browser_download_url } : asset));
  assert.equal(androidReleaseFromGitHub(githubRelease({ assets })).asset.size, 0);
  assert.equal(androidReleaseFromGitHub(githubRelease({ body: '   ' })).notes, null);
  assert.equal(androidReleaseFromGitHub(null), null);
  assert.equal(androidReleaseFromGitHub('release'), null);
});

test('progress is a whole percent and unknown totals stay unknown', () => {
  assert.equal(downloadPercent(0, 200), 0);
  assert.equal(downloadPercent(50, 200), 25);
  assert.equal(downloadPercent(200, 200), 100);
  assert.equal(downloadPercent(300, 200), 100);
  assert.equal(downloadPercent(50, null), null);
  assert.equal(downloadPercent(50, 0), null);
  assert.equal(downloadPercent(50, Number.NaN), null);
});

test('the Android manifest asks to install packages, which the system installer requires', () => {
  const config = JSON.parse(readFileSync(new URL('../app.json', import.meta.url), 'utf8'));
  assert.ok(config.expo.android.permissions.includes('android.permission.REQUEST_INSTALL_PACKAGES'));
  assert.ok(config.expo.android.permissions.includes('android.permission.INTERNET'));
});

// The runtime module runs against an in-memory file system, a scripted GitHub response and downloads that the
// test settles by hand, so the interleaving of a check and a download is reproduced exactly.
const transpile = (path) => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
const apkRelease = (version, size) => ({
  tag_name: `v${version}`,
  draft: false,
  prerelease: false,
  assets: [
    {
      name: androidApkFileName(version),
      size,
      browser_download_url: `https://github.com/shuaichao171/pi-desktop/releases/download/v${version}/${androidApkFileName(version)}`,
    },
  ],
});

function updateRuntime() {
  const dir = 'file:///cache/app-update/';
  const files = new Map(); // Cache URI → bytes on disk.
  const downloads = [];
  const installs = [];
  const replies = []; // GitHub requests waiting for the test's answer.
  const fileSystem = {
    cacheDirectory: 'file:///cache/',
    makeDirectoryAsync: async () => {},
    deleteAsync: async (uri) => { files.delete(uri); },
    getInfoAsync: async (uri) => ({ exists: files.has(uri), size: files.get(uri) ?? 0, isDirectory: false, modificationTime: 0 }),
    readDirectoryAsync: async (path) => [...files.keys()].filter((uri) => uri.startsWith(path)).map((uri) => uri.slice(path.length)),
    getContentUriAsync: async (uri) => `content:/${uri}`,
    createDownloadResumable(url, destination, _options, progress) {
      let settle;
      const done = new Promise((resolve, reject) => { settle = { resolve, reject }; });
      const task = { url, destination, progress, downloadAsync: () => done };
      downloads.push({ ...settle, task });
      return task;
    },
  };
  const exports = {};
  vm.runInNewContext(transpile('../src/runtime/appUpdate.ts'), {
    exports,
    __DEV__: false,
    fetch: () => new Promise((resolve) => { replies.push({ answer: (payload) => resolve({ ok: true, json: async () => payload }) }); }),
    AbortController, setTimeout, clearTimeout, Date,
    require(specifier) {
      if (specifier === 'react') return { useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot() };
      if (specifier === 'react-native') return { Platform: { OS: 'android' }, AppState: { addEventListener: () => ({ remove() {} }) } };
      if (specifier === 'expo-constants') return { default: { expoConfig: { version: '0.5.34' } } };
      if (specifier === 'expo-file-system') return fileSystem;
      if (specifier === 'expo-intent-launcher') return { startActivityAsync: async (_, intent) => { installs.push(intent.data); } };
      if (specifier === './appUpdateModel') return appUpdateModel;
      throw new Error(`unexpected import: ${specifier}`);
    },
  });
  return { api: exports, dir, files, fileSystem, downloads, installs, replies, state: () => exports.useAppUpdate() };
}

/** Runs one check: its GitHub request is in flight for a moment, then it is answered with `payload`. */
async function check(runtime, payload) {
  const done = runtime.api.checkForAppUpdate();
  await flush();
  runtime.replies.shift()?.answer(payload);
  await done;
}

/** Finishes a download: the APK is on disk with `bytes` and the transfer reports HTTP 200. */
function finishDownload(runtime, entry, bytes) {
  runtime.files.set(entry.task.destination, bytes);
  entry.resolve({ status: 200, uri: entry.task.destination });
}

test('late progress cannot revive a failed download or block installation after a retry', async () => {
  const runtime = updateRuntime();
  await check(runtime, apkRelease('0.5.35', 1000));
  const first = runtime.api.downloadAppUpdate();
  const entry = runtime.downloads.at(-1);
  entry.resolve({ status: 503 });
  await first;
  entry.task.progress({ totalBytesWritten: 100, totalBytesExpectedToWrite: 1000 });
  assert.equal(runtime.state().phase, 'failed');
  const retry = runtime.api.retryAppUpdate();
  await flush();
  const fresh = runtime.downloads.at(-1);
  entry.task.progress({ totalBytesWritten: 1000, totalBytesExpectedToWrite: 1000 });
  assert.equal(runtime.state().received, 0);
  finishDownload(runtime, fresh, 1000);
  await retry;
  fresh.task.progress({ totalBytesWritten: 1000, totalBytesExpectedToWrite: 1000 });
  assert.equal(runtime.state().phase, 'ready');
});

test('double tapping install opens just one installer and a later tap still works', async () => {
  const runtime = updateRuntime();
  await check(runtime, apkRelease('0.5.35', 1000));
  const download = runtime.api.downloadAppUpdate();
  await flush();
  finishDownload(runtime, runtime.downloads.at(-1), 1000);
  await download;
  await Promise.all([runtime.api.installAppUpdate(), runtime.api.installAppUpdate()]);
  assert.equal(runtime.installs.length, 1);
  await runtime.api.installAppUpdate();
  assert.equal(runtime.installs.length, 2);
});

test('an installer retry cannot use an old size check to launch a newly announced, absent APK', async () => {
  const runtime = updateRuntime();
  await check(runtime, apkRelease('0.5.35', 1000));
  const download = runtime.api.downloadAppUpdate();
  await flush();
  finishDownload(runtime, runtime.downloads.at(-1), 1000);
  await download;
  const { getContentUriAsync, getInfoAsync } = runtime.fileSystem;
  runtime.fileSystem.getContentUriAsync = async () => { throw new Error('Installer unavailable'); };
  await runtime.api.installAppUpdate();
  assert.equal(runtime.state().phase, 'failed');
  runtime.fileSystem.getContentUriAsync = getContentUriAsync;
  const deferred = Promise.withResolvers();
  runtime.fileSystem.getInfoAsync = () => deferred.promise;
  const retry = runtime.api.retryAppUpdate();
  runtime.fileSystem.getInfoAsync = getInfoAsync;
  await check(runtime, apkRelease('0.5.36', 2000));
  deferred.resolve({ exists: true, size: 1000 });
  await retry;
  assert.deepEqual(runtime.installs, []);
  assert.equal(runtime.state().version, '0.5.36');
  assert.equal(runtime.state().phase, 'available');
});

test('tapping the visible version during a cache check downloads that version', async () => {
  const runtime = updateRuntime();
  await check(runtime, apkRelease('0.5.35', 1000));
  const started = Promise.withResolvers(), inspected = Promise.withResolvers();
  const original = runtime.fileSystem.getInfoAsync;
  runtime.fileSystem.getInfoAsync = () => { started.resolve(); return inspected.promise; };
  const checkAgain = check(runtime, apkRelease('0.5.36', 2000));
  await started.promise;
  assert.equal(runtime.state().version, '0.5.35');
  const download = runtime.api.downloadAppUpdate();
  const entry = runtime.downloads.at(-1);
  runtime.fileSystem.getInfoAsync = original;
  inspected.resolve({ exists: false });
  await checkAgain;
  assert.equal(entry.task.destination, runtime.dir + androidApkFileName('0.5.35'));
  finishDownload(runtime, entry, 1000);
  await download;
  assert.equal(runtime.state().phase, 'ready');
  assert.equal(runtime.state().version, '0.5.35');
});

test('a check that returns while the announced APK is downloading keeps that download as the target', async () => {
  const runtime = updateRuntime();
  await check(runtime, apkRelease('0.5.35', 78_900_000));
  assert.equal(runtime.state().phase, 'available');
  assert.equal(runtime.state().version, '0.5.35');

  // Back from the background: the re-check starts while the pill still offers v0.5.35 ...
  const recheck = runtime.api.checkForAppUpdate();
  await flush();
  // ... and the user taps download before GitHub answers.
  const download = runtime.api.downloadAppUpdate();
  await flush();
  const entry = runtime.downloads.at(-1);
  assert.match(entry.task.url, /v0\.5\.35\/Pi-Desktop-Remote-0\.5\.35-android-arm64\.apk$/);
  assert.equal(runtime.state().phase, 'downloading');
  runtime.files.set(entry.task.destination, 1000); // Bytes written so far.

  runtime.replies.shift().answer(apkRelease('0.5.36', 79_000_000));
  await recheck;
  assert.equal(runtime.state().phase, 'downloading');
  assert.equal(runtime.state().version, '0.5.35');
  assert.equal(runtime.files.get(entry.task.destination), 1000, 'the file being downloaded is not deleted');

  finishDownload(runtime, entry, 78_900_000);
  await download;
  assert.equal(runtime.state().phase, 'ready');
  assert.equal(runtime.state().version, '0.5.35');
  assert.deepEqual([...runtime.files.keys()], [entry.task.destination]);

  // While the APK waits for the installer the newer release is not announced either; the next launch finds it.
  await check(runtime, apkRelease('0.5.36', 79_000_000));
  assert.equal(runtime.state().phase, 'ready');
  assert.equal(runtime.state().version, '0.5.35');
});

test('the same release found again mid-download neither flips the pill nor passes the partial file as complete', async () => {
  const runtime = updateRuntime();
  await check(runtime, apkRelease('0.5.35', 0)); // Unknown size: any file of that name passes the size check.
  const recheck = runtime.api.checkForAppUpdate();
  await flush();
  const download = runtime.api.downloadAppUpdate();
  await flush();
  const entry = runtime.downloads.at(-1);
  runtime.files.set(entry.task.destination, 4096); // Partially written.
  runtime.replies.shift().answer(apkRelease('0.5.35', 0));
  await recheck;
  assert.equal(runtime.state().phase, 'downloading');
  assert.equal(runtime.state().version, '0.5.35');
  assert.equal(runtime.files.get(entry.task.destination), 4096);
  finishDownload(runtime, entry, 50_000_000);
  await download;
  assert.equal(runtime.state().phase, 'ready');
  assert.equal(runtime.state().version, '0.5.35');
});

test('while nothing is in flight a newer release replaces the announcement and removes the superseded APK', async () => {
  const runtime = updateRuntime();
  await check(runtime, apkRelease('0.5.35', 78_900_000));
  runtime.files.set(`${runtime.dir}${androidApkFileName('0.5.35')}`, 1000); // An interrupted download of the previous announcement.
  await check(runtime, apkRelease('0.5.36', 79_000_000));
  assert.equal(runtime.state().phase, 'available');
  assert.equal(runtime.state().version, '0.5.36');
  assert.deepEqual([...runtime.files.keys()], []);
  runtime.files.set(`${runtime.dir}${androidApkFileName('0.5.36')}`, 79_000_000); // Downloaded earlier, never installed.
  await check(runtime, apkRelease('0.5.36', 79_000_000));
  assert.equal(runtime.state().phase, 'ready');
  assert.equal(runtime.state().version, '0.5.36');
});
