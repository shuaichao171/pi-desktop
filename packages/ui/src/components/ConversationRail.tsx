import { cloneElement, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { translate, useT } from '../i18n';
import { bindingKeysFor, matchesShortcut } from '../shortcuts/bindings';
import type { UiMessage } from '@pidesktop/shared';
import './conversationRail.css';

/**
 * Floating rail on the left edge of the conversation (Codex pattern): one marker
 * per user message. Hovering a marker previews the turn, clicking (or dragging
 * across markers) scrolls the transcript to that message; Alt+ArrowUp/Down jump
 * between turns from the keyboard.
 */

interface RailItem {
	text: string;
	preview: string;
}

interface HoverState {
	id: string;
	button: HTMLElement;
}

const MIN_ITEMS = 4;
const READING_LINE_RATIO = 0.4;
const MIN_CONTENT_GAP = 52;
const USER_ROW_SELECTOR = '.pd-message-row.is-user[data-message-id]';

function findRow(scroll: HTMLElement, id: string): HTMLElement | null {
	return scroll.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
}

/** Read just the hovered turn, including the latest streamed text. */
function previewFor(messages: UiMessage[], id: string): RailItem | null {
	const index = messages.findIndex(message => message.role === 'user' && message.id === id);
	if (index < 0) return null;
	const text = messages[index]!.text?.trim() ?? '';
	for (let i = index + 1; i < messages.length; i++) {
		const next = messages[i]!;
		if (next.role === 'user') break;
		const preview = next.role === 'assistant' ? next.text?.trim() : '';
		if (preview) return { text, preview };
	}
	return { text, preview: '' };
}

export const ConversationRail = memo(function ConversationRail({ active = true, messages, getScrollElement, markedIds, onJumpToMessage }: { active?: boolean; messages: UiMessage[]; getScrollElement(): HTMLElement | null; markedIds?: ReadonlySet<string>; onJumpToMessage?(id: string): void }) {
	const { t, locale } = useT();
	// Reply tokens change the previews, but not the history navigation structure.
	const itemIdsKey = useMemo(() => JSON.stringify(messages.filter(message => message.role === 'user').map(message => message.id)), [messages]);
	const itemIds = useMemo<string[]>(() => JSON.parse(itemIdsKey), [itemIdsKey]);

	const [activeId, setActiveId] = useState<string | null>(null);
	const [visibleIds, setVisibleIds] = useState<ReadonlySet<string>>(() => new Set());
	const [hover, setHover] = useState<HoverState | null>(null);
	const [railHost, setRailHost] = useState<HTMLElement | null>(null);
	const [hasRoom, setHasRoom] = useState(false);
	const [scrubbing, setScrubbing] = useState(false);
	const tooltipId = useId();
	const hoverFrameRef = useRef<{ id: string; frame: number } | null>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const draggingRef = useRef<{ pointerId: number; itemId: string; button: HTMLElement } | null>(null);
	const suppressClickRef = useRef(false);

	const scrollToItem = useCallback((id: string, behavior: ScrollBehavior) => {
		const scroll = getScrollElement();
		const row = scroll ? findRow(scroll, id) : null;
		if (!row || !scroll) return false;
		const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
		row.scrollIntoView({ behavior: reduced ? 'auto' : behavior, block: 'start' });
		return true;
	}, [getScrollElement]);

	const flashItem = useCallback((id: string) => {
		const scroll = getScrollElement();
		const row = scroll ? findRow(scroll, id) : null;
		const bubble = row?.querySelector<HTMLElement>(':scope .pd-user-bubble') ?? row;
		if (!bubble) return;
		bubble.classList.remove('pd-rail-flash');
		void bubble.offsetWidth; // restart the animation
		bubble.classList.add('pd-rail-flash');
	}, [getScrollElement]);

	const jump = useCallback((id: string, behavior: ScrollBehavior = 'auto') => {
		if (onJumpToMessage) { onJumpToMessage(id); return; }
		if (scrollToItem(id, behavior)) flashItem(id);
	}, [scrollToItem, flashItem, onJumpToMessage]);

	const clearHoverFrame = useCallback((id?: string) => {
		const pending = hoverFrameRef.current;
		if (!pending || (id !== undefined && pending.id !== id)) return;
		cancelAnimationFrame(pending.frame);
		hoverFrameRef.current = null;
	}, []);

	const openHover = useCallback((id: string, button: HTMLElement, immediate = false) => {
		clearHoverFrame();
		const place = () => {
			if (!button.isConnected) return;
			setHover((current) => current?.id === id && current.button === button ? current : { id, button });
		};
		if (immediate) { place(); return; }
		// Coalesce pointer events within a frame without delaying every new marker.
		hoverFrameRef.current = { id, frame: requestAnimationFrame(() => { hoverFrameRef.current = null; place(); }) };
	}, [clearHoverFrame]);

	// Cache mounted rows across scrolls; virtualized rows are rebound on DOM changes.
	// Visible markers and the keyboard's single reading anchor are separate states.
	useLayoutEffect(() => {
		const scroll = getScrollElement();
		if (!scroll) return;
		const ids = new Set(itemIds);
		let rows: HTMLElement[] = [];
		const intersecting = new Set<string>();
		const publishVisible = () => setVisibleIds(current => current.size === intersecting.size && [...current].every(id => intersecting.has(id)) ? current : new Set(intersecting));
		const visibility = new IntersectionObserver(entries => {
			for (const entry of entries) {
				if (!rows.includes(entry.target as HTMLElement)) continue;
				const id = (entry.target as HTMLElement).dataset.messageId!;
				if (entry.isIntersecting) intersecting.add(id);
				else intersecting.delete(id);
			}
			publishVisible();
		}, { root: scroll, rootMargin: '-16px 0px 0px 0px' });
		let frame = 0;
		const update = () => {
			frame = 0;
			if (itemIds.length === 0) { setActiveId(null); return; }
			const rect = scroll.getBoundingClientRect();
			const line = rect.top + rect.height * READING_LINE_RATIO;
			let current: string | null = null;
			// Only inspect mounted user rows; virtualized history may contain thousands of IDs.
			for (const row of rows) {
				const id = row.dataset.messageId!;
				if (row.getBoundingClientRect().top <= line) current = id;
				else break;
			}
			// When virtualization omits earlier prompts, never fall back to the first
			// prompt in the whole conversation while reading a later mounted window.
			setActiveId(previous => current ?? rows[0]?.dataset.messageId ?? (previous && ids.has(previous) ? previous : itemIds[0]!));
		};
		const schedule = () => { if (frame === 0) frame = requestAnimationFrame(update); };
		const refreshRows = () => {
			const next = [...scroll.querySelectorAll<HTMLElement>(USER_ROW_SELECTOR)].filter(row => ids.has(row.dataset.messageId!));
			for (const row of rows) if (!next.includes(row)) { visibility.unobserve(row); intersecting.delete(row.dataset.messageId!); }
			for (const row of next) if (!rows.includes(row)) visibility.observe(row);
			rows = next;
			publishVisible();
			schedule();
		};
		const mutations = new MutationObserver(records => {
			if (records.some(record => [...record.addedNodes, ...record.removedNodes].some(node => node instanceof Element && (node.matches(USER_ROW_SELECTOR) || node.querySelector(USER_ROW_SELECTOR))))) refreshRows();
		});
		mutations.observe(scroll, { childList: true, subtree: true });
		scroll.addEventListener('scroll', schedule, { passive: true });
		const observer = new ResizeObserver(schedule);
		observer.observe(scroll);
		const list = scroll.querySelector('.pd-message-list');
		if (list) observer.observe(list);
		refreshRows();
		return () => {
			scroll.removeEventListener('scroll', schedule);
			observer.disconnect();
			mutations.disconnect();
			visibility.disconnect();
			if (frame !== 0) cancelAnimationFrame(frame);
		};
	}, [itemIds, getScrollElement]);

	// Hide the rail when the transcript content starts too close to the left edge.
	useLayoutEffect(() => {
		const scroll = getScrollElement();
		if (!scroll) return;
		setRailHost(scroll.parentElement);
		let observedColumn: HTMLElement | null = null;
		const measure = () => {
			const column = scroll.querySelector<HTMLElement>('.pd-message-column');
			if (column !== observedColumn) {
				if (observedColumn) observer.unobserve(observedColumn);
				if (column) observer.observe(column);
				observedColumn = column;
			}
			if (!column) { setHasRoom(false); return; }
			const bounds = scroll.getBoundingClientRect();
			const scale = scroll.offsetWidth > 0 ? bounds.width / scroll.offsetWidth : 1;
			setHasRoom((column.getBoundingClientRect().left - bounds.left) / (scale || 1) >= MIN_CONTENT_GAP);
		};
		const observer = new ResizeObserver(measure);
		const mutations = new MutationObserver(() => { if (!observedColumn?.isConnected) measure(); });
		mutations.observe(scroll, { childList: true, subtree: true });
		observer.observe(scroll);
		window.addEventListener('resize', measure);
		measure();
		return () => { observer.disconnect(); mutations.disconnect(); window.removeEventListener('resize', measure); };
	}, [itemIds.length, getScrollElement]);

	// Keep the reading position visible in long rails without moving targets under the pointer.
	useLayoutEffect(() => {
		const list = listRef.current;
		if (!list || !activeId || draggingRef.current || list.matches(':hover') || list.contains(document.activeElement)) return;
		const marker = list.querySelector<HTMLElement>(`[data-rail-id="${CSS.escape(activeId)}"]`);
		if (!marker) return;
		const bounds = list.getBoundingClientRect();
		const rect = marker.getBoundingClientRect();
		if (rect.top < bounds.top) list.scrollTop -= bounds.top - rect.top;
		else if (rect.bottom > bounds.bottom) list.scrollTop += rect.bottom - bounds.bottom;
	}, [activeId, hasRoom, itemIds]);

	// Alt+ArrowUp/Down jumps to the previous/next user message.
	useEffect(() => {
		if (!active || itemIds.length < MIN_ITEMS) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing || document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return;
			const isPrev = matchesShortcut(event, bindingKeysFor('previousTurn'));
			const isNext = matchesShortcut(event, bindingKeysFor('nextTurn'));
			if (!isPrev && !isNext) return;
			if (getScrollElement() == null) return;
			const index = activeId != null ? itemIds.indexOf(activeId) : -1;
			const next = isNext
				? (index === -1 ? 0 : Math.min(itemIds.length - 1, index + 1))
				: (index === -1 ? itemIds.length - 1 : Math.max(0, index - 1));
			const target = itemIds[next];
			if (!target) return;
			event.preventDefault();
			jump(target);
		};
		document.addEventListener('keydown', onKeyDown);
		return () => document.removeEventListener('keydown', onKeyDown);
	}, [active, itemIds, activeId, jump, getScrollElement]);

	useEffect(() => () => clearHoverFrame(), [clearHoverFrame]);
	useEffect(() => {
		clearHoverFrame();
		setHover(null);
		const drag = draggingRef.current;
		draggingRef.current = null;
		// History can change during a press. Cancel capture before forgetting its
		// owner, and never turn the subsequent release into a click on the old row.
		if (drag) {
			suppressClickRef.current = true;
			if (drag.button.hasPointerCapture(drag.pointerId)) drag.button.releasePointerCapture(drag.pointerId);
		}
		setScrubbing(false);
	}, [itemIds, hasRoom, clearHoverFrame]);

	const markerFromPoint = useCallback((clientY: number): HTMLButtonElement | null => {
		const list = listRef.current;
		if (!list) return null;
		const rect = list.getBoundingClientRect();
		const button = document.elementFromPoint(rect.left + rect.width / 2, Math.max(rect.top, Math.min(clientY, rect.bottom - 1)))?.closest<HTMLButtonElement>('[data-rail-id]');
		return button && list.contains(button) ? button : null;
	}, []);

	const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		const button = (event.target instanceof Element ? event.target.closest<HTMLButtonElement>('[data-rail-id]') : null);
		if (!button) return;
		const id = button.dataset.railId;
		if (!id) return;
		suppressClickRef.current = false;
		button.setPointerCapture(event.pointerId);
		draggingRef.current = { pointerId: event.pointerId, itemId: id, button };
		setScrubbing(true);
		openHover(id, button, true);
	};

	const endDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
		const drag = draggingRef.current;
		if (!drag || drag.pointerId !== event.pointerId) return;
		draggingRef.current = null;
		setScrubbing(false);
		if (drag.button.hasPointerCapture(event.pointerId)) drag.button.releasePointerCapture(event.pointerId);
		const bounds = listRef.current?.getBoundingClientRect();
		const outside = !bounds || event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
		if (event.type === 'pointercancel' || event.type === 'lostpointercapture' || outside) {
			if (event.type !== 'pointerup') suppressClickRef.current = false;
			clearHoverFrame();
			setHover(null);
		}
	}, [clearHoverFrame]);

	const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
		const drag = draggingRef.current;
		if (!drag || drag.pointerId !== event.pointerId) return;
		if (event.buttons % 2 === 0) { endDrag(event); return; }
		const button = markerFromPoint(event.clientY);
		const id = button?.dataset.railId;
		if (!button || !id) { clearHoverFrame(); setHover(null); return; }
		if (id !== drag.itemId) {
			draggingRef.current = { ...drag, itemId: id };
			suppressClickRef.current = true;
			jump(id, 'auto');
		}
		openHover(id, button);
	};

	const hoverId = hover?.id;
	// A long conversation can have thousands of buttons. Keep their React subtree
	// stable when just the answer or thinking text changes.
	const buttons = useMemo(() => {
		if (itemIds.length < MIN_ITEMS || !hasRoom) return null;
		return itemIds.map((id, index) => (
			<button
				key={id}
				type="button"
				className="pd-conv-rail-item"
				data-rail-id={id}
				aria-label={translate('rail.jump', { position: String(index + 1) }, locale)}
				onClick={(event) => {
					if (suppressClickRef.current && event.detail !== 0) { suppressClickRef.current = false; return; }
					jump(id);
				}}
				onPointerEnter={(event) => { if (draggingRef.current == null && event.buttons === 0) openHover(id, event.currentTarget); }}
				onPointerLeave={() => { if (draggingRef.current == null) clearHoverFrame(id); }}
				onFocus={(event) => openHover(id, event.currentTarget, true)}
				onBlur={() => { clearHoverFrame(id); setHover((current) => current?.id === id ? null : current); }}
			>
				<span className="pd-conv-rail-line" />
			</button>
		));
	}, [itemIds, hasRoom, locale, jump, openHover, clearHoverFrame]);
	// Scrolling and scrubbing change only a few markers. Reuse all other
	// elements, including their localized labels and pointer handlers.
	const markers = useMemo(() => {
		if (!buttons) return null;
		const previewIndex = hoverId === undefined ? -1 : itemIds.indexOf(hoverId);
		return <>{buttons.map((button, index) => {
			const id = itemIds[index]!;
			const current = visibleIds.size ? visibleIds.has(id) : id === activeId;
			const marked = markedIds?.has(id);
			// Explicit neighbors avoid rechecking sibling :has() selectors for the
			// entire list when the transcript mounts a new virtual row.
			const distance = previewIndex < 0 ? Infinity : Math.abs(index - previewIndex);
			if (!current && !marked && distance > 3) return button;
			return cloneElement(button, {
				...(current && { 'aria-current': 'true' }),
				...(marked && { className: 'pd-conv-rail-item is-marked' }),
				...(distance === 0 && { 'data-previewed': 'true', 'aria-describedby': tooltipId }),
				...(distance > 0 && distance <= 3 && { 'data-preview-distance': distance }),
			});
		})}</>;
	}, [buttons, itemIds, markedIds, hoverId, visibleIds, activeId, tooltipId]);
	if (!markers || !railHost) return null;

	const previewItem = hover ? previewFor(messages, hover.id) : null;

	return createPortal(
		<nav className="pd-conv-rail" aria-label={t('rail.ariaLabel')} onPointerLeave={() => { if (!draggingRef.current) { clearHoverFrame(); setHover(null); } }} onKeyDown={event => {
			if (event.key === 'Escape' && hover) { event.preventDefault(); event.stopPropagation(); clearHoverFrame(); setHover(null); }
		}}>
			<div
				ref={listRef}
				className="pd-conv-rail-list"
				data-scrubbing={scrubbing || undefined}
				onScroll={event => {
					clearHoverFrame();
					// Native focus scrolling should keep its newly focused preview open.
					const bounds = event.currentTarget.getBoundingClientRect();
					const rect = hover?.button.getBoundingClientRect();
					if (hover?.button === document.activeElement && rect && rect.top >= bounds.top && rect.bottom <= bounds.bottom + 1) return;
					setHover(null);
				}}
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={endDrag}
				onPointerCancel={endDrag}
				onLostPointerCapture={endDrag}
			>
				{markers}
			</div>
			{previewItem && hover && <RailPreview id={tooltipId} item={previewItem} anchor={hover.button} title={itemTitle(previewItem, t)} />}
		</nav>, railHost,
	);
});

