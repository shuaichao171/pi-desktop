import { useRef } from 'react';

/** A separate document keeps inline preview scripts out of the app's CSP. */
export function HtmlFilePreview({ html, title }: { html: string; title: string }) {
	const initialized = useRef<HTMLIFrameElement | null>(null);
	return <iframe title={title} src="./html-preview.html" sandbox="allow-scripts" referrerPolicy="no-referrer"
		onLoad={event => {
			const frame = event.currentTarget;
			// Writing the document fires load again. Never resend (or send the
			// file's contents to a page to which the preview later navigates).
			if (initialized.current === frame) return;
			initialized.current = frame;
			// The sandbox gives the child an opaque origin, requiring '*'. The
			// receiver accepts this one message only from its parent window.
			frame.contentWindow?.postMessage({ type: 'pi-desktop:html-preview', html }, '*');
		}} />;
}
