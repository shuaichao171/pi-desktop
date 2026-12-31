import type { UiAttachment } from '@pidesktop/shared';
import type { InputFeatureBridge, UiInputScope, UiStoredAttachment } from '../../shared/src/inputFeatures';
import { mergeDraftAttachments, type ComposerDraft } from './composerDrafts.ts';
import { translate } from './i18n.ts';

const DRAFT_PREFIX = 'pi-desktop:draft:';

export function draftStorageKey(cwd: string, sessionPath: string | null): string {
	return `${DRAFT_PREFIX}${encodeURIComponent(cwd)}:${encodeURIComponent(sessionPath ?? 'new')}`;
}

/** Machine-wide deletion may include workspaces not present in the sidebar.
 * Match the entire encoded file path and visit storage only once per batch. */
export function forgetDeletedDrafts(paths: ReadonlySet<string>, forgetLive?: (matches: (key: string) => boolean) => void): void {
	if (!paths.size) return;
	const encoded = new Set([...paths].map(encodeURIComponent));
	const matches = (key: string) => key.startsWith(DRAFT_PREFIX) && encoded.has(key.slice(key.lastIndexOf(':') + 1));
	forgetLive?.(matches);
	try {
		const storage = window.localStorage;
		for (let i = storage.length - 1; i >= 0; i--) {
			const key = storage.key(i);
			if (key && matches(key)) storage.removeItem(key);
		}
	} catch { /* Local storage may be unavailable. The host already removed the transcript. */ }
}

type DraftWrite = { draft: ComposerDraft; moveId?: string };
type Entry = {
	version: number;
	committedText?: string;
	committedIds: string[];
	partial?: { readable: string[]; missing: string[] };
	unconfirmed?: { text: string; attachmentIds: string[] };
	conflictReported?: boolean;
	refs: WeakMap<UiAttachment, string>;
	loading?: Promise<{ draft: ComposerDraft; missing: UiStoredAttachment[] }>;
	requested?: DraftWrite;
	saving?: Promise<void>;
};

function isDraftConflict(error: unknown): error is Error {
	return error instanceof Error && error.message.includes('已被其他窗口修改');
}

// Immutable content identities survive a bridge change. Never reuse these for
// writes: authorization and temporary ownership remain scoped to entry.refs.
const contentIds = new WeakMap<UiAttachment, string>();
type DraftFiles = { attachments: UiAttachment[]; missing: UiStoredAttachment[] };

/** Replay only unsaved local additions/removals on the replacement host's
 * snapshot. Consume occurrences individually: repeated uploads are allowed. */
export function recoverDraftFiles(saved: DraftFiles, local: DraftFiles, previous?: string[]): DraftFiles {
	if (!previous) return { attachments: mergeDraftAttachments(saved.attachments, local.attachments), missing: saved.missing };
	const consume = (ids: string[], id?: string) => {
		const index = id ? ids.indexOf(id) : -1;
		if (index < 0) return false;
		ids.splice(index, 1);
		return true;
	};
	const removed = [...previous];
	const added = local.attachments.filter(file => !consume(removed, contentIds.get(file)));
	for (const ref of local.missing) consume(removed, ref.id);
	const retained = saved.attachments.filter(file => !consume(removed, contentIds.get(file)));
	const missing = saved.missing.filter(ref => !consume(removed, ref.id));
	// A lost save acknowledgment may have committed a staged addition already.
	const incoming = retained.map(file => contentIds.get(file)!).filter(Boolean);
	for (const id of previous) consume(incoming, id);
	return { attachments: mergeDraftAttachments(retained, added.filter(file => !consume(incoming, contentIds.get(file)))), missing };
}

