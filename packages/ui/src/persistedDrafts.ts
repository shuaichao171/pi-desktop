import type { UiAttachment } from '@pidesktop/shared';
import type { InputFeatureBridge, UiInputScope, UiStoredAttachment } from '../../shared/src/inputFeatures';
import type { ComposerDraft } from './composerDrafts';
import { translate } from './i18n.ts';

type Entry = { version: number; refs: WeakMap<UiAttachment, string>; loading?: Promise<{ draft: ComposerDraft; missing: UiStoredAttachment[] }>; requested?: { draft: ComposerDraft; moveId?: string }; saving?: Promise<void> };
export class PersistedComposerDrafts {
	private readonly entries = new Map<string, Entry>();
	private readonly bridge: InputFeatureBridge;
	constructor(bridge: InputFeatureBridge) { this.bridge = bridge; }
	/** The host removed the staged transcript, including its draft owner. */
	forget(scope: UiInputScope): void { this.entries.delete(JSON.stringify(scope)); }
	private entry(scope: UiInputScope): Entry { const key = JSON.stringify(scope); let entry = this.entries.get(key); if (!entry) { entry = { version: 0, refs: new WeakMap() }; this.entries.set(key, entry); } return entry; }
	load(scope: UiInputScope): Promise<{ draft: ComposerDraft; missing: UiStoredAttachment[] }> {
		const entry = this.entry(scope);
		return entry.loading ??= this.bridge.getInputDraft(scope).then(async (snapshot) => {
			entry.version = snapshot.version; const attachments: UiAttachment[] = [], missing: UiStoredAttachment[] = [];
			for (const ref of snapshot.attachments) {
				try { const attachment = await this.bridge.readInputAttachment(scope, ref.id); entry.refs.set(attachment, ref.id); attachments.push(attachment); }
				catch { missing.push(ref); }
			}
			return { draft: { text: snapshot.text, attachments }, missing };
		}).catch((error: unknown) => { entry.loading = undefined; throw error; });
	}
	/** A move must survive a fresh window. load() caches the initial snapshot, so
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
		const entry = this.entry(scope); entry.requested = { draft, moveId };
		// A rollback can retire this worker while IPC is pending. The next
		// move may already own a fresh draft at the exact same path.
		const key = JSON.stringify(scope);
		const retired = () => this.entries.get(key) !== entry;
		return entry.saving ??= Promise.resolve().then(async () => {
			try {
				if (retired()) return;
				await this.load(scope);
				while (entry.requested && !retired()) {
					const { draft: next, moveId } = entry.requested; entry.requested = undefined;
					const attachmentIds: string[] = [];
					let storedNewAttachment = false;
					for (const attachment of next.attachments) {
						let id = entry.refs.get(attachment);
						if (!id) {
							const ref = await this.bridge.putInputAttachment(scope, attachment);
							if (retired()) return;
							id = ref.id; entry.refs.set(attachment, id); storedNewAttachment = true;
						}
						attachmentIds.push(id);
					}
					// A staged transfer never takes ownership of an intervening edit.
					// Uploads in the desktop store have their own version, so the
					// draft version captured before staging must still match.
					if (!moveId && storedNewAttachment) entry.version = (await this.bridge.getInputDraft(scope)).version;
					if (retired()) return;
					try {
						const saved = await this.bridge.saveInputDraft({ ...scope, text: next.text, attachmentIds, expectedVersion: entry.version, ...(moveId ? { moveId } : {}) });
						entry.version = saved.version;
					} catch (error) {
						if (retired()) return;
						// Another window may have advanced the draft meanwhile. Re-sync once
						// and retry as the last writer: this window owns the text being typed.
						if (moveId || !(error instanceof Error) || !error.message.includes('已被其他窗口修改')) throw error;
						entry.version = (await this.bridge.getInputDraft(scope)).version;
						if (retired()) return;
						const saved = await this.bridge.saveInputDraft({ ...scope, text: next.text, attachmentIds, expectedVersion: entry.version }); entry.version = saved.version;
					}
				}
			} finally {
				// Release ownership in the same continuation as the empty-queue check.
				// An external finally leaves a microtask gap that can strand a newer edit.
				entry.saving = undefined;
			}
		});
	}
}
