import {
	cloneElement,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
	type ButtonHTMLAttributes,
	type ReactElement,
	type ReactNode,
	type RefAttributes,
} from 'react';
import { createPortal } from 'react-dom';
import { placeTooltip, TOOLTIP_RAIL_SELECTOR } from '../tooltipPlacement';
import './hoverTooltip.css';

export interface HoverTooltipProps {
	children: ReactElement;
	title: ReactNode;
	description?: ReactNode;
	shortcut?: string;
	disabled?: boolean;
	align?: 'start' | 'center' | 'end';
	side?: 'top' | 'right';
	/** Interactive hints stay open while hovered; plain ones vanish as soon as the pointer leaves the trigger. */
	interactive?: boolean;
	/** Pointer hints wait this long before opening, so a quick swipe never loads content. Keyboard focus opens instantly. */
	openDelayMs?: number;
	/** Fires once each time the hint actually opens (lazy content trigger). */
	onOpen?: () => void;
	/** Optional surface style for richer hints, without changing placement or dismissal. */
	className?: string;
}

type TriggerProps = ButtonHTMLAttributes<HTMLButtonElement> & RefAttributes<HTMLButtonElement>;
type TooltipPosition = { left: number; top: number; side: 'top' | 'bottom' | 'right'; origin: string; zIndex: number };

