import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { acquireTranscriptWrite, acquireWriterLease } from './sessionWriter.ts';
export { WriterBusyError } from './sessionWriter.ts';
import type { UiAttachment } from '@pidesktop/shared';
import type { UiInputDraft, UiInputScope, UiSaveInputDraft, UiStoredAttachment } from '../../shared/src/inputFeatures.ts';

export const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
export const ATTACHMENT_STORE_MAX_BYTES = 256 * 1024 * 1024;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const COLLECTION_INTERVAL_MS = 5 * 60 * 1000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export function inputScopeKey(scope: UiInputScope): string { return digest(JSON.stringify([resolve(scope.cwd), scope.sessionPath ? resolve(scope.sessionPath) : null])); }
export function atomicInputJson(path: string, value: unknown): void {
	writeInputJson(path, JSON.stringify(value));
}
function writeInputJson(path: string, contents: string): void {
	withPreparedInputJson(path, contents, temp => renameSync(temp, path));
}
function withPreparedInputJson<T>(path: string, contents: string, publish: (temp: string) => T): T {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		const file = openSync(temp, 'wx', 0o600);
		try { writeFileSync(file, contents); fsyncSync(file); } finally { closeSync(file); }
		return publish(temp);
	}
	finally { if (existsSync(temp)) unlinkSync(temp); }
}
type Owner = { scope: string; refs: UiStoredAttachment[]; updated: number; version: number; text?: string; expires?: number; moveId?: string };
function checkAttachmentFields(value: UiAttachment): void {
	if (!value || !['image', 'text'].includes(value.kind) || typeof value.name !== 'string' || value.name.length > 200 || typeof value.mimeType !== 'string' || value.mimeType.length > 200) throw new Error('附件信息无效');
	if (value.kind === 'image' ? typeof value.data !== 'string' || !value.data || !/^image\/(png|jpeg|webp|gif|bmp|avif)$/.test(value.mimeType) || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data) : typeof value.text !== 'string') throw new Error('附件内容无效');
}
export function validateStoredAttachment(value: UiAttachment): string {
	checkAttachmentFields(value);
	const json = JSON.stringify(value);
	if (Buffer.byteLength(json) > ATTACHMENT_MAX_BYTES) throw new Error('附件超过 20 MiB 存储限制');
	return json;
}

