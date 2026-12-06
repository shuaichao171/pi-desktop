import { PI_DESKTOP_RELEASES_URL, androidApkFileName } from '@pidesktop/shared/mobileApp';

const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export type StableVersion = readonly [number, number, number];

/** `v0.5.34` or `0.5.34` → [0, 5, 34]; null for prerelease tags, dev builds and anything else. */
export function parseStableVersion(value: unknown): StableVersion | null {
  if (typeof value !== 'string') return null;
  const match = STABLE_VERSION.exec(value.replace(/^[vV]/, ''));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Positive when `a` is newer than `b`, negative when older, zero when equal. */
export function compareVersions(a: StableVersion, b: StableVersion): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function isNewerVersion(candidate: unknown, current: unknown): boolean {
  const next = parseStableVersion(candidate);
  const installed = parseStableVersion(current);
  return next !== null && installed !== null && compareVersions(next, installed) > 0;
}

/** GitHub REST endpoint for the newest published release of the repository behind `releasesUrl`. */
export function githubLatestReleaseApiUrl(releasesUrl: string = PI_DESKTOP_RELEASES_URL): string | null {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/?$/i.exec(releasesUrl);
  return match ? `https://api.github.com/repos/${match[1]}/${match[2]}/releases/latest` : null;
}

export interface AndroidReleaseAsset {
  readonly name: string;
  readonly url: string;
  /** Bytes; 0 when GitHub did not report a size. */
  readonly size: number;
}

export interface AndroidRelease {
  readonly version: string;
  readonly asset: AndroidReleaseAsset;
  /** Release body, which GitHub shows as the release notes. */
  readonly notes: string | null;
}

interface GitHubAsset {
  readonly name?: unknown;
  readonly browser_download_url?: unknown;
  readonly size?: unknown;
}

/**
 * The phone APK in a GitHub release payload (`/releases/latest`). Only a stable tag carrying exactly the
 * asset the release workflow publishes (`Pi-Desktop-Remote-<version>-android-arm64.apk`) counts, so a
 * release without an Android build or with a differently named file is simply "no update".
 */
export function androidReleaseFromGitHub(payload: unknown): AndroidRelease | null {
  if (!payload || typeof payload !== 'object') return null;
  const release = payload as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; body?: unknown; assets?: unknown };
  if (release.draft === true || release.prerelease === true) return null;
  const version = parseStableVersion(release.tag_name);
  if (!version || !Array.isArray(release.assets)) return null;
  const versionText = version.join('.');
  const name = androidApkFileName(versionText);
  const asset = release.assets.find((entry): entry is GitHubAsset => typeof entry === 'object' && entry !== null && (entry as GitHubAsset).name === name);
  if (!asset || typeof asset.browser_download_url !== 'string' || !asset.browser_download_url.startsWith('https://')) return null;
  const notes = typeof release.body === 'string' ? release.body.trim().slice(0, 4000) : '';
  return {
    version: versionText,
    asset: { name, url: asset.browser_download_url, size: typeof asset.size === 'number' && asset.size > 0 ? asset.size : 0 },
    notes: notes || null,
  };
}

/** Whole percent for a progress display; null while the total size is unknown. */
export function downloadPercent(received: number, total: number | null): number | null {
  if (total === null || !Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.floor((received / total) * 100)));
}
