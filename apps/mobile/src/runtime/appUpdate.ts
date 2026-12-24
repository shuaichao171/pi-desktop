import { useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';
import Constants from 'expo-constants';
import {
  cacheDirectory,
  createDownloadResumable,
  deleteAsync,
  getContentUriAsync,
  getInfoAsync,
  makeDirectoryAsync,
  readDirectoryAsync,
  type DownloadResumable,
} from 'expo-file-system';
import * as IntentLauncher from 'expo-intent-launcher';
import {
  androidReleaseFromGitHub,
  githubLatestReleaseApiUrl,
  compareVersions,
  parseStableVersion,
  type AndroidRelease,
  type StableVersion,
} from './appUpdateModel';

const CHECK_TIMEOUT_MS = 15_000;
/** A session kept for days still learns about a new release, without polling. */
const RECHECK_AFTER_MS = 6 * 60 * 60 * 1000;
const MIN_BACKGROUND_MS = 60_000;
const PROGRESS_INTERVAL_MS = 250;
const UPDATE_DIR = 'app-update/';
/** Intent.FLAG_GRANT_READ_URI_PERMISSION: the system installer may read the content URI it is handed. */
const FLAG_GRANT_READ_URI_PERMISSION = 1;
const APK_MIME_TYPE = 'application/vnd.android.package-archive';
const INTENT_ACTION_VIEW = 'android.intent.action.VIEW';

export type AppUpdateState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'available'; readonly version: string }
  | { readonly phase: 'downloading'; readonly version: string; readonly received: number; readonly total: number | null }
  | { readonly phase: 'ready'; readonly version: string }
  | { readonly phase: 'failed'; readonly version: string; readonly message: string };

let state: AppUpdateState = { phase: 'idle' };
const listeners = new Set<() => void>();
let release: AndroidRelease | null = null;
let fileUri: string | null = null;
let downloader: DownloadResumable | null = null;
let installing = false;
let lastCheckedAt = 0;

function setState(next: AppUpdateState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getState(): AppUpdateState {
  return state;
}

/** Live update state for the header pill; `idle` everywhere except Android release builds with a newer release. */
export function useAppUpdate(): AppUpdateState {
  return useSyncExternalStore(subscribe, getState, getState);
}

/** The installed version; null for development builds that do not carry a stable X.Y.Z version. */
function installedVersion(): StableVersion | null {
  return parseStableVersion(Constants.expoConfig?.version);
}

/** True when the APK of `target` is on disk at `uri` and has the published size (any size when it is unknown). */
async function apkIsComplete(target: AndroidRelease, uri: string): Promise<boolean> {
  try {
    const info = await getInfoAsync(uri);
    return info.exists && (target.asset.size === 0 || info.size === target.asset.size);
  } catch {
    return false;
  }
}

/** A download is running or its APK is waiting for the installer: the announced release must not change now. */
function updateInFlight(): boolean {
  return downloader !== null || state.phase === 'downloading' || state.phase === 'ready';
}

function removeFile(uri: string): Promise<void> {
  return deleteAsync(uri).catch(() => {});
}

/** Deletes APKs of releases that were superseded before they were installed. */
async function removeSupersededDownloads(keep: string): Promise<void> {
  if (!cacheDirectory) return;
  const dir = `${cacheDirectory}${UPDATE_DIR}`;
  let entries: string[];
  try {
    entries = await readDirectoryAsync(dir);
  } catch {
    return; // Nothing has been downloaded yet.
  }
  await Promise.all(entries.filter((name) => name !== keep).map((name) => removeFile(`${dir}${name}`)));
}

async function fetchLatestRelease(): Promise<unknown> {
  const apiUrl = githubLatestReleaseApiUrl();
  if (!apiUrl) throw new Error('Unknown release source');
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), CHECK_TIMEOUT_MS);
  try {
    const response = await fetch(apiUrl, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'pi-desktop-remote-update-check' },
      signal: abort.signal,
    });
    if (!response.ok) return null; // Offline or rate limited (403/429): nothing to announce.
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Quiet check against GitHub Releases. Only an Android release build qualifies: Expo Go and development
 * builds would otherwise offer to install the published APK next to themselves. Failures stay silent; the
 * header pill is the whole notice and only appears once a newer release is confirmed.
 */
