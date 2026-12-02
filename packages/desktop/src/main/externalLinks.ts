/**
 * Link routing for every window that hosts the app renderer.
 *
 * Transcripts, previews and generated content are full of destinations the
 * app itself must never load. A plain anchor click navigates the hosting
 * WebContents, so a dead address (a closed localhost dev server, a stale
 * share link) replaces the whole window with Chromium's error page — or, in a
 * split pane, trips `did-fail-load` and tears the pane down. `window.open`
 * and `target="_blank"` reach the same place through a different entry point.
 *
 * Both entry points therefore lead to the system browser; the app document
 * stays where it is.
 */
import { shell, type WebContents } from 'electron';

/** Opens one http(s) address externally; silently ignores anything else generated content may carry. */
export function openExternalHttpUrl(url: string): void {
	try {
		const parsed = new URL(url);
		if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
			void shell.openExternal(parsed.toString()).catch((error) => {
				console.error('Failed to open external link:', error);
			});
		}
	} catch {
		// Ignore malformed links from generated content.
	}
}

/**
 * Installs the guard for one renderer surface: new-window requests are denied
 * and handed to the browser, and main-frame navigations are cancelled unless
 * they target the document already loaded (a reload).
 */
export function guardExternalNavigation(webContents: WebContents): void {
	const isHtmlPreview = (url: string | undefined): boolean => {
		if (!url) return false;
		try {
			const expected = new URL('./html-preview.html', webContents.getURL());
			const actual = new URL(url);
			actual.hash = '';
			return actual.href === expected.href;
		} catch { return false; }
	};
	webContents.setWindowOpenHandler(({ url, referrer }) => {
		if (isHtmlPreview(referrer?.url)) return { action: 'deny' };
		openExternalHttpUrl(url);
		return { action: 'deny' };
	});
	// The HTML sandbox prevents top navigation/popups, while its CSP blocks
	// subresources. A frame can still navigate itself, so keep generated HTML
	// inside its isolated container without handing destinations to the OS.
	webContents.on('will-frame-navigate', (event) => {
		if (!isHtmlPreview(event.frame?.url) && !isHtmlPreview(event.initiator?.url)) return;
		if (!event.isMainFrame && isHtmlPreview(event.frame?.url) && isHtmlPreview(event.url)) return;
		event.preventDefault();
	});
	webContents.on('will-navigate', (event, url) => {
		if (isHtmlPreview(event.initiator?.url)) { event.preventDefault(); return; }
		if (url === webContents.getURL()) return;
		event.preventDefault();
		openExternalHttpUrl(url);
	});
}
