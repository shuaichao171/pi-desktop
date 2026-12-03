import type { UiAttachment } from '../../shared/src/index';
import { hasContextSource } from './composerContext.ts';

/** Keep large context/PDF extracts out of the editor, which is deliberately a plain textarea. */
export const MAX_RESTORED_TEXT_LENGTH = 200_000;

export function canRestoreAttachmentText(attachment: UiAttachment): attachment is Extract<UiAttachment, { kind: 'text' }> {
	return attachment.kind === 'text' && !attachment.source && attachment.mimeType !== 'text/x-pi-pdf-extract'
		&& attachment.text.length > 0 && attachment.text.length <= MAX_RESTORED_TEXT_LENGTH;
}

export function insertAttachmentText(text: string, attachment: UiAttachment, start: number, end: number): { text: string; caret: number } | null {
	if (!canRestoreAttachmentText(attachment)) return null;
	const from = Math.max(0, Math.min(text.length, start));
	const to = Math.max(from, Math.min(text.length, end));
	return { text: text.slice(0, from) + attachment.text + text.slice(to), caret: from + attachment.text.length };
}

type RemovedAttachment = { attachment: UiAttachment; index: number };

/** Draft-local history. Retain references, not copies of potentially large image payloads. */
export class AttachmentRemovalHistory {
	private undoStack: RemovedAttachment[] = [];
	private redoStack: RemovedAttachment[] = [];
	private readonly maxEntries: number;
	private readonly maxCharacters: number;

	constructor({ maxEntries = 20, maxCharacters = 16_000_000 } = {}) {
		this.maxEntries = maxEntries;
		this.maxCharacters = maxCharacters;
	}

	get undoAttachment(): UiAttachment | undefined { return this.undoStack.at(-1)?.attachment; }
	get redoAttachment(): UiAttachment | undefined { return this.redoStack.at(-1)?.attachment; }

	clear(): void { this.undoStack = []; this.redoStack = []; }

	forget(attachment: UiAttachment): void {
		this.undoStack = this.undoStack.filter(entry => entry.attachment !== attachment);
		this.redoStack = this.redoStack.filter(entry => entry.attachment !== attachment);
	}

	remove(current: UiAttachment[], attachment: UiAttachment): UiAttachment[] {
		const index = current.indexOf(attachment);
		if (index === -1) return current;
		this.redoStack = [];
		this.undoStack.push({ attachment, index });
		let retained = this.undoStack.reduce((sum, entry) => sum + (entry.attachment.kind === 'image' ? entry.attachment.data.length : entry.attachment.text.length), 0);
		while (this.undoStack.length > this.maxEntries || retained > this.maxCharacters) {
			const oldest = this.undoStack.shift()!;
			retained -= oldest.attachment.kind === 'image' ? oldest.attachment.data.length : oldest.attachment.text.length;
		}
		return current.filter((_, position) => position !== index);
	}

	undo(current: UiAttachment[], maxAttachments: number): UiAttachment[] {
		const entry = this.undoStack.at(-1);
		// Re-selecting a context file reads a new snapshot. Keep that newer object;
		// neither undo nor a later redo should resurrect/remove the stale snapshot.
		if (entry?.attachment.kind === 'text' && entry.attachment.source && !current.includes(entry.attachment) && hasContextSource(current, entry.attachment.source)) {
			this.undoStack.pop();
			return current;
		}
		if (!entry || !current.includes(entry.attachment) && current.length >= maxAttachments) return current;
		this.undoStack.pop();
		this.redoStack.push(entry);
		if (current.includes(entry.attachment)) return current;
		const index = Math.min(entry.index, current.length);
		return [...current.slice(0, index), entry.attachment, ...current.slice(index)];
	}

	redo(current: UiAttachment[]): UiAttachment[] {
		const entry = this.redoStack.pop();
		if (!entry) return current;
		this.undoStack.push(entry);
		return current.filter(attachment => attachment !== entry.attachment);
	}
}