/** Immutable blobs plus independently atomic owners allow draft and queue references to coexist. */
export class AttachmentStore {
	readonly blobs: string; readonly owners: string;
	readonly root: string; readonly maxBytes: number;
	private nextCollection = 0;
	private readonly blobWriterTimeout: number;
	constructor(root: string, maxBytes = ATTACHMENT_STORE_MAX_BYTES, options?: { nonBlockingBlobLock?: boolean }) {
		this.root = root; this.maxBytes = maxBytes;
		this.blobWriterTimeout = options?.nonBlockingBlobLock ? 0 : 100;
		this.blobs = join(root, 'blobs'); this.owners = join(root, 'owners');
		mkdirSync(this.blobs, { recursive: true }); mkdirSync(this.owners, { recursive: true });
	}
	private ownerPath(owner: string): string { return join(this.owners, `${digest(owner)}.json`); }
	private owner(owner: string): Owner | null {
		try { const value = JSON.parse(readFileSync(this.ownerPath(owner), 'utf8')) as Owner; if (!value || !Array.isArray(value.refs) || typeof value.scope !== 'string') throw new Error('Invalid owner'); return value; }
		catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new Error('附件引用记录损坏，请保留草稿并重试'); }
	}
	private blob(id: string): string { if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('附件身份无效'); return join(this.blobs, `${id}.json`); }
	/** Draft uploads live in the desktop process, independently of the SDK writer. */
	reserveSideInputs(scope: UiInputScope): () => void {
		return this.reserveDraftWrite(scope, true);
	}
	/** Separate desktop processes share draft files. Keep the established
	 * side-chat lease and key main draft leases to the attachment store. */
	reserveDraftWrite(scope: UiInputScope, sideOnly = false): () => void {
		const side = scope.sessionPath && basename(dirname(dirname(scope.sessionPath))) === 'side-chats';
		if (sideOnly && !side) return () => {};
		return acquireTranscriptWrite(join(this.owners, inputScopeKey(scope) + '.draft'), side ? undefined : join(this.root, 'writers'));
	}
	scopeDigest(scope: UiInputScope): string {
		const key = inputScopeKey(scope);
		const hash = createHash('sha256');
		const verified = new Set<string>();
		for (const name of readdirSync(this.owners).sort()) {
			if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
			const raw = readFileSync(join(this.owners, name), 'utf8');
			const record = JSON.parse(raw) as Owner;
			if (record.scope !== key) continue;
			for (const ref of record.refs) {
				if (!verified.has(ref.id)) this.readBlob(ref.id);
				verified.add(ref.id);
			}
			hash.update(name).update(raw);
		}
		return hash.digest('hex');
	}
	put(scope: UiInputScope, attachment: UiAttachment, owner?: string): UiStoredAttachment {
		// A deferred composer upload must not recreate staged owners while
		// another process is deleting or moving the main draft.
		const release = owner === undefined ? this.reserveDraftWrite(scope) : this.reserveSideInputs(scope);
		try { return this.putOwned(scope, attachment, owner); }
		finally { release(); }
	}
	private blobUsage(except: string): { used: number; oldest: number } {
		let used = 0, oldest = Infinity;
		for (const name of readdirSync(this.blobs)) {
			if (name === except || !/^[a-f0-9]{64}\.json$/.test(name)) continue;
			const stat = statSync(join(this.blobs, name), { throwIfNoEntry: false });
			if (!stat) continue;
			used += stat.size;
			oldest = Math.min(oldest, stat.mtimeMs);
		}
		return { used, oldest };
	}
	/** Quota and collection span every draft and queue, including other agent processes. */
	private reserveBlobWriter(): () => void {
		return acquireWriterLease(join(this.root, 'writers', 'attachments.sqlite'), '附件存储正忙，请稍后重试', this.blobWriterTimeout);
	}
	private checkBlobWriterAvailable(): void {
		if (this.blobWriterTimeout !== 0) return;
		// Avoid preparing large files again on every IPC retry while a collector
		// holds the lease. This is only a probe. Always lock again to publish.
		const release = this.reserveBlobWriter();
		release();
	}
	private withBlobWriter<T>(publish: () => T): T {
		const release = this.reserveBlobWriter();
		try { return publish(); }
		finally { release(); }
	}
	private putOwned(scope: UiInputScope, attachment: UiAttachment, owner?: string): UiStoredAttachment {
		this.checkBlobWriterAvailable();
		const json = validateStoredAttachment(attachment), id = digest(json), path = this.blob(id);
		const key = inputScopeKey(scope), size = Buffer.byteLength(json);
		const ownerKey = owner ?? `stage:${key}:${id}`;
		const publish = (prepared?: string) => this.withBlobWriter(() => {
			const previous = this.owner(ownerKey);
			if (previous && previous.scope !== key) throw new Error('附件引用不属于此会话');
			// Adding the same attachment again must also repair a damaged blob; read() tells users to do exactly that.
			if (prepared || !existsSync(path)) {
				const now = Date.now(), file = basename(path);
				const usage = this.blobUsage(file);
				let used = usage.used;
				// Only old blobs can be reclaimed. Reuse a recent sweep during a
				// multi-file upload, but retry immediately under quota pressure.
				if (now - usage.oldest > RETENTION_MS && (now >= this.nextCollection || used + size > this.maxBytes)) {
					if (this.collectLocked(now).removed) used = this.blobUsage(file).used;
					this.nextCollection = now + COLLECTION_INTERVAL_MS;
				}
				if (used + size > this.maxBytes) throw new Error('附件存储已满，请删除不需要的草稿后重试');
				if (prepared) renameSync(prepared, path);
				else writeInputJson(path, json); // collected since the comparison
			}
			const ref: UiStoredAttachment = { id, version: 1, kind: attachment.kind, name: attachment.name, mimeType: attachment.mimeType, size };
			atomicInputJson(this.ownerPath(ownerKey), { scope: key, refs: [...(previous?.refs.filter((item) => item.id !== id) ?? []), ref], updated: Date.now(), version: (previous?.version ?? 0) + 1, ...(ownerKey.startsWith('stage:') ? { expires: Date.now() + RETENTION_MS } : {}) });
			return ref;
		});
		// Compare, serialize and flush large payloads outside the shared lock.
		// A temporary file is invisible to both the reader and the collector.
		if (this.holds(path, json, size)) return publish();
		if (size > this.maxBytes) throw new Error('附件存储已满，请删除不需要的草稿后重试');
		return withPreparedInputJson(path, json, publish);
	}
	private holds(path: string, json: string, size: number): boolean {
		if (statSync(path, { throwIfNoEntry: false })?.size !== size) return false;
		try { return readFileSync(path, 'utf8') === json; } catch { return false; }
	}
	read(scope: UiInputScope, id: string, queueId?: string): UiAttachment {
		const scopeId = inputScopeKey(scope);
		const matches = (record: Owner | null) => record?.scope === scopeId
			&& (!record.expires || record.expires >= Date.now()) && record.refs.some(ref => ref.id === id);
		// Look up the actual owner files, not a cache: a different process
		// may have released the draft or queue since the last read.
		const candidates = [`draft:${scopeId}`, `stage:${scopeId}:${id}`];
		if (queueId) candidates.unshift(`queue:${scopeId}:${queueId}`);
		for (const owner of candidates) {
			let allowed: boolean;
			try { allowed = matches(this.owner(owner)); } catch { continue; }
			if (allowed) return this.readBlob(id);
		}
		// Older callers may only know the attachment ID of a queue-owned blob.
		for (const file of readdirSync(this.owners)) {
			if (!file.endsWith('.json')) continue;
			let allowed: boolean;
			try { allowed = matches(JSON.parse(readFileSync(join(this.owners, file), 'utf8')) as Owner); } catch { continue; }
			if (allowed) return this.readBlob(id);
		}
		throw new Error('附件不属于此会话或已经移除');
	}
	private readBlob(id: string): UiAttachment {
		let raw: string; try { const path = this.blob(id); if (statSync(path).size > ATTACHMENT_MAX_BYTES) throw new Error('附件超过读取限制'); raw = readFileSync(path, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('附件文件缺失，请重新添加'); throw error; }
		if (Buffer.byteLength(raw) > ATTACHMENT_MAX_BYTES) throw new Error('附件超过读取限制');
		if (digest(raw) !== id) throw new Error('附件内容校验失败，请重新添加');
		const attachment = JSON.parse(raw) as UiAttachment;
		checkAttachmentFields(attachment);
		return attachment;
	}
	getDraft(scope: UiInputScope): UiInputDraft {
		const record = this.owner(`draft:${inputScopeKey(scope)}`);
		if (!record) return { version: 0, text: '', attachments: [], missing: [] };
		return { version: record.version, text: record.text ?? '', attachments: record.refs, missing: record.refs.filter((ref) => !existsSync(this.blob(ref.id))).map((ref) => ref.id) };
	}
	saveDraft(request: UiSaveInputDraft): UiInputDraft {
		const release = this.reserveDraftWrite(request);
		try { return this.saveOwnedDraft(request); }
		finally { release(); }
	}
	/** The composer can copy a newer in-memory edit. If another writer also
	 * saved the original during handoff, its text and ordered files must
	 * already be present in the copy before the transcript is unlinked. */
	reserveDraftCommit(from: UiInputScope, to: UiInputScope, initialVersion: number): (removed: boolean) => void {
		const unlockSource = this.reserveDraftWrite(from);
		let unlockTarget: (() => void) | undefined;
		const unlock = () => { try { unlockTarget?.(); } finally { unlockSource(); } };
		try {
			// Hold the verified destination through the source unlink as well.
			unlockTarget = this.reserveDraftWrite(to);
			const source = this.getDraft(from), target = this.getDraft(to);
			const copied = source.text === target.text && source.attachments.length === target.attachments.length
				&& source.attachments.every((ref, i) => ref.id === target.attachments[i]?.id);
			if (target.missing.length || (!copied && (source.version !== initialVersion || !target.version))) {
				throw new Error('原会话草稿已变化或项目副本不完整，已保留两份会话，请核对');
			}
			// getDraft checks presence only. Verify each distinct blob once at commit,
			// outside the ordinary autosave path.
			for (const id of new Set(target.attachments.map(ref => ref.id))) this.readBlob(id);
			return removed => {
				try { if (removed && copied && source.version) this.release(`draft:${inputScopeKey(from)}`); }
				finally { unlock(); }
			};
		} catch (error) { unlock(); throw error; }
	}
	/** Keep an independently edited copy accessible. While its transcript
	 * is being removed, do not accept a deferred autosave from another pane. */
	reserveDraftRollback(scope: UiInputScope, moveId: string): (removed: boolean) => void {
		const unlock = this.reserveDraftWrite(scope);
		try {
			const key = `draft:${inputScopeKey(scope)}`;
			const current = this.owner(key);
			if (current && current.moveId !== moveId && (current.text || current.refs.length)) {
				throw new Error('项目副本已有独立草稿，已保留两份会话，请核对');
			}
			return removed => {
				try { if (removed && current?.moveId === moveId) this.release(key); }
				finally { unlock(); }
			};
		} catch (error) { unlock(); throw error; }
	}
	private saveOwnedDraft(request: UiSaveInputDraft): UiInputDraft {
		if (typeof request.text !== 'string' || request.text.length > 200_000 || !Array.isArray(request.attachmentIds) || request.attachmentIds.length > 12) throw new Error('草稿内容超过限制');
		const owner = `draft:${inputScopeKey(request)}`, current = this.owner(owner);
		if (request.expectedVersion !== (current?.version ?? 0)) throw new Error('草稿已被其他窗口修改，请重新读取后合并');
		if (request.moveId !== undefined) {
			if (typeof request.moveId !== 'string' || !request.moveId || request.moveId.length > 128) throw new Error('会话转移标识无效');
			// A retry may reuse an identical staged copy. Matching content alone
			// never authorizes rollback to erase an independently saved draft.
			if (current && current.moveId !== request.moveId && (current.text || current.refs.length)
				&& (!current.moveId || current.text !== request.text || current.refs.length !== request.attachmentIds.length
					|| current.refs.some((ref, i) => ref.id !== request.attachmentIds[i]))) {
				throw new Error('项目副本已有独立草稿，已停止覆盖');
			}
		}
		// Drafts are saved while typing. Attachments this draft already owns were validated when
		// first saved, and read() verifies them again before use: do not re-hash up to 12 blobs per save.
		const owned = new Map(current?.refs.map((ref) => [ref.id, ref]));
		let addsReferences = false;
		const refs = request.attachmentIds.map((id) => {
			const saved = owned.get(id);
			if (saved && statSync(this.blob(id), { throwIfNoEntry: false })?.size === saved.size) return saved;
			if (!addsReferences) this.checkBlobWriterAvailable();
			const attachment = this.read(request, id);
			const ref = { id, version: 1 as const, kind: attachment.kind, name: attachment.name, mimeType: attachment.mimeType, size: statSync(this.blob(id)).size };
			owned.set(id, ref);
			addsReferences = true;
			return ref;
		});
		const path = this.ownerPath(owner);
		const next = { scope: inputScopeKey(request), refs, text: request.text, moveId: request.moveId, updated: Date.now(), version: (current?.version ?? 0) + 1 };
		if (addsReferences) {
			// A stage may expire while blobs are being verified. Publish only
			// after checking that collection did not remove them in the meantime.
			withPreparedInputJson(path, JSON.stringify(next), temp => this.withBlobWriter(() => {
				for (const ref of refs) {
					if (statSync(this.blob(ref.id), { throwIfNoEntry: false })?.size !== ref.size) throw new Error('附件文件缺失，请重新添加');
				}
				renameSync(temp, path);
			}));
		} else atomicInputJson(path, next);
		return { version: (current?.version ?? 0) + 1, text: request.text, attachments: refs, missing: [] };
	}
	release(owner: string): void { try { unlinkSync(this.ownerPath(owner)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
	/** Re-key only the source's own records. Immutable blobs stay shared across scopes. */
	planOwnerCopies(from: UiInputScope, to: UiInputScope, queueImages: Map<string, Set<string>>): Map<string, Owner> {
		const source = inputScopeKey(from), target = inputScopeKey(to);
		const copies = new Map<string, Owner>();
		const checked = new Map<string, UiAttachment['kind']>();
		const copy = (name: string, record: Owner) => {
			if (record.scope !== source) throw new Error('附件引用不属于此会话');
			for (const ref of record.refs) {
				if (!checked.has(ref.id)) checked.set(ref.id, this.readBlob(ref.id).kind);
				if (checked.get(ref.id) !== ref.kind) throw new Error('附件类型不匹配');
			}
			copies.set(this.ownerPath(name), { ...record, scope: target });
		};
		const draft = this.owner(`draft:${source}`);
		if (draft) copy(`draft:${target}`, draft);
		for (const [id, images] of queueImages) {
			const record = this.owner(`queue:${source}:${id}`);
			if (!record || [...images].some(image => !record.refs.some(ref => ref.id === image && ref.kind === 'image'))) {
				throw new Error('排队图片引用缺失，请先检查侧边聊天');
			}
			copy(`queue:${target}:${id}`, record);
		}
		// Staged uploads can predate a saved draft. Preserve their original expiry.
		for (const name of readdirSync(this.owners)) {
			if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
			const path = join(this.owners, name);
			let record: Owner;
			try { record = JSON.parse(readFileSync(path, 'utf8')) as Owner; } catch { continue; }
			if (record?.scope === target) throw new Error('目标侧边聊天已有附件或草稿，无法覆盖');
			if (record?.scope !== source || !record.expires || record.expires <= Date.now()) continue;
			const id = record.refs[0]?.id;
			if (record.refs.length === 1 && id && path === this.ownerPath(`stage:${source}:${id}`)) copy(`stage:${target}:${id}`, record);
		}
		return copies;
	}
	/** Only permanent session deletion releases all draft, queue and staging owners. */
	releaseScope(scope: UiInputScope): void {
		const key = inputScopeKey(scope);
		for (const name of readdirSync(this.owners)) {
			if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
			const path = join(this.owners, name); let record: Owner;
			try { record = JSON.parse(readFileSync(path, 'utf8')) as Owner; } catch { continue; }
			if (record?.scope === key) unlinkSync(path);
		}
	}
	/** Queue owners are retained until acknowledgement; stale staging owners expire after one day. */
	collect(now = Date.now()): { removed: number } {
		return this.withBlobWriter(() => this.collectLocked(now));
	}
	private collectLocked(now: number): { removed: number } {
		const retained = new Set<string>(); let removed = 0;
		for (const file of readdirSync(this.owners)) {
			if (!file.endsWith('.json')) continue;
			try { const path = join(this.owners, file); const record = JSON.parse(readFileSync(path, 'utf8')) as Owner; if (record.expires && record.expires < now) { unlinkSync(path); continue; } for (const ref of record.refs) retained.add(ref.id); }
			catch { return { removed: 0 }; } // Never collect through an unreadable ownership record.
		}
		for (const file of readdirSync(this.blobs)) {
			if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
			const id = file.replace(/\.json$/, ''), path = join(this.blobs, file);
			if (retained.has(id)) continue;
			const info = statSync(path, { throwIfNoEntry: false });
			if (!info || now - info.mtimeMs <= RETENTION_MS) continue;
			try { unlinkSync(path); removed++; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
		}
		return { removed };
	}
}