const TOOLTIP_OPEN_EVENT = 'pd:hover-tooltip-open';
const CLOSE_DELAY = 180;
const interactivePopoverOpen = () => [...document.querySelectorAll<HTMLElement>('.pd-sidebar-popover, .pd-composer-config-popover, .pd-search-dialog')].some(element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden');

/** A layout-neutral hint for a native button, including aria-disabled buttons. */
export function HoverTooltip({ children, title, description, shortcut, disabled = false, align = 'center', side: preferredSide = 'top', interactive = false, openDelayMs = 0, onOpen, className }: HoverTooltipProps) {
	const trigger = children as ReactElement<TriggerProps>;
	const triggerRef = useRef<HTMLButtonElement | null>(null);
	const tooltipRef = useRef<HTMLDivElement | null>(null);
	const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pointerInTrigger = useRef(false);
	const pointerInTooltip = useRef(false);
	const selectionPointer = useRef<number | null>(null);
	const tooltipId = useId();
	const [open, setOpen] = useState(false);
	const [position, setPosition] = useState<TooltipPosition | null>(null);
	// An empty title would open a blank bubble (e.g. the workspace root, whose relative path is '').
	const visible = open && !disabled && Boolean(title || description);
	const originalRef = trigger.props.ref;

	const composedRef = useCallback((element: HTMLButtonElement | null) => {
		triggerRef.current = element;
		const cleanup = typeof originalRef === 'function' ? originalRef(element) : undefined;
		if (originalRef && typeof originalRef !== 'function') originalRef.current = element;
		return () => {
			triggerRef.current = null;
			if (typeof cleanup === 'function') cleanup();
			else if (typeof originalRef === 'function') originalRef(null);
			else if (originalRef) originalRef.current = null;
		};
	}, [originalRef]);

	const clearCloseTimer = useCallback(() => {
		if (closeTimer.current !== null) clearTimeout(closeTimer.current);
		closeTimer.current = null;
	}, []);

	const clearOpenTimer = useCallback(() => {
		if (openTimer.current !== null) clearTimeout(openTimer.current);
		openTimer.current = null;
	}, []);

	const close = useCallback(() => {
		clearCloseTimer();
		clearOpenTimer();
		selectionPointer.current = null;
		pointerInTrigger.current = false;
		pointerInTooltip.current = false;
		setOpen(false);
		setPosition(null);
	}, [clearCloseTimer, clearOpenTimer]);

	const hasSelectedText = useCallback(() => {
		const selection = window.getSelection();
		return Boolean(selection && !selection.isCollapsed && (tooltipRef.current?.contains(selection.anchorNode) || tooltipRef.current?.contains(selection.focusNode)));
	}, []);

	const leave = useCallback(() => {
		clearCloseTimer();
		if (selectionPointer.current !== null) return;
		// Keep the hint reachable across its gap. Selected text stays available for
		// copying even when the drag ends just outside the hint.
		closeTimer.current = setTimeout(() => {
			if (!pointerInTrigger.current && !pointerInTooltip.current && selectionPointer.current === null && !hasSelectedText()) close();
		}, CLOSE_DELAY);
	}, [clearCloseTimer, close, hasSelectedText]);

	const show = useCallback(() => {
		clearCloseTimer();
		if (disabled || interactivePopoverOpen()) return;
		// Match a shared tooltip provider: moving between controls never stacks hints.
		// A hint being drag-selected may veto replacement until selection finishes.
		if (!window.dispatchEvent(new CustomEvent(TOOLTIP_OPEN_EVENT, { detail: tooltipId, cancelable: true }))) return;
		setOpen(true);
	}, [clearCloseTimer, disabled, tooltipId]);

	// Delayed hints open only while the pointer is still around: leaving during the
	// delay cancels them, so swiping across rows never flashes or loads content.
	const scheduleShow = useCallback(() => {
		if (!(openDelayMs > 0)) { show(); return; }
		if (openTimer.current !== null || disabled || interactivePopoverOpen()) return;
		openTimer.current = setTimeout(() => {
			openTimer.current = null;
			if (!pointerInTrigger.current && !pointerInTooltip.current) return;
			show();
		}, openDelayMs);
	}, [show, disabled, openDelayMs]);

	useEffect(() => { if (visible) onOpen?.(); }, [visible]);

	useEffect(() => clearCloseTimer, [clearCloseTimer]);
	useEffect(() => clearOpenTimer, [clearOpenTimer]);
	useEffect(() => { if (disabled) close(); }, [disabled, close]);
	useEffect(() => {
		if (!visible) return;
		const observer = new MutationObserver(() => { if (interactivePopoverOpen()) close(); });
		observer.observe(document.body, { childList: true, subtree: true });
		return () => observer.disconnect();
	}, [visible, close]);

	useLayoutEffect(() => {
		if (!visible) return;
		const button = triggerRef.current;
		const hint = tooltipRef.current;
		if (!button || !hint) return;
		const place = () => {
			const rect = button.getBoundingClientRect();
			const viewport = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
			const railRight = preferredSide === 'right' ? button.closest<HTMLElement>(TOOLTIP_RAIL_SELECTOR)?.getBoundingClientRect().right : undefined;
			const input = { trigger: rect, viewport, side: preferredSide, align, railRight };
			if (preferredSide === 'right') {
				// Width depends on where the hint can start; settle it before measuring the wrapped height.
				const probe = placeTooltip({ ...input, hint: { width: 0, height: 0 } });
				// A sidebar hint must never fall back over the rows being browsed.
				if (!probe) { setPosition(null); return; }
				hint.style.setProperty('--pd-tooltip-available-width', `${probe.availableWidth}px`);
			} else hint.style.removeProperty('--pd-tooltip-available-width');
			const bounds = hint.getBoundingClientRect();
			const placement = placeTooltip({ ...input, hint: { width: bounds.width, height: bounds.height } });
			if (!placement) { setPosition(null); return; }
			const { left, top, side } = placement;
			// Hints inside a picker must sit above that picker; ordinary composer hints
			// retain their low layer so they cannot cover settings or search dialogs.
			// Base layer comes from the design tokens (--pd-z-tooltip); picker ancestors raise it.
			let zIndex = Number.parseInt(getComputedStyle(document.documentElement).getPropertyValue('--pd-z-tooltip'), 10) || 20;
			for (let ancestor: HTMLElement | null = button; ancestor; ancestor = ancestor.parentElement) {
				const layer = Number.parseInt(window.getComputedStyle(ancestor).zIndex, 10);
				if (Number.isFinite(layer)) zIndex = Math.max(zIndex, layer + 1);
			}
			const origin = side === 'right' ? 'left center' : side === 'top' ? 'center bottom' : 'center top';
			setPosition((current) => current?.left === left && current.top === top && current.side === side && current.origin === origin && current.zIndex === zIndex ? current : { left, top, side, origin, zIndex });
		};
		place();
		const observer = new ResizeObserver(place);
		observer.observe(button);
		observer.observe(hint);
		window.addEventListener('resize', place);
		window.addEventListener('scroll', place, true);
		const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
		const onOtherTooltip = (event: Event) => {
			if ((event as CustomEvent<string>).detail === tooltipId) return;
			if (selectionPointer.current !== null || hasSelectedText()) event.preventDefault();
			else close();
		};
		const onSelectionChange = () => {
			if (hasSelectedText()) clearCloseTimer();
			else if (!pointerInTrigger.current && !pointerInTooltip.current) leave();
		};
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target;
			if (target instanceof Node && (button.contains(target) || hint.contains(target))) return;
			close();
		};
		const onPointerUp = (event: PointerEvent) => {
			if (selectionPointer.current !== event.pointerId) return;
			selectionPointer.current = null;
			// A drag may cross other controls or capture events; check its actual endpoint.
			const target = document.elementFromPoint(event.clientX, event.clientY);
			pointerInTrigger.current = target !== null && button.contains(target);
			pointerInTooltip.current = target !== null && hint.contains(target);
			leave();
		};
		const onPointerCancel = (event: PointerEvent) => { if (selectionPointer.current === event.pointerId) close(); };
		window.addEventListener('keydown', onKeyDown);
		window.addEventListener(TOOLTIP_OPEN_EVENT, onOtherTooltip);
		window.addEventListener('pointerdown', onPointerDown, true);
		window.addEventListener('pointerup', onPointerUp, true);
		window.addEventListener('pointercancel', onPointerCancel, true);
		window.addEventListener('blur', close);
		document.addEventListener('selectionchange', onSelectionChange);
		return () => {
			observer.disconnect();
			window.removeEventListener('resize', place);
			window.removeEventListener('scroll', place, true);
			window.removeEventListener('keydown', onKeyDown);
			window.removeEventListener(TOOLTIP_OPEN_EVENT, onOtherTooltip);
			window.removeEventListener('pointerdown', onPointerDown, true);
			window.removeEventListener('pointerup', onPointerUp, true);
			window.removeEventListener('pointercancel', onPointerCancel, true);
			window.removeEventListener('blur', close);
			document.removeEventListener('selectionchange', onSelectionChange);
		};
	}, [visible, align, preferredSide, close, leave, clearCloseTimer, hasSelectedText, title, description, shortcut, tooltipId]);

	return <>
		{cloneElement(trigger, {
			ref: composedRef,
			// The custom tooltip replaces the browser's delayed native title bubble.
			title: undefined,
			'aria-describedby': [trigger.props['aria-describedby'], visible ? tooltipId : undefined].filter(Boolean).join(' ') || undefined,
			onPointerEnter: (event) => {
				trigger.props.onPointerEnter?.(event);
				if (!event.defaultPrevented && event.pointerType !== 'touch') {
					pointerInTrigger.current = true;
					scheduleShow();
				}
			},
			onPointerLeave: (event) => {
				trigger.props.onPointerLeave?.(event);
				pointerInTrigger.current = false;
				clearOpenTimer();
				// Plain hints vanish the moment the pointer leaves their trigger.
				if (interactive) leave();
				else close();
			},
			onPointerCancel: (event) => { trigger.props.onPointerCancel?.(event); close(); },
			onFocus: (event) => {
				trigger.props.onFocus?.(event);
				// Menus can restore focus after a mouse dismissal, with the pointer elsewhere.
				if (!event.defaultPrevented && event.currentTarget.matches(':focus-visible')) show();
			},
			onBlur: (event) => {
				trigger.props.onBlur?.(event);
				// Clicking selectable text blurs its trigger without moving focus to a field.
				if (event.relatedTarget && !tooltipRef.current?.contains(event.relatedTarget)) close();
				else if (!pointerInTooltip.current && selectionPointer.current === null) close();
			},
			onClick: (event) => { close(); trigger.props.onClick?.(event); },
			onKeyDown: (event) => { if (event.key === 'Escape') close(); trigger.props.onKeyDown?.(event); },
		})}
		{visible && typeof document !== 'undefined' && createPortal(
			<div
				ref={tooltipRef}
				id={tooltipId}
				role="tooltip"
				className={`pd-hover-tooltip${description != null ? ' has-description' : ''}${className ? ` ${className}` : ''}`}
				data-side={position?.side ?? preferredSide}
				style={{ left: position?.left ?? 0, top: position?.top ?? 0, zIndex: position?.zIndex, transformOrigin: position?.origin, visibility: position ? 'visible' : 'hidden', pointerEvents: interactive ? undefined : 'none' }}
				onPointerEnter={() => { pointerInTooltip.current = true; clearCloseTimer(); }}
				onPointerLeave={() => { pointerInTooltip.current = false; leave(); }}
				onFocus={(event) => event.stopPropagation()}
				onClick={(event) => event.stopPropagation()}
				onPointerDown={(event) => {
					// Portaled hints still belong to their picker. Do not let an owner's
					// document outside-click listener unmount selectable text mid-drag.
					event.stopPropagation();
					if (event.button !== 0) return;
					selectionPointer.current = event.pointerId;
					clearCloseTimer();
				}}
			>
				<div className="pd-hover-tooltip-heading">
					<span className="pd-hover-tooltip-title">{title}</span>
					{shortcut && <kbd className="pd-hover-tooltip-shortcut">{shortcut}</kbd>}
				</div>
				{description != null && <div className="pd-hover-tooltip-description">{description}</div>}
			</div>, document.body,
		)}
	</>;
}
