import hljs from 'highlight.js/lib/common';

// Even off-thread parsing can freeze the renderer if a compact JSON response
// becomes tens of thousands of DOM elements. Check before posting the markup.
const MAX_HIGHLIGHT_SPANS = 6144;

/**
 * Worker-side twin of the synchronous highlight in CodeBlock: same
 * highlight.js build, same options, so both paths emit identical markup. An
 * unknown language or a highlight failure answers with '' — the caller keeps
 * its escaped plain text, never a broken half-highlighted block.
 */
export function workerHighlight(source: string, language: string): string {
	if (!hljs.getLanguage(language)) return '';
	try {
		const html = hljs.highlight(source, { language, ignoreIllegals: true }).value;
		let spans = 0;
		for (let offset = html.indexOf('<span'); offset >= 0; offset = html.indexOf('<span', offset + 5)) {
			if (++spans > MAX_HIGHLIGHT_SPANS) return '';
		}
		return html;
	}
	catch { return ''; }
}
