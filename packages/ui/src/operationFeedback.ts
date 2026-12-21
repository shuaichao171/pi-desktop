export interface OperationNotice {
	id: string;
	kind: 'success' | 'error' | 'pending' | 'warning';
	title: string;
	detail?: string;
	retry?: () => Promise<unknown>;
	action?: { label: string; run(): Promise<unknown> };
}

let notices: OperationNotice[] = [];
const listeners = new Set<() => void>();
const running = new Set<string>();
const presentations = new Map<object, readonly string[]>();
const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
function clearPending(id: string) {
	const timer = pendingTimers.get(id);
	if (timer !== undefined) clearTimeout(timer);
	pendingTimers.delete(id);
}
function emit() { for (const listener of listeners) listener(); }
export const operationFeedback = {
	getSnapshot: () => notices,
	subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
	/** A modal can own its recovery actions so the background never times them out. */
	presentLocally(prefix: string | readonly string[]) {
		const prefixes = (typeof prefix === 'string' ? [prefix] : [...prefix]).filter(Boolean);
		if (!prefixes.length) return () => {};
		const owner = {};
		const changed = () => { notices = [...notices]; emit(); };
		presentations.set(owner, prefixes); changed();
		return () => { presentations.delete(owner); changed(); };
	},
	isPresentedLocally(id: string) {
		return [...presentations.values()].some(prefixes => prefixes.some(prefix => id.startsWith(prefix)));
	},
	dismiss(id: string) { clearPending(id); notices = notices.filter(item => item.id !== id); emit(); },
	show(notice: OperationNotice) {
		clearPending(notice.id);
		notices = [...notices.filter(item => item.id !== notice.id), notice].slice(-12);
		emit();
	},
	/** Keep quick operations quiet; dismissing/replacing a notice cancels its timer. */
	pending(notice: OperationNotice, delay = 400) {
		operationFeedback.dismiss(notice.id);
		pendingTimers.set(notice.id, setTimeout(() => operationFeedback.show(notice), delay));
	},
};

/** The caller captures the operation's target before closing its menu. */
export async function runWithFeedback(options: { id: string; title: string; run(): Promise<unknown>; showPending?: boolean; success?: string | ((result: unknown) => string | null); canRetry?(): boolean }): Promise<boolean> {
	if (running.has(options.id)) return false;
	running.add(options.id);
	if (options.showPending !== false) operationFeedback.pending({ id: options.id, title: options.title, kind: 'pending' });
	else operationFeedback.dismiss(options.id);
	try {
		const result = await options.run();
		const success = typeof options.success === 'function' ? options.success(result) : options.success;
		if (success) operationFeedback.show({ id: options.id, title: success, kind: 'success' });
		else operationFeedback.dismiss(options.id);
		return true;
	} catch (cause) {
		operationFeedback.show({ id: options.id, title: options.title, kind: 'error', detail: cause instanceof Error ? cause.message : String(cause), retry: options.canRetry?.() === false ? undefined : async () => {
			if (options.canRetry?.() === false) return;
			await runWithFeedback(options);
		} });
		return false;
	} finally { running.delete(options.id); }
}