function RailPreview({ id, item, anchor, title }: { id: string; item: RailItem; anchor: HTMLElement; title: string }) {
	const ref = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const preview = ref.current;
		if (!preview) return;
		let frame = 0;
		const place = () => {
			frame = 0;
			const rect = anchor.getBoundingClientRect();
			const width = preview.offsetWidth, height = preview.offsetHeight;
			const x = Math.max(8, Math.min(rect.right + 12, window.innerWidth - width - 8));
			const y = Math.max(8, Math.min(rect.top + rect.height / 2 - height / 2, window.innerHeight - height - 8));
			preview.style.left = `${x}px`;
			preview.style.top = `${y}px`;
		};
		const schedule = () => { if (!frame) frame = requestAnimationFrame(place); };
		const observer = new ResizeObserver(schedule);
		observer.observe(preview);
		observer.observe(anchor);
		window.addEventListener('resize', schedule);
		document.addEventListener('scroll', schedule, true);
		place();
		return () => { observer.disconnect(); window.removeEventListener('resize', schedule); document.removeEventListener('scroll', schedule, true); if (frame) cancelAnimationFrame(frame); };
	}, [anchor]);
	return createPortal(<div ref={ref} id={id} className="pd-conv-rail-preview" role="tooltip" aria-label={title}>
		<div className="pd-conv-rail-preview-title">{title}</div>
		{item.preview ? <div className="pd-conv-rail-preview-body">{item.preview}</div> : null}
	</div>, document.body);
}

function itemTitle(item: RailItem, t: (key: string, params?: Record<string, string>) => string): string {
	return item.text ? item.text.split(/\r?\n/)[0]! : t('rail.noContent');
}
