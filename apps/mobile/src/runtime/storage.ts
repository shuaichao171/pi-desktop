/**
 * Storage for saved desktop environments on iOS / Android:
 * - Access tokens live exclusively in iOS Keychain / Android Keystore (expo-secure-store).
 * - Non-secret environment metadata & routes live in app document storage (expo-file-system)
 *   to avoid SecureStore's 2 KiB per-item limit when hosts accumulate routes.
 * - All reads/writes are serialized through a single queue so concurrent saves can never
 *   resurrect a forgotten host or interleave one-time legacy migration.
 */

import * as FileSystem from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import type { SavedRemoteEnvironment } from '@pidesktop/shared/remoteClient';
import type { RemoteDirectoryRoute } from '@pidesktop/shared/remoteDirectory';

const ENV_INDEX_KEY = 'pidesktop_remote_env_index_v1';
const META_FILE_NAME = 'pidesktop-remote-envs.json';
const tokenKey = (envId: string) => `pidesktop_remote_tok_${envId.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const webRtcKey = (envId: string) => `pidesktop_remote_rtc_${envId.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const relayKey = (envId: string) => `pidesktop_remote_relay_${envId.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const directoryKey = (envId: string) => `pidesktop_remote_directory_${envId.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const metaKey = (envId: string) => `pidesktop_remote_meta_${envId.replace(/[^a-zA-Z0-9._-]/g, '_')}`;

type StoredEnvironmentMeta = Omit<SavedRemoteEnvironment, 'accessToken' | 'directory'> & {
  readonly directory?: Omit<RemoteDirectoryRoute, 'readToken'>;
};

interface StoredEnvironmentsFile {
  version: 1;
  environments: StoredEnvironmentMeta[];
}

let storageQueue: Promise<unknown> = Promise.resolve();

function enqueueStorageOp<T>(work: () => Promise<T>): Promise<T> {
  const run = storageQueue.then(work, work);
  storageQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function metaFileUri(): string {
  if (!FileSystem.documentDirectory) {
    throw new Error('App document directory is unavailable');
  }
  return `${FileSystem.documentDirectory}${META_FILE_NAME}`;
}

function isStoredEnvironmentMeta(value: unknown): value is StoredEnvironmentMeta {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.environmentId === 'string' && item.environmentId.length > 0 && Array.isArray(item.routes);
}

async function safeDeleteSecureItem(key: string): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(key);
  } catch {
    // ignore missing or already-deleted item
  }
}

async function writeMetadataList(items: readonly StoredEnvironmentMeta[]): Promise<void> {
  const payload: StoredEnvironmentsFile = {
    version: 1,
    environments: [...items],
  };
  await FileSystem.writeAsStringAsync(metaFileUri(), JSON.stringify(payload));
}

async function migrateLegacySecureStoreMetadata(): Promise<StoredEnvironmentMeta[]> {
  // Let unexpected SecureStore I/O errors propagate so we never silently treat them as empty.
  const rawIndex = await SecureStore.getItemAsync(ENV_INDEX_KEY);
  if (!rawIndex) return [];

  let ids: string[];
  try {
    const parsed = JSON.parse(rawIndex);
    ids = Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }

  const migrated: StoredEnvironmentMeta[] = [];
  for (const id of ids) {
    const rawMeta = await SecureStore.getItemAsync(metaKey(id));
    if (!rawMeta) continue;
    try {
      const parsed = JSON.parse(rawMeta) as unknown;
      if (isStoredEnvironmentMeta(parsed)) {
        migrated.push(parsed);
      }
    } catch {
      // skip corrupt legacy record
    }
  }

  // Persist migrated file before cleaning up legacy SecureStore metadata entries.
  await writeMetadataList(migrated);
  await Promise.all([
    safeDeleteSecureItem(ENV_INDEX_KEY),
    ...ids.map((id) => safeDeleteSecureItem(metaKey(id))),
  ]);
  return migrated;
}

async function readMetadataList(): Promise<StoredEnvironmentMeta[]> {
  const uri = metaFileUri();
  const info = await FileSystem.getInfoAsync(uri);
  if (!info.exists) {
    return migrateLegacySecureStoreMetadata();
  }
  const raw = await FileSystem.readAsStringAsync(uri);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Saved environments metadata file is unreadable');
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { environments?: unknown }).environments)
      ? (parsed as { environments: unknown[] }).environments
      : null;
  if (!list) {
    throw new Error('Saved environments metadata file has an invalid format');
  }
  return list.filter(isStoredEnvironmentMeta);
}

