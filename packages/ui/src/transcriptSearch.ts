import { createContext } from 'react';
export const TranscriptSearchContext = createContext('');

/** DOM ranges leave React, Markdown source, clipboard text and syntax tokens untouched. */
export function textRanges(root: HTMLElement, query: string, firstOrdinal = 0, limit = Infinity): Range[] {
	if (!query.trim()) return [];
	const nodes: { node: Text; start: number }[] = [];
	let text = '';
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode(node) {
		return node.parentElement?.closest('button, summary, .pd-code-block-header, .pd-code-block-toggle') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
	} });
	for (let node = walker.nextNode(); node; node = walker.nextNode()) { nodes.push({ node: node as Text, start: text.length }); text += node.textContent ?? ''; }
	const expression = new RegExp(query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
	// Matches never overlap. Walk the text nodes once, including matches
	// spanning multiple inline tokens, instead of reversing a copy per hit.
	let cursor = 0, ordinal = 0;
	const ranges: Range[] = [];
	for (let hit = expression.exec(text); hit && ranges.length < limit; hit = expression.exec(text)) {
		if (ordinal++ < firstOrdinal) continue;
		const start = hit.index!, end = start + hit[0].length;
		while (nodes[cursor]!.start + nodes[cursor]!.node.length <= start) cursor++;
		const first = nodes[cursor]!;
		while (nodes[cursor]!.start + nodes[cursor]!.node.length < end) cursor++;
		const last = nodes[cursor]!;
		const range = document.createRange();
		range.setStart(first.node, start - first.start);
		range.setEnd(last.node, end - last.start);
		ranges.push(range);
	}
	return ranges;
}

// Chromium tracks each live DOM Range through every text mutation. Bound
// the decorations, never the result count or which hit the user can visit.
const MAX_FIND_HIGHLIGHTS = 2_000;
// Even unchanged ranges are repainted by Chromium while replies stream.
// Restore the normal decoration budget as soon as the agent becomes idle.
const BUSY_FIND_HIGHLIGHTS = 128;

export function paintTranscriptMatches(root: HTMLElement, query: string, messageId: string | null, ordinal: number, busy = false): Range | undefined {
	const api = globalThis as typeof globalThis & { Highlight?: new (...ranges: Range[]) => unknown; CSS: typeof CSS & { highlights?: Map<string, unknown> } };
	if (!api.Highlight || !api.CSS?.highlights) return;
	const all: Range[] = []; let active: Range | undefined;
	for (const body of Array.from(root.querySelectorAll<HTMLElement>('[data-message-body]'))) {
		const selected = !!messageId && body.closest('[data-message-id]')?.getAttribute('data-message-id') === messageId;
		const budget = (busy ? BUSY_FIND_HIGHLIGHTS : MAX_FIND_HIGHLIGHTS) - all.length;
		if (!budget && !selected) continue;
		// When earlier messages use up the budget, the selected hit still
		// gets its own range in pd-find-current for scrolling and styling.
		const first = selected && ordinal >= budget ? ordinal - Math.floor(budget / 2) : 0;
		const ranges = textRanges(body, query, first, Math.max(1, budget));
		if (budget) all.push(...ranges);
		if (selected) active = ranges[ordinal - first];
	}
	api.CSS.highlights.set('pd-find-all', new api.Highlight(...all));
	api.CSS.highlights.set('pd-find-current', new api.Highlight(...(active ? [active] : [])));
	return active;
}

/** Code blocks can scroll independently; reveal the word in every containing viewport. */
export function revealTranscriptRange(range: Range, transcript: HTMLElement): void {
	for (let node = range.startContainer.parentElement; node; node = node.parentElement) {
		const style = getComputedStyle(node);
		const rect = range.getBoundingClientRect(), box = node.getBoundingClientRect();
		if (node === transcript || /auto|scroll/.test(style.overflowY)) {
			if (node.scrollHeight > node.clientHeight) node.scrollTop += rect.top - box.top - node.clientHeight / 2 + rect.height / 2;
		}
		if (/auto|scroll/.test(style.overflowX) && (rect.left < box.left || rect.right > box.right)) node.scrollLeft += rect.left - box.left - node.clientWidth / 2 + Math.min(rect.width, node.clientWidth) / 2;
		if (node === transcript) break;
	}
}