export async function checkForAppUpdate(now = Date.now()): Promise<void> {
  if (Platform.OS !== 'android' || __DEV__) return;
  if (updateInFlight() || !cacheDirectory) return;
  const current = installedVersion();
  if (!current) return;
  lastCheckedAt = now;
  // The APK of an update that was just installed, or of a release that was never installed, goes first.
  await removeSupersededDownloads(release?.asset.name ?? '');
  let payload: unknown;
  try {
    payload = await fetchLatestRelease();
  } catch {
    return;
  }
  const found = androidReleaseFromGitHub(payload);
  if (!found) return;
  const next = parseStableVersion(found.version);
  if (!next || compareVersions(next, current) <= 0) return;
  // A download or an install prompt that started while the check was waiting for GitHub keeps its release:
  // its file is not deleted, and its completion is judged against its own version, path and size.
  if (updateInFlight()) return;
  const previous = state;
  const destination = `${cacheDirectory}${UPDATE_DIR}${found.asset.name}`;
  const complete = await apkIsComplete(found, destination);
  // Keep the announced version and the tap target in sync while inspecting the cache.
  if (state !== previous || updateInFlight()) return;
  release = found;
  fileUri = destination;
  setState(complete ? { phase: 'ready', version: found.version } : { phase: 'available', version: found.version });
  await removeSupersededDownloads(found.asset.name);
}

/** Re-checks when the app comes back after a long stay in the background. */
export function watchAppUpdateOnResume(): { remove: () => void } {
  if (Platform.OS !== 'android' || __DEV__) return { remove() {} };
  let backgroundAt = 0;
  return AppState.addEventListener('change', (next) => {
    const now = Date.now();
    if (next === 'background') {
      backgroundAt = now;
    } else if (next === 'active' && now - backgroundAt >= MIN_BACKGROUND_MS && now - lastCheckedAt >= RECHECK_AFTER_MS) {
      void checkForAppUpdate(now);
    }
  });
}

/** Downloads the announced APK into the cache; progress goes to the pill. */
export async function downloadAppUpdate(): Promise<void> {
  const target = release;
  const destination = fileUri;
  if (!target || !destination || !cacheDirectory || downloader) return;
  if (state.phase === 'downloading' || state.phase === 'ready') return;
  setState({ phase: 'downloading', version: target.version, received: 0, total: target.asset.size || null });
  let lastProgress = 0;
  const task = createDownloadResumable(target.asset.url, destination, {}, ({ totalBytesWritten, totalBytesExpectedToWrite }) => {
    if (downloader !== task || state.phase !== 'downloading') return;
    const now = Date.now();
    const complete = totalBytesExpectedToWrite > 0 && totalBytesWritten >= totalBytesExpectedToWrite;
    if (!complete && now - lastProgress < PROGRESS_INTERVAL_MS) return;
    lastProgress = now;
    setState({
      phase: 'downloading',
      version: target.version,
      received: totalBytesWritten,
      total: totalBytesExpectedToWrite > 0 ? totalBytesExpectedToWrite : null,
    });
  });
  downloader = task;
  try {
    await makeDirectoryAsync(`${cacheDirectory}${UPDATE_DIR}`, { intermediates: true });
    // A partial file from an interrupted download restarts from scratch instead of resuming: the APK is
    // small, and a clean file keeps the size check below meaningful.
    await removeFile(destination);
    const result = await task.downloadAsync();
    if (!result || result.status !== 200) throw new Error(`HTTP ${result?.status ?? 'no response'}`);
    if (!(await apkIsComplete(target, destination))) throw new Error('The download is incomplete.');
    setState({ phase: 'ready', version: target.version });
  } catch (err) {
    await removeFile(destination);
    setState({ phase: 'failed', version: target.version, message: err instanceof Error ? err.message : String(err) });
  } finally {
    downloader = null;
  }
}

/**
 * Hands the downloaded APK to the system installer. Android 8+ asks the user to allow installs from this
 * app first; when they come back without installing, the pill stays "Install update" for a second tap.
 */
export async function installAppUpdate(): Promise<void> {
  const target = release;
  const downloaded = fileUri;
  if (!target || !downloaded || state.phase !== 'ready' || installing) return;
  installing = true;
  try {
    const contentUri = await getContentUriAsync(downloaded);
    await IntentLauncher.startActivityAsync(INTENT_ACTION_VIEW, { data: contentUri, type: APK_MIME_TYPE, flags: FLAG_GRANT_READ_URI_PERMISSION });
  } catch (err) {
    setState({ phase: 'failed', version: target.version, message: err instanceof Error ? err.message : String(err) });
  } finally {
    installing = false;
  }
}

/** One tap retries whatever failed: a complete APK goes back to the installer, anything else downloads again. */
export async function retryAppUpdate(): Promise<void> {
  const target = release;
  const failure = state;
  if (failure.phase !== 'failed' || !target || !fileUri) return;
  const complete = await apkIsComplete(target, fileUri);
  if (state !== failure || release !== target) return;
  if (complete) {
    setState({ phase: 'ready', version: target.version });
    return installAppUpdate();
  }
  setState({ phase: 'available', version: target.version });
  return downloadAppUpdate();
}
