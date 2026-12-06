import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@pidesktop/shared/')) {
      return nextResolve(new URL(`../../../packages/shared/src/${specifier.split('/').at(-1)}.ts`, import.meta.url).href, context);
    }
    return nextResolve(specifier, context);
  },
});

const { androidApkFileName } = await import('../../../packages/shared/src/mobileApp.ts');
const { androidReleaseFromGitHub, compareVersions, downloadPercent, githubLatestReleaseApiUrl, isNewerVersion, parseStableVersion } = await import(
  '../src/runtime/appUpdateModel.ts'
);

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
