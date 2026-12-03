import { operationFeedback, type OperationNotice } from './operationFeedback.ts';

/** The caller applies optimistic state and serializes persistence for run/undo. */
export async function runUndoableOperation(options: {
	id: string;
	title: string;
	success: string;
	detail?: string;
	undoLabel: string;
	undone: string;
	run(): Promise<unknown>;
	undo(): Promise<unknown>;
	canUndo(): boolean;
}): Promise<void> {
	let notice: OperationNotice;
	const show = (next: OperationNotice) => { notice = next; operationFeedback.show(next); };
	let undoRequested = false;
	const current = () => operationFeedback.getSnapshot().includes(notice);
	const undo = async () => {
		if (!current() || undoRequested || !options.canUndo()) return;
		undoRequested = true;
		show({ id: options.id, kind: 'pending', title: options.undoLabel, detail: options.detail });
		try {
			await options.undo();
			if (current()) show({ id: options.id, kind: 'success', title: options.undone, detail: options.detail });
		} catch (cause) {
			if (current()) show({ id: options.id, kind: 'error', title: options.undoLabel, detail: cause instanceof Error ? cause.message : String(cause), retry: async () => { undoRequested = false; await undo(); } });
		}
	};
	const action = { label: options.undoLabel, run: undo };
	// The row has already moved optimistically, so its recovery action is available
	// immediately, including while persistence is still running.
	show({ id: options.id, kind: 'pending', title: options.success, detail: options.detail, action });
	try {
		await options.run();
		if (current() && !undoRequested) show({ id: options.id, kind: 'success', title: options.success, detail: options.detail, action });
	} catch (cause) {
		if (current() && !undoRequested) show({ id: options.id, kind: 'error', title: options.title, detail: cause instanceof Error ? cause.message : String(cause), retry: async () => { if (current()) await runUndoableOperation(options); } });
	}
}
