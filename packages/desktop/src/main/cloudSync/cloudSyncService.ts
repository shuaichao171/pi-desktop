/**
 * Cloud backup service for the model-provider database (cc-switch style).
 *
 * The provider database is three files in the agent directory — models.json,
 * auth.json, model-prefs.json. Uploads wrap them in a versioned envelope and
 * push it to WebDAV or S3/R2; restores validate the envelope and hand it to the
 * agent service, which installs it atomically (old files are kept as
 * *.pi-desktop-backup). Auto-sync re-uploads after every provider change.
 */

import { createHmac, randomBytes } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { sameCloudSyncDestination } from '@pidesktop/shared/cloudSync';
import { describeProviderDatabase, parseModelPrefsData } from '@pidesktop/shared/providerBackup';
import type { UiCloudSyncBackupInfo, UiCloudSyncConfig, UiCloudSyncKind, UiCloudSyncRestoreResult, UiCloudSyncState, UiCloudSyncTestResult, UiCloudSyncUploadResult } from '@pidesktop/shared';
import { testWebdavConnection, webdavDownload, webdavUpload, type WebdavTarget } from './webdav.ts';
import { s3Download, s3Upload, testS3Connection, type CloudConnectionTest, type S3Target } from './s3.ts';
import { createCloudSyncStore, DEFAULT_REMOTE_PATH, isValidCloudSyncConfig, isValidDnsLabel, type CloudSyncStore, type StoredCloudSyncConfig } from './cloudSyncStore.ts';
import { MAX_BACKUP_BYTES } from './responseBody.ts';

const BACKUP_FORMAT = 'pi-desktop.provider-backup';
const BACKUP_VERSION = 1;
const AUTO_SYNC_DEBOUNCE_MS = 2000;
const MAX_MODELS_CHARS = 8_000_000;
const MAX_AUTH_CHARS = 8_000_000;
const MAX_PREFS_CHARS = 1_000_000;

class AutoSyncCancelledError extends Error {
	constructor() { super('自动同步已取消'); this.name = 'AbortError'; }
}

/** The three files that make up the provider database. */
export interface BackupFileSet {
	'models.json': string | null;
	'auth.json': string | null;
	'model-prefs.json': string | null;
}

interface ProviderBackupEnvelope {
	format: string;
	version: number;
	appVersion: string;
	uploadedAt: string | null;
	files: BackupFileSet;
}

export interface CloudSyncServiceDeps {
	/** Electron userData directory; cloud-sync.json lives at its root. */
	userDataPath: string;
	appVersion: string;
	agent: {
		restoreProviderBackup(files: { modelsJson: string | null; authJson: string | null; modelPrefsJson: string | null }): Promise<{ providers: number; models: number; credentials: number }>;
	};
	/** Broadcasts state updates to every renderer window. */
	onChanged: (state: UiCloudSyncState) => void;
}