async function hydrateEnvironments(
  metas: readonly StoredEnvironmentMeta[],
  knownTokens?: ReadonlyMap<string, string>,
): Promise<SavedRemoteEnvironment[]> {
  const results: SavedRemoteEnvironment[] = [];
  for (const meta of metas) {
    const known = knownTokens?.get(meta.environmentId);
    const accessToken = known !== undefined ? known : await SecureStore.getItemAsync(tokenKey(meta.environmentId));
    if (!accessToken) continue;
    const key = meta.routes.some((route) => route.webRtc)
      ? await SecureStore.getItemAsync(webRtcKey(meta.environmentId))
      : null;
    const savedRelayKey = meta.routes.some((route) => route.relay)
      ? await SecureStore.getItemAsync(relayKey(meta.environmentId))
      : null;
    const directoryToken = meta.directory ? await SecureStore.getItemAsync(directoryKey(meta.environmentId)) : null;
    // Never silently turn a directory pairing into a legacy, unsigned connection.
    if (meta.directory && !directoryToken) continue;
    const routes = meta.routes.map((route) => ({
      ...route,
      ...(route.webRtc ? { webRtc: {
        signalingUrl: route.webRtc.signalingUrl, room: route.webRtc.room, hostPublicKey: route.webRtc.hostPublicKey,
        ...(key ? { key } : {}),
      } } : {}),
      ...(route.relay ? { relay: {
        url: route.relay.url, room: route.relay.room, hostPublicKey: route.relay.hostPublicKey,
        ...(savedRelayKey ? { key: savedRelayKey } : {}),
      } } : {}),
    }));
    const { directory, ...metadata } = meta;
    results.push({ ...metadata, routes, accessToken,
      ...(directory && directoryToken ? { directory: { ...directory, readToken: directoryToken } } : {}) });
  }
  return results;
}

export function loadSavedEnvironments(): Promise<SavedRemoteEnvironment[]> {
  return enqueueStorageOp(async () => {
    const metas = await readMetadataList();
    return hydrateEnvironments(metas);
  });
}

export function saveEnvironment(env: SavedRemoteEnvironment): Promise<SavedRemoteEnvironment[]> {
  return enqueueStorageOp(async () => {
    const existingMeta = await readMetadataList();
    const { accessToken, routes, directory, ...metadata } = env;
    const key = routes.find((route) => route.webRtc?.key)?.webRtc?.key;
    const newRelayKey = routes.find((route) => route.relay?.key)?.relay?.key;
    const meta: StoredEnvironmentMeta = {
      ...metadata,
      ...(directory ? { directory: { url: directory.url, publicKey: directory.publicKey } } : {}),
      routes: routes.map((route) => {
        const { webRtc, relay, ...rest } = route;
        return {
          ...rest,
          ...(webRtc ? { webRtc: { signalingUrl: webRtc.signalingUrl, room: webRtc.room, hostPublicKey: webRtc.hostPublicKey } } : {}),
          ...(relay ? { relay: { url: relay.url, room: relay.room, hostPublicKey: relay.hostPublicKey } } : {}),
        };
      }),
    };
    const nextMeta = [meta, ...existingMeta.filter((item) => item.environmentId !== env.environmentId)];
    await SecureStore.setItemAsync(tokenKey(env.environmentId), accessToken);
    if (key) await SecureStore.setItemAsync(webRtcKey(env.environmentId), key);
    if (newRelayKey) await SecureStore.setItemAsync(relayKey(env.environmentId), newRelayKey);
    if (directory) await SecureStore.setItemAsync(directoryKey(env.environmentId), directory.readToken);
    await writeMetadataList(nextMeta);
    if (!meta.routes.some((route) => route.webRtc)) await safeDeleteSecureItem(webRtcKey(env.environmentId));
    if (!meta.routes.some((route) => route.relay)) await safeDeleteSecureItem(relayKey(env.environmentId));
    if (!directory) await safeDeleteSecureItem(directoryKey(env.environmentId));
    return hydrateEnvironments(nextMeta, new Map([[env.environmentId, accessToken]]));
  });
}

export function removeSavedEnvironment(environmentId: string): Promise<SavedRemoteEnvironment[]> {
  return enqueueStorageOp(async () => {
    const existingMeta = await readMetadataList();
    const nextMeta = existingMeta.filter((item) => item.environmentId !== environmentId);
    await writeMetadataList(nextMeta);
    await Promise.all([
      safeDeleteSecureItem(tokenKey(environmentId)),
      safeDeleteSecureItem(metaKey(environmentId)),
      safeDeleteSecureItem(webRtcKey(environmentId)),
      safeDeleteSecureItem(relayKey(environmentId)),
      safeDeleteSecureItem(directoryKey(environmentId)),
    ]);
    return hydrateEnvironments(nextMeta);
  });
}
