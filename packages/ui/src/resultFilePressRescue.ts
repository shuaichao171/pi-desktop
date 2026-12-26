import { parseResultFileReference } from './resultFileReferences';
import { resultFileCandidates } from './resultFileCandidates';
import { useChatStore } from './store';
import { useResultFilePreviewStore } from './resultFilePreviewStore';
import { resultFileSessionSnapshot, sameResultFileSession, type ResultFileSessionSnapshot } from './resultFileContext';

/**
 * A click is only dispatched when its mousedown and mouseup land on the same
 * element. Conversation completion restructures the transcript (the reply
 * moves from the running process fold to its settled answer slot, and the
 * settle resync rewrites entry ids), so a press on a result-file link that
 * straddles that moment loses its target and silently does nothing. This
 * rescue re-opens the preview from the recorded press when no click arrived.
 */
let installed = false;
let press: { link: Element; href: string; pointerId: number; x: number; y: number; origin: ResultFileSessionSnapshot } | null = null;

function openFromPress(href: string): void {
	const state = useChatStore.getState();
	if (!state.bridge || !state.cwd || state.navigationPending) return;
	const reference = parseResultFileReference(href);
	if (!reference) return;
	// Same fallback as ResultFileLink: a model that searched another directory
	// often names just the file, so attach mentioned absolute paths for the retry.
	const candidates = resultFileCandidates(reference.path, state.messages, state.activities);
	useResultFilePreviewStore.getState().open({ ...reference, cwd: state.cwd, ...(candidates.length ? { candidates } : {}) });
}

export function installResultFilePressRescue(): void {
	if (installed || typeof window === 'undefined') return;
	installed = true;
	window.addEventListener('pointerdown', (event: PointerEvent) => {
		if (event.isPrimary === false) return;
		if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey) { press = null; return; }
		const target = event.target instanceof Element ? event.target : null;
		const link = target?.closest('a.pd-result-file-link');
		const href = link?.getAttribute('href');
		const state = useChatStore.getState();
		press = link && href && !state.navigationPending ? {
			link, href, pointerId: event.pointerId, x: event.clientX, y: event.clientY, origin: resultFileSessionSnapshot(state),
		} : null;
	}, true);
	window.addEventListener('pointerup', (event: PointerEvent) => {
		const pending = press;
		if (!pending || pending.pointerId !== event.pointerId) return;
		press = null;
		// Pointerup runs before click. A live anchor still owns its normal click,
		// including the browser's decision to cancel a release outside the link.
		if (pending.link.isConnected || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey) return;
		if (!sameResultFileSession(pending.origin, resultFileSessionSnapshot(useChatStore.getState()))) return;
		// A drag that moved away from the link is a selection, not a click.
		if (Math.abs(event.clientX - pending.x) > 6 || Math.abs(event.clientY - pending.y) > 6) return;
		openFromPress(pending.href);
	}, true);
	window.addEventListener('pointercancel', event => { if (press?.pointerId === event.pointerId) press = null; }, true);
}