export interface CloudSyncService {
	getState(): Promise<UiCloudSyncState>;
	saveConfig(config: UiCloudSyncConfig): Promise<UiCloudSyncState>;
	testConnection(config: UiCloudSyncConfig): Promise<UiCloudSyncTestResult>;
	upload(reason?: 'manual' | 'auto'): Promise<UiCloudSyncUploadResult>;
	inspect(): Promise<UiCloudSyncBackupInfo>;
	restore(revision: string): Promise<UiCloudSyncRestoreResult>;
	/** Debounced auto upload after any provider-database change. */
	onProviderDatabaseChanged(): void;
	dispose(): Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Validate the same file structures accepted on restore without logging their contents. */
function countDatabase(files: BackupFileSet) {
	if (files['model-prefs.json'] !== null) {
		try { parseModelPrefsData(files['model-prefs.json']); }
		catch { throw new Error('备份中的 model-prefs.json 格式无效'); }
	}
	try { return describeProviderDatabase(files['models.json'], files['auth.json']); }
	catch { throw new Error('备份中的 models.json 或 auth.json 格式无效'); }
}

/** Bound each read to the opened file's size and never repair corrupt credential bytes silently. */
async function readProviderFile(path: string, maxChars: number, signal?: AbortSignal): Promise<string | null> {
	signal?.throwIfAborted();
	let file: FileHandle;
	try { file = await open(path, 'r'); }
	catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
		throw error;
	}
	try {
		const before = await file.stat();
		if (!before.isFile()) throw new Error('本地配置不是普通文件，已取消上传');
		// The agent limits UTF-16 code units. Each can require up to three UTF-8 bytes.
		if (before.size > maxChars * 3) throw new Error('本地配置文件过大，已取消上传');
		signal?.throwIfAborted();
		const bytes = Buffer.allocUnsafe(before.size);
		const changed = '读取期间供应商配置已更改，已取消上传，请重试';
		for (let offset = 0; offset < bytes.length;) {
			const { bytesRead } = await file.read(bytes, offset, Math.min(bytes.length - offset, 256 * 1024));
			signal?.throwIfAborted();
			if (!bytesRead) throw new Error(changed);
			offset += bytesRead;
		}
		const after = await file.stat();
		if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error(changed);
		signal?.throwIfAborted();
		let text: string;
		try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
		catch { throw new Error('本地配置不是有效的 UTF-8，已取消上传'); }
		if (text.length > maxChars) throw new Error('本地配置文件过大，已取消上传');
		return text.trim() ? text : null;
	} finally {
		await file.close();
	}
}