export class PersistedComposerDrafts {
	private readonly entries = new Map<string, Entry>();
	private readonly bridge: InputFeatureBridge;
	private readonly onConflict?: (key: string) => void;
	constructor(bridge: InputFeatureBridge, onConflict?: (key: string) => void) {
		this.bridge = bridge;
		this.onConflict = onConflict;
	}
	committedText(key: string): string | undefined {
		const entry = this.entries.get(key);
		// A file-only save leaves the text baseline valid for reconnection.
		return entry?.unconfirmed && entry.unconfirmed.text !== entry.committedText ? undefined : entry?.committedText;
	}
	committedIds(key: string): string[] | undefined { return this.entries.get(key)?.committedIds; }
	/** A missing draft is an abandoned read without local edits, never a write to discard. */
	canRelease(key: string, draft?: ComposerDraft, missing: UiStoredAttachment[] = []): boolean {
		const entry = this.entries.get(key);
		if (entry?.saving || entry?.requested || entry?.unconfirmed || entry?.conflictReported) return false;
		if (!draft) return !missing.length;
		if (!entry || entry.committedText !== draft.text) return false;
		// A failed read is not a local removal. Compare both ordered lists so
		// that a user removing just one occurrence still keeps the draft live.
		const readable = entry.partial?.readable ?? entry.committedIds;
		const unavailable = entry.partial?.missing ?? [];
		return readable.length === draft.attachments.length && unavailable.length === missing.length
			&& draft.attachments.every((file, i) => entry.refs.get(file) === readable[i])
			&& missing.every((ref, i) => ref.id === unavailable[i]);
	}
	forgetKey(key: string): void { this.entries.delete(key); }
	/** The host removed the staged transcript, including its draft owner. */
	forget(scope: UiInputScope): void { this.entries.delete(draftStorageKey(scope.cwd, scope.sessionPath)); }
	forgetMatching(matches: (key: string) => boolean): void {
		for (const key of this.entries.keys()) if (matches(key)) this.entries.delete(key);
	}
	private entry(scope: UiInputScope): Entry {
		const key = draftStorageKey(scope.cwd, scope.sessionPath);
		let entry = this.entries.get(key);
		if (!entry) { entry = { version: 0, committedIds: [], refs: new WeakMap() }; this.entries.set(key, entry); }
		return entry;
	}
	load(scope: UiInputScope): Promise<{ draft: ComposerDraft; missing: UiStoredAttachment[] }> {
		const entry = this.entry(scope);
		return entry.loading ??= this.bridge.getInputDraft(scope).then(async (snapshot) => {
			entry.version = snapshot.version; const attachments: UiAttachment[] = [], missing: UiStoredAttachment[] = [];
			for (const ref of snapshot.attachments) {
				try { const attachment = await this.bridge.readInputAttachment(scope, ref.id); entry.refs.set(attachment, ref.id); contentIds.set(attachment, ref.id); attachments.push(attachment); }
				catch { missing.push(ref); }
			}
			entry.committedText = snapshot.text;
			entry.committedIds = snapshot.attachments.map(ref => ref.id);
			entry.partial = missing.length ? {
				readable: attachments.map(file => entry.refs.get(file)!),
				missing: missing.map(ref => ref.id),
			} : undefined;
			return { draft: { text: snapshot.text, attachments }, missing };
		}).catch((error: unknown) => { entry.loading = undefined; throw error; });
	}
	/** A move must survive a fresh window. load() caches the local snapshot, so
	 * verify the committed owner and each immutable blob directly through IPC. */
	async saveForMove(scope: UiInputScope, draft: ComposerDraft, moveId: string): Promise<void> {
		await this.save(scope, draft, moveId);
		const refs = this.entry(scope).refs;
		for (const attachment of draft.attachments) {
			const id = refs.get(attachment);
			if (!id) throw new Error(translate('store.projectDraftFailed'));
			await this.bridge.readInputAttachment(scope, id);
		}
		// Staging also grants blob access. Check that the draft still owns all
		// references after the last asynchronous read, in their original order.
		const saved = await this.bridge.getInputDraft(scope);
		if (saved.text !== draft.text || saved.missing.length || saved.attachments.length !== draft.attachments.length
			|| saved.attachments.some((ref, i) => ref.id !== refs.get(draft.attachments[i]!))) {
			throw new Error(translate('store.projectDraftFailed'));
		}
	}
	save(scope: UiInputScope, draft: ComposerDraft, moveId?: string): Promise<void> {
		const entry = this.entry(scope);
		// Returning to a cached conversation also runs autosave. Do not retry
		// a stale, unchanged snapshot over another window's newer version.
		// An edit queued behind a pending write may be an intentional revert.
		if (!moveId && !entry.saving && !entry.unconfirmed && entry.committedText === draft.text
			&& entry.committedIds.length === draft.attachments.length
			&& draft.attachments.every((file, i) => entry.refs.get(file) === entry.committedIds[i])) return Promise.resolve();
		entry.requested = { draft, moveId };
		// A rollback can retire this worker while IPC is pending. The next
		// move may already own a fresh draft at the exact same path.
		const key = draftStorageKey(scope.cwd, scope.sessionPath);
		const retired = () => this.entries.get(key) !== entry;
		return entry.saving ??= Promise.resolve().then(async () => {
			try {
				while (entry.requested && !retired()) {
					const write = entry.requested;
					entry.requested = undefined;
					try {
						await this.load(scope);
						if (!retired()) await this.writeDraft(scope, entry, write, retired);
					} catch (error) {
						if (retired()) return;
						if (!write.moveId && !entry.conflictReported && isDraftConflict(error)) {
							entry.conflictReported = true;
							this.onConflict?.(key);
						}
						// A newer edit shares this worker. Only fail it if its own write
						// fails, and never suppress a staged transfer error.
						if (write.moveId || !entry.requested) throw error;
					}
				}
			} finally {
				// Release ownership in the same continuation as the empty-queue check.
				// An external finally leaves a microtask gap that can strand a newer edit.
				entry.saving = undefined;
			}
		});
	}
	/** Version drift is safe only when the host still has our baseline or
	 * exactly the write whose acknowledgment we lost. Never adopt a different
	 * window's version alone, even for a subsequent edit in this same worker. */
	private async refreshVersion(scope: UiInputScope, entry: Entry, retired: () => boolean): Promise<void> {
		const current = await this.bridge.getInputDraft(scope);
		if (retired()) return;
		const matches = (text: string | undefined, ids: string[]) => current.text === text
			&& current.attachments.length === ids.length && current.attachments.every((ref, i) => ref.id === ids[i]);
		if (entry.unconfirmed && matches(entry.unconfirmed.text, entry.unconfirmed.attachmentIds)) {
			entry.committedText = entry.unconfirmed.text;
			entry.committedIds = entry.unconfirmed.attachmentIds;
			entry.partial = undefined;
			entry.unconfirmed = undefined;
		} else if (!matches(entry.committedText, entry.committedIds)) {
			throw new Error('草稿已被其他窗口修改，请重新读取后合并');
		}
		entry.version = current.version;
	}
	private async writeDraft(scope: UiInputScope, entry: Entry, { draft, moveId }: DraftWrite, retired: () => boolean): Promise<void> {
		const attachmentIds: string[] = [];
		let storedNewAttachment = false;
		for (const attachment of draft.attachments) {
			let id = entry.refs.get(attachment);
			if (!id) {
				const ref = await this.bridge.putInputAttachment(scope, attachment);
				if (retired()) return;
				id = ref.id;
				contentIds.set(attachment, id);
				entry.refs.set(attachment, id);
				storedNewAttachment = true;
			}
			attachmentIds.push(id);
		}
		// A staged transfer must retain the version captured before uploads.
		if (!moveId && storedNewAttachment) await this.refreshVersion(scope, entry, retired);
		if (retired()) return;
		for (let attempt = 0; ; attempt++) {
			// A disconnect can happen while the IPC is in flight. Only a rejected
			// version check proves the write did not land on the host.
			const previous = entry.unconfirmed;
			entry.unconfirmed = { text: draft.text, attachmentIds };
			try {
				const saved = await this.bridge.saveInputDraft({ ...scope, text: draft.text, attachmentIds, expectedVersion: entry.version, ...(moveId ? { moveId } : {}) });
				entry.version = saved.version;
				break;
			} catch (error) {
				if (retired()) return;
				if (!isDraftConflict(error)) throw error;
				entry.unconfirmed = previous;
				if (moveId || attempt > 0) throw error;
				await this.refreshVersion(scope, entry, retired);
				if (retired()) return;
			}
		}
		// Only the committed attachments still belong to the draft. Undo must
		// re-stage removed files because their temporary references can expire.
		entry.committedText = draft.text;
		entry.committedIds = attachmentIds;
		entry.partial = undefined;
		entry.unconfirmed = undefined;
		entry.conflictReported = false;
		entry.refs = new WeakMap(draft.attachments.map((attachment, i) => [attachment, attachmentIds[i]!]));
		// The resolved hydration promise must not pin removed file bodies forever.
		entry.loading = Promise.resolve({ draft, missing: [] });
	}
}
