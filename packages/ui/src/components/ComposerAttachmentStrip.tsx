import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useT } from '../i18n';
import { Icon } from './Icons';

/** Keep the writing area stable across draft loads, zoom changes and split panes. */
export function ComposerAttachmentStrip({ count, children }: { count: number; children: ReactNode }) {
	const { t } = useT();
	const strip = useRef<HTMLDivElement>(null);
	const [edges, setEdges] = useState({ before: false, after: false });

	useLayoutEffect(() => {
		const node = strip.current!;
		const measure = () => {
			const before = node.scrollLeft > 1;
			const after = node.scrollWidth - node.clientWidth - node.scrollLeft > 1;
			setEdges(previous => previous.before === before && previous.after === after ? previous : { before, after });
		};
		// Let trackpads, browser zoom and normal scrolling at either end pass through.
		const onWheel = (event: WheelEvent) => {
			if (event.ctrlKey || event.metaKey || event.shiftKey || event.deltaX || !event.deltaY || !event.cancelable) return;
			const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientWidth : 1;
			const previous = node.scrollLeft;
			node.scrollLeft += event.deltaY * unit;
			if (node.scrollLeft !== previous) event.preventDefault();
		};
		// Docking a pane may narrow the strip again after the window grows.
		// Keep the focused card in view without fighting manual scroll events.
		const observer = new ResizeObserver(() => {
			node.querySelector('.pd-composer-attachment:focus-within')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
			measure();
		});
		observer.observe(node);
		observer.observe(node.firstElementChild!);
		node.addEventListener('scroll', measure);
		node.addEventListener('wheel', onWheel, { passive: false });
		measure();
		return () => {
			observer.disconnect();
			node.removeEventListener('scroll', measure);
			node.removeEventListener('wheel', onWheel);
		};
	}, []);

	function page(direction: number) {
		const node = strip.current!;
		node.scrollBy({ left: direction * Math.round(node.clientWidth * 0.8) });
	}

	return <div className="pd-attachment-strip" role="group" aria-label={t('composer.pendingAttachments')}>
		{(edges.before || edges.after) && <div className="pd-attachment-navigation">
			<span>{t('composer.queueAttachments', { count })}</span>
			<button type="button" className="pd-icon-button" disabled={!edges.before} onClick={() => page(-1)} aria-label={t('composer.attachmentsPrevious')}><Icon name="chevronLeft" width="15" height="15" /></button>
			<button type="button" className="pd-icon-button" disabled={!edges.after} onClick={() => page(1)} aria-label={t('composer.attachmentsNext')}><Icon name="chevronRight" width="15" height="15" /></button>
		</div>}
		<div className="pd-composer-attachments" ref={strip} onFocus={event => {
			event.target.closest('.pd-composer-attachment')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
		}}>
			<div className="pd-attachment-track">{children}</div>
		</div>
	</div>;
}