export function createCloudSyncService(deps: CloudSyncServiceDeps): CloudSyncService {
	const store: CloudSyncStore = createCloudSyncStore(deps.userDataPath);
	let queue: Promise<unknown> = Promise.resolve();
	let settingsSettled = Promise.resolve();
	const shutdown = new AbortController();
	const { signal } = shutdown;
	let autoSyncTimer: ReturnType<typeof setTimeout> | null = null;
	let preparingAutoSync = false;
	let uploadInFlight = false;
	let autoSyncGeneration = 0;
	let databaseRevision = 0;
	let autoUploadController: AbortController | null = null;
	const cancelPendingAutoSync = (): void => {
		autoSyncGeneration += 1;
		preparingAutoSync = false;
		if (autoSyncTimer !== null) { clearTimeout(autoSyncTimer); autoSyncTimer = null; }
		autoUploadController?.abort(new AutoSyncCancelledError());
	};

	const readConfig = (): Promise<StoredCloudSyncConfig | null> => store.tryRead();

	/** Serializes mutating cloud operations so uploads/restores never race. */
	const runQueued = <T>(operation: () => Promise<T>): Promise<T> => {
		if (signal.aborted) return Promise.reject(signal.reason);
		const next = queue.then(operation, operation);
		queue = next.catch(() => {});
		return next;
	};

	const isConfigured = (config: StoredCloudSyncConfig | null): boolean => {
		if (!config) return false;
		if (config.kind === 'webdav') return !!config.webdav?.url.trim() && !!config.webdav?.username.trim() && !!store.decrypt(config.webdav?.password ?? '');
		if (config.kind === 's3') return !!config.s3?.bucket.trim() && !!config.s3?.accessKeyId.trim() && !!store.decrypt(config.s3?.secretAccessKey ?? '');
		return !!config.r2?.accountId.trim() && !!config.r2?.bucket.trim() && !!config.r2?.accessKeyId.trim() && !!store.decrypt(config.r2?.secretAccessKey ?? '');
	};

	const toUiConfig = (config: StoredCloudSyncConfig | null): UiCloudSyncConfig | null => {
		if (!config) return null;
		const remotePath = config.remotePath || DEFAULT_REMOTE_PATH;
		if (config.kind === 'webdav' && config.webdav) {
			return { kind: 'webdav', autoSync: config.autoSync, remotePath, webdav: { url: config.webdav.url, username: config.webdav.username, hasPassword: !!store.decrypt(config.webdav.password) } };
		}
		if (config.kind === 's3' && config.s3) {
			return { kind: 's3', autoSync: config.autoSync, remotePath, s3: { endpoint: config.s3.endpoint, region: config.s3.region, bucket: config.s3.bucket, accessKeyId: config.s3.accessKeyId, hasSecret: !!store.decrypt(config.s3.secretAccessKey) } };
		}
		if (config.kind === 'r2' && config.r2) {
			return { kind: 'r2', autoSync: config.autoSync, remotePath, r2: { accountId: config.r2.accountId, bucket: config.r2.bucket, accessKeyId: config.r2.accessKeyId, hasSecret: !!store.decrypt(config.r2.secretAccessKey) } };
		}
		return { kind: config.kind, autoSync: config.autoSync, remotePath };
	};

	const stateFor = (config: StoredCloudSyncConfig | null): UiCloudSyncState => {
		return {
			configured: isConfigured(config),
			config: toUiConfig(config),
			status: {
				lastUploadAt: config?.lastUploadAt ?? null,
				lastAutoSyncAt: config?.lastAutoSyncAt ?? null,
				lastError: config?.lastError ?? null,
				pending: autoSyncTimer !== null || uploadInFlight,
			},
		};
	};
	const snapshotState = async (): Promise<UiCloudSyncState> => stateFor(await readConfig());

	const persistStatus = async (patch: Partial<Pick<StoredCloudSyncConfig, 'lastUploadAt' | 'lastAutoSyncAt' | 'lastError'>>): Promise<void> => {
		const config = await readConfig();
		if (!config) return;
		const next = { ...config, ...patch };
		await store.write(next);
		deps.onChanged(stateFor(next));
	};

	const normalizeRemotePath = (value: unknown): string => {
		const text = typeof value === 'string' ? value.trim() : '';
		if (!text) return DEFAULT_REMOTE_PATH;
		if (text.length > 200 || /[\u0000-\u001f\u007f\\]/.test(text) || text.startsWith('/') || text.endsWith('/')) throw new Error('备份文件名无效：不能以 / 开头或结尾');
		if (text.split('/').some((segment) => !segment.trim() || segment === '.' || segment === '..')) throw new Error('备份文件名无效：路径段不能为空、. 或 ..');
		return text;
	};

	const requireText = (value: unknown, label: string, max: number): string => {
		const text = typeof value === 'string' ? value.trim() : '';
		if (!text || text.length > max || /[\u0000-\u001f\u007f]/.test(text)) throw new Error(`${label}无效`);
		return text;
	};

	/** Merges a renderer draft onto the stored config; omitted secrets carry over. */
	const mergeConfig = (stored: StoredCloudSyncConfig | null, draft: UiCloudSyncConfig): StoredCloudSyncConfig => {
		if (!isRecord(draft)) throw new Error('云同步配置无效');
		const kind: UiCloudSyncKind = draft.kind;
		if (kind !== 'webdav' && kind !== 's3' && kind !== 'r2') throw new Error('云同步类型无效');
		const base: StoredCloudSyncConfig = {
			kind,
			autoSync: draft.autoSync === true,
			remotePath: normalizeRemotePath(draft.remotePath),
			lastUploadAt: null,
			lastAutoSyncAt: null,
			lastError: null,
		};
		if (kind === 'webdav') {
			const webdav: Record<string, unknown> = isRecord(draft.webdav) ? draft.webdav : {};
			const url = requireText(webdav.url, '服务器地址', 2000);
			const parsed = new URL(url);
			if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('服务器地址必须是 http(s):// 开头');
			const username = requireText(webdav.username, '用户名', 500);
			const password = typeof webdav.password === 'string' && webdav.password
				? store.encrypt(webdav.password)
				: (stored?.kind === 'webdav' && stored.webdav ? stored.webdav.password : '');
			return { ...base, webdav: { url, username, password } };
		}
		if (kind === 's3') {
			const s3: Record<string, unknown> = isRecord(draft.s3) ? draft.s3 : {};
			const endpoint = typeof s3.endpoint === 'string' ? s3.endpoint.trim() : '';
			if (endpoint) {
				const parsed = new URL(endpoint);
				if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('自定义端点必须是 http(s):// 开头');
			}
			const region = requireText(s3.region || 'us-east-1', '区域', 100);
			if (!isValidDnsLabel(region)) throw new Error('区域格式无效');
			const bucket = requireText(s3.bucket, '存储桶名称', 255);
			if (!/^[a-z0-9][a-z0-9.-]{1,253}[a-z0-9]$/.test(bucket)) throw new Error('存储桶名称无效');
			const accessKeyId = requireText(s3.accessKeyId, 'Access Key ID', 500);
			const secretAccessKey = typeof s3.secretAccessKey === 'string' && s3.secretAccessKey
				? store.encrypt(s3.secretAccessKey)
				: (stored?.kind === 's3' && stored.s3 ? stored.s3.secretAccessKey : '');
			return { ...base, s3: { endpoint, region, bucket, accessKeyId, secretAccessKey } };
		}
		const r2: Record<string, unknown> = isRecord(draft.r2) ? draft.r2 : {};
		const accountId = requireText(r2.accountId, 'Cloudflare 账户 ID', 200);
		if (!isValidDnsLabel(accountId)) throw new Error('Cloudflare 账户 ID 格式无效');
		const bucket = requireText(r2.bucket, '存储桶名称', 255);
		if (!/^[a-z0-9][a-z0-9.-]{1,253}[a-z0-9]$/.test(bucket)) throw new Error('存储桶名称无效');
		const accessKeyId = requireText(r2.accessKeyId, 'Access Key ID', 500);
		const secretAccessKey = typeof r2.secretAccessKey === 'string' && r2.secretAccessKey
			? store.encrypt(r2.secretAccessKey)
			: (stored?.kind === 'r2' && stored.r2 ? stored.r2.secretAccessKey : '');
		return { ...base, r2: { accountId, bucket, accessKeyId, secretAccessKey } };
	};

	/** Builds the transport target, decrypting secrets at the last moment. */
	const resolveTarget = (config: StoredCloudSyncConfig): { webdav?: WebdavTarget; s3?: S3Target } => {
		const remotePath = config.remotePath || DEFAULT_REMOTE_PATH;
		if (config.kind === 'webdav' && config.webdav) {
			return { webdav: { url: config.webdav.url.replace(/\/+$/, ''), username: config.webdav.username, password: store.decrypt(config.webdav.password), remotePath } };
		}
		if (config.kind === 's3' && config.s3) {
			const endpoint = config.s3.endpoint.trim();
			return {
				s3: {
					endpoint: endpoint || `https://s3.${config.s3.region}.amazonaws.com`,
					region: config.s3.region || 'us-east-1',
					bucket: config.s3.bucket,
					accessKeyId: config.s3.accessKeyId,
					secretAccessKey: store.decrypt(config.s3.secretAccessKey),
					remotePath,
					pathStyle: !!endpoint,
				},
			};
		}
		if (config.kind === 'r2' && config.r2) {
			return {
				s3: {
					endpoint: `https://${config.r2.accountId}.r2.cloudflarestorage.com`,
					region: 'auto',
					bucket: config.r2.bucket,
					accessKeyId: config.r2.accessKeyId,
					secretAccessKey: store.decrypt(config.r2.secretAccessKey),
					remotePath,
					pathStyle: true,
				},
			};
		}
		throw new Error('云同步配置不完整，请先保存连接信息');
	};

	const readLocalDatabase = async (signal?: AbortSignal): Promise<BackupFileSet> => {
		const directory = getAgentDir();
		const models = await readProviderFile(join(directory, 'models.json'), MAX_MODELS_CHARS, signal);
		const auth = await readProviderFile(join(directory, 'auth.json'), MAX_AUTH_CHARS, signal);
		const prefs = await readProviderFile(join(directory, 'model-prefs.json'), MAX_PREFS_CHARS, signal);
		if (models === null && auth === null && prefs === null) throw new Error('本地尚未配置任何模型供应商，无需上传备份');
		return {
			'models.json': models,
			'auth.json': auth,
			'model-prefs.json': prefs,
		};
	};

	const parseEnvelope = (bytes: Uint8Array, lastModifiedHeader: string | null): ProviderBackupEnvelope => {
		if (!bytes.length) throw new Error('云端备份文件为空');
		if (bytes.length > MAX_BACKUP_BYTES) throw new Error('云端备份超过大小限制（24 MB）');
		let value: unknown;
		try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
		catch { throw new Error('云端备份不是有效的 UTF-8 JSON，文件可能已损坏'); }
		if (!isRecord(value) || value.format !== BACKUP_FORMAT) throw new Error('云端文件不是 Pi Desktop 的供应商备份');
		if (value.version !== BACKUP_VERSION) throw new Error(`云端备份版本（${String(value.version)}）不受当前版本应用支持`);
		const files = value.files;
		if (!isRecord(files)) throw new Error('云端备份缺少文件数据');
		if (files['models.json'] !== null && (typeof files['models.json'] !== 'string' || !files['models.json'].trim())) throw new Error('云端备份中的 models.json 无效');
		if (files['auth.json'] !== null && typeof files['auth.json'] !== 'string') throw new Error('云端备份中的 auth.json 无效');
		if (files['model-prefs.json'] !== null && typeof files['model-prefs.json'] !== 'string') throw new Error('云端备份中的 model-prefs.json 无效');
		const modelsJson = files['models.json'] as string | null;
		const authJson = files['auth.json'] as string | null;
		const modelPrefsJson = files['model-prefs.json'] as string | null;
		if (modelsJson === null && authJson === null && modelPrefsJson === null) throw new Error('云端备份为空，缺少配置文件');
		if ((modelsJson !== null && modelsJson.length > MAX_MODELS_CHARS) || (authJson !== null && authJson.length > MAX_AUTH_CHARS) || (modelPrefsJson !== null && modelPrefsJson.length > MAX_PREFS_CHARS)) throw new Error('云端备份中的文件超过大小限制');
		const headerTime = lastModifiedHeader !== null && !Number.isNaN(Date.parse(lastModifiedHeader)) ? new Date(lastModifiedHeader).toISOString() : null;
		const uploadedAt = typeof value.uploadedAt === 'string' && !Number.isNaN(Date.parse(value.uploadedAt)) ? new Date(value.uploadedAt).toISOString() : headerTime;
		const appVersion = typeof value.appVersion === 'string' && value.appVersion.trim() ? value.appVersion : null;
		return { format: BACKUP_FORMAT, version: BACKUP_VERSION, appVersion: appVersion ?? '', uploadedAt, files: { 'models.json': modelsJson, 'auth.json': authJson, 'model-prefs.json': modelPrefsJson } };
	};

	const performUpload = async (reason: 'manual' | 'auto', generation = autoSyncGeneration): Promise<UiCloudSyncUploadResult> => {
		const controller = reason === 'auto' ? new AbortController() : null;
		if (controller) autoUploadController = controller;
		const checkCancelled = (): void => {
			if (controller && (signal.aborted || generation !== autoSyncGeneration)) controller.abort(new AutoSyncCancelledError());
			controller?.signal.throwIfAborted();
		};
		uploadInFlight = true;
		try {
			checkCancelled();
			const config = await readConfig();
			checkCancelled();
			if (controller && !config?.autoSync) {
				controller.abort(new AutoSyncCancelledError());
				checkCancelled();
			}
			if (!isConfigured(config)) throw new Error('云同步尚未配置完整，请先保存连接信息');
			// A manual upload also spans three asynchronous reads. Don't send a
			// mix of two revisions if a provider was edited between those reads.
			const revision = databaseRevision;
			const files = await readLocalDatabase(controller?.signal);
			checkCancelled();
			if (revision !== databaseRevision) throw new Error('读取期间供应商配置已更改，已取消上传，请重试');
			const envelope: ProviderBackupEnvelope = {
				format: BACKUP_FORMAT,
				version: BACKUP_VERSION,
				appVersion: deps.appVersion,
				uploadedAt: new Date().toISOString(),
				files,
			};
			const bytes = Buffer.from(JSON.stringify(envelope), 'utf8');
			if (bytes.length > MAX_BACKUP_BYTES) throw new Error('本地备份超过大小限制（24 MB），已取消上传');
			const counts = countDatabase(files);
			const { webdav, s3 } = resolveTarget(config!);
			// Config and database reads can yield to a settings save. Check at the
			// last synchronous boundary before transport, and cancel active requests.
			checkCancelled();
			if (webdav) await webdavUpload(webdav, bytes, controller?.signal);
			else await s3Upload(s3!, bytes, controller?.signal);
			checkCancelled();
			const uploadedAt = new Date().toISOString();
			await persistStatus({ lastUploadAt: uploadedAt, lastError: null, ...(reason === 'auto' ? { lastAutoSyncAt: uploadedAt } : {}) });
			return { uploadedAt, bytes: bytes.length, ...counts };
		} catch (error) {
			// Cancellation is expected and must not replace the saved sync status.
			if (controller?.signal.aborted) throw controller.signal.reason;
			const message = error instanceof Error ? error.message : String(error);
			await persistStatus({ lastError: message }).catch(() => { });
			throw error;
		} finally {
			if (autoUploadController === controller) autoUploadController = null;
			uploadInFlight = false;
			deps.onChanged(await snapshotState());
		}
	};
	const upload = (reason: 'manual' | 'auto' = 'manual'): Promise<UiCloudSyncUploadResult> => {
		const generation = autoSyncGeneration;
		return runQueued(() => performUpload(reason, generation));
	};

	// Confirmation covers both the remote bytes and the local configuration
	// being replaced, including edits from another window during download.
	const revisionKey = randomBytes(32);
	const backupRevision = (bytes: Uint8Array) => createHmac('sha256', revisionKey).update(String(databaseRevision)).update(':').update(bytes).digest('hex');

	const downloadBackup = async () => {
		signal.throwIfAborted();
		const config = await readConfig();
		signal.throwIfAborted();
		if (!isConfigured(config)) throw new Error('云同步尚未配置完整，请先保存连接信息');
		const { webdav, s3 } = resolveTarget(config!);
		const downloaded = webdav ? await webdavDownload(webdav, signal) : await s3Download(s3!, signal);
		return { config, downloaded };
	};

	const inspect = (): Promise<UiCloudSyncBackupInfo> => runQueued(async () => {
		const { downloaded } = await downloadBackup();
		signal.throwIfAborted();
		if (!downloaded) return { revision: null, uploadedAt: null, size: null, providers: null, models: null, credentials: null, appVersion: null };
		const envelope = parseEnvelope(downloaded.bytes, downloaded.lastModified);
		const counts = countDatabase(envelope.files);
		return { revision: backupRevision(downloaded.bytes), uploadedAt: envelope.uploadedAt, size: downloaded.bytes.length, ...counts, appVersion: envelope.appVersion || null };
	});

	const restore = (revision: string): Promise<UiCloudSyncRestoreResult> => runQueued(async () => {
		if (typeof revision !== 'string' || !revision) throw new Error('请先预览并确认云端备份');
		const { config, downloaded } = await downloadBackup();
		signal.throwIfAborted();
		if (!downloaded) throw new Error('云端没有备份可下载');
		if (backupRevision(downloaded.bytes) !== revision) throw new Error('云端备份或本地配置已更改，请重新预览并确认');
		const previousRevision = databaseRevision;
		const envelope = parseEnvelope(downloaded.bytes, downloaded.lastModified);
		const counts = await deps.agent.restoreProviderBackup({
			modelsJson: envelope.files['models.json'],
			authJson: envelope.files['auth.json'],
			modelPrefsJson: envelope.files['model-prefs.json'],
		});
		// The old debounce timer must not upload the restored files back to
		// the cloud. Keep a new edit made while the agent was finishing up.
		if (previousRevision === databaseRevision) {
			databaseRevision += 1;
			cancelPendingAutoSync();
			deps.onChanged(stateFor(config));
		}
		return { ...counts, uploadedAt: envelope.uploadedAt };
	});

	const scheduleAutoSync = (generation: number): void => {
		if (autoSyncTimer !== null) clearTimeout(autoSyncTimer);
		autoSyncTimer = setTimeout(() => {
			autoSyncTimer = null;
			void runQueued(async () => {
				if (signal.aborted || generation !== autoSyncGeneration) return;
				const current = await readConfig();
				// Recheck after waiting for other cloud operations and disk I/O.
				if (signal.aborted || generation !== autoSyncGeneration || !current?.autoSync || !isConfigured(current)) return;
				await performUpload('auto', generation);
			}).catch((error) => { if (!(error instanceof AutoSyncCancelledError)) console.error('自动同步上传失败：', error); });
		}, AUTO_SYNC_DEBOUNCE_MS);
	};

	const prepareAutoSync = async (generation: number): Promise<void> => {
		preparingAutoSync = true;
		try {
			// An edit made during a settings save belongs to the new destination.
			await settingsSettled;
			if (generation !== autoSyncGeneration) return;
			const config = await readConfig();
			if (generation !== autoSyncGeneration || !config?.autoSync || !isConfigured(config)) return;
			scheduleAutoSync(generation);
			deps.onChanged(stateFor(config));
		} finally {
			if (generation === autoSyncGeneration) preparingAutoSync = false;
		}
	};

	return {
		getState: snapshotState,
		async saveConfig(draft: UiCloudSyncConfig): Promise<UiCloudSyncState> {
			signal.throwIfAborted();
			// A pending change belongs to the old destination/settings. Invalidate
			// both its timer and any configuration read still in flight.
			const hadTimer = autoSyncTimer !== null;
			cancelPendingAutoSync();
			const saved = runQueued(async () => {
				const stored = await readConfig();
				// Show the cancellation even when draft validation or writing fails.
				if (hadTimer) deps.onChanged(stateFor(stored));
				const next = mergeConfig(stored, draft);
				// Never replace a working config with one that the store would
				// immediately treat as a corrupt file on its next read.
				if (!isValidCloudSyncConfig(next) || !isConfigured(next)) throw new Error('云同步配置无效，请检查连接信息和必填项');
				if (stored && sameCloudSyncDestination(stored, next)) {
					next.lastUploadAt = stored.lastUploadAt;
					next.lastAutoSyncAt = stored.lastAutoSyncAt;
					next.lastError = stored.lastError;
				}
				await store.write(next);
				const state = stateFor(next);
				deps.onChanged(state);
				return state;
			});
			settingsSettled = saved.then(() => {}, () => {});
			return saved;
		},
		async testConnection(draft: UiCloudSyncConfig): Promise<UiCloudSyncTestResult> {
			signal.throwIfAborted();
			await settingsSettled;
			signal.throwIfAborted();
			const stored = await readConfig();
			signal.throwIfAborted();
			const merged = mergeConfig(stored, draft);
			if (!isConfigured(merged)) throw new Error('连接信息不完整，请填写所有必填项');
			const { webdav, s3 } = resolveTarget(merged);
			const result: CloudConnectionTest = webdav ? await testWebdavConnection(webdav, signal) : await testS3Connection(s3!, signal);
			signal.throwIfAborted();
			const remote: UiCloudSyncBackupInfo | null = result.lastModified !== null || result.size !== null
				? { revision: null, uploadedAt: result.lastModified, size: result.size, providers: null, models: null, credentials: null, appVersion: null }
				: null;
			return { ok: result.ok, message: result.message, remote };
		},
		upload,
		inspect,
		restore,
		onProviderDatabaseChanged(): void {
			if (signal.aborted) return;
			databaseRevision += 1;
			if (autoSyncTimer !== null) {
				scheduleAutoSync(autoSyncGeneration);
				return;
			}
			if (preparingAutoSync) return;
			cancelPendingAutoSync();
			void prepareAutoSync(autoSyncGeneration).catch((error) => { console.error('准备自动同步失败：', error); });
		},
		async dispose(): Promise<void> {
			// Stop reads before they can start a restore, but finish any manual
			// write or atomic database replacement already accepted by the service.
			shutdown.abort(new Error('云同步服务已关闭'));
			cancelPendingAutoSync();
			await queue.catch(() => { });
		},
	};
}
