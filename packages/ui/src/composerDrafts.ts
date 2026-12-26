import type { UiAttachment } from '@pidesktop/shared';
import { MAX_ATTACHMENTS } from '@pidesktop/shared/attachmentPolicy';
import { hasContextSource } from './composerContext.ts';

export type ComposerDraft = { text: string; attachments: UiAttachment[] };

export function sameDraft(a: ComposerDraft, b: ComposerDraft): boolean {
	return a.text === b.text && a.attachments.length === b.attachments.length
		&& a.attachments.every((file, index) => file === b.attachments[index]);
}

/** Files pasted before the first read are additions. A fresh context read
 * replaces the older snapshot of that source, but uploads can share names. */
export function mergeDraftAttachments(stored: UiAttachment[], added: UiAttachment[]): UiAttachment[] {
	if (!added.length) return stored;
	if (!stored.length) return added;
	return [...stored.filter(file => !(file.kind === 'text' && file.source && hasContextSource(added, file.source))), ...added];
}

// Composer batches read three files at once, but the desktop parser admits only
// two PDFs. Share these slots across overlapping drops and retries in this window.
const waitingPdfs = new Set<() => void>();
let runningPdfs = 0;
export async function schedulePdfInput<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	signal?.throwIfAborted();
	if (runningPdfs >= 2) await new Promise<void>((resolve, reject) => {
		const grant = () => { signal?.removeEventListener('abort', cancel); resolve(); };
		const cancel = () => { waitingPdfs.delete(grant); reject(signal?.reason); };
		waitingPdfs.add(grant);
		signal?.addEventListener('abort', cancel, { once: true });
	});
	else runningPdfs++;
	try {
		signal?.throwIfAborted();
		return await read();
	}
	finally {
		const next = waitingPdfs.values().next().value;
		if (next) { waitingPdfs.delete(next); next(); }
		else runningPdfs--;
	}
}

/** Check the live draft after each read: other drops and removals may finish first. */
export async function appendFileAttachments(
	files: File[],
	read: (file: File) => Promise<UiAttachment>,
	getAttachments: () => UiAttachment[],
	setAttachments: (attachments: UiAttachment[]) => void,
	limitError: () => Error,
): Promise<void> {
	for (const file of files) {
		if (getAttachments().length >= MAX_ATTACHMENTS) throw limitError();
		const attachment = await read(file);
		const current = getAttachments();
		if (current.length >= MAX_ATTACHMENTS) throw limitError();
		setAttachments([...current, attachment]);
	}
}

/** A send acknowledgement must never erase edits made while it was pending. */
export function clearSubmittedDraft(drafts: Map<string, ComposerDraft>, key: string, submitted: ComposerDraft): boolean {
	const current = drafts.get(key);
	if (!current || current.text.trim() !== submitted.text.trim() || current.attachments !== submitted.attachments) return false;
	drafts.set(key, { text: '', attachments: [] });
	return true;
}

/** A failed optimistic send restores its content without discarding newer edits. */
export function restoreSubmittedDraft(drafts: Map<string, ComposerDraft>, key: string, submitted: ComposerDraft): ComposerDraft {
	const current = drafts.get(key);
	const next = !current || (!current.text && !current.attachments.length) ? submitted : {
		text: !current.text || current.text === submitted.text ? submitted.text : !submitted.text ? current.text : `${submitted.text}\n\n${current.text}`,
		attachments: !current.attachments.length ? submitted.attachments : [...new Set([...submitted.attachments, ...current.attachments])],
	};
	drafts.set(key, next);
	return next;
}
