import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
	resolveSidebarPeekEnter,
	isPointerInSidebarCorridor,
	shouldHoldSidebarPeekOpen,
	SIDEBAR_PEEK_CLOSE_DELAY_MS,
	SIDEBAR_PEEK_OPEN_DELAY_MS,
	SIDEBAR_PEEK_TRANSIT_DELAY_MS,
	type SidebarPeekView,
} from '../sidebarPeek';

export interface SidebarPeekSurfaceProps {
	active: boolean;
	host?: HTMLElement | null;
	onPointerEnter(event: ReactPointerEvent<HTMLElement>): void;
	onPointerLeave(event: ReactPointerEvent<HTMLElement>): void;
}

const POPOVER_SELECTOR = '.pd-sidebar-popover, .pd-sidebar-submenu, .pd-session-menu';
const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"], dialog[open]';
const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable="true"]';
const PEEK_SELECTOR = '.pd-app-body :is(.pd-sidebar, .pd-automation-sidebar, .pd-plugins-nav, .pd-remote-sidebar).is-peeking';

function activePeekElement(): HTMLElement | null {
	return document.querySelector<HTMLElement>(PEEK_SELECTOR);
}

function isPopoverOpen(): boolean {
	return document.documentElement.classList.contains('pd-popover-open') || Boolean(document.querySelector(POPOVER_SELECTOR));
}

function isModalOpen(): boolean {
	return Boolean(document.querySelector(MODAL_SELECTOR));
}

function isDraggingSidebar(): boolean {
	return document.body.classList.contains('pd-sidebar-dragging');
}

function isEditingInsidePeek(): boolean {
	const active = document.activeElement;
	const peek = activePeekElement();
	return Boolean(active instanceof HTMLElement && peek?.contains(active) && active.matches(EDITABLE_SELECTOR));
}

function isProtectedTarget(target: Node | null): boolean {
	if (!(target instanceof Element)) return false;
	return Boolean(
		target.closest(PEEK_SELECTOR)
		|| target.closest('.pd-sidebar-peek-bridge')
		|| target.closest('.pd-activity-bar')
		|| target.closest(POPOVER_SELECTOR)
		|| target.closest('dialog, [role="dialog"]'),
	);
}

/**
 * Coordinates the floating hover-peek sidebar when the active page's sidebar is collapsed.
 * Hovering a left-rail view button reveals that view's sidebar as an elevated overlay;
 * moving onto another rail button switches immediately; clicking or moving away dismisses cleanly.
 */
export function useSidebarPeek(enabled: boolean) {
	const [peekView, setPeekView] = useState<SidebarPeekView | null>(null);
	const peekViewRef = useRef<SidebarPeekView | null>(null);
	const enabledRef = useRef(enabled);
	enabledRef.current = enabled;

	const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const transitCleanupRef = useRef<(() => void) | null>(null);
	const pointerInRailViewRef = useRef<SidebarPeekView | null>(null);
	const pointerInPeekRef = useRef(false);
	const suppressedViewRef = useRef<SidebarPeekView | null>(null);

	const setPeek = useCallback((next: SidebarPeekView | null) => {
		peekViewRef.current = next;
		setPeekView(next);
	}, []);

	const clearOpenTimer = useCallback(() => {
		if (openTimerRef.current !== null) clearTimeout(openTimerRef.current);
		openTimerRef.current = null;
	}, []);

	const clearCloseTimer = useCallback(() => {
		if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current);
		closeTimerRef.current = null;
		transitCleanupRef.current?.();
		transitCleanupRef.current = null;
	}, []);

	const shouldHoldOpen = useCallback(() => shouldHoldSidebarPeekOpen({
		pointerInRail: pointerInRailViewRef.current !== null,
		pointerInPeek: pointerInPeekRef.current || Boolean(activePeekElement()?.matches(':hover')),
		popoverOpen: isPopoverOpen(),
		modalOpen: isModalOpen(),
		dragging: isDraggingSidebar(),
		editingInsidePeek: isEditingInsidePeek(),
	}), []);

	const closePeek = useCallback(() => {
		clearOpenTimer();
		clearCloseTimer();
		pointerInPeekRef.current = false;
		setPeek(null);
	}, [clearCloseTimer, clearOpenTimer, setPeek]);

	const scheduleClose = useCallback((delay = SIDEBAR_PEEK_CLOSE_DELAY_MS) => {
		clearCloseTimer();
		if (peekViewRef.current === null) return;
		closeTimerRef.current = setTimeout(() => {
			clearCloseTimer();
			if (!shouldHoldOpen()) setPeek(null);
		}, delay);
	}, [clearCloseTimer, setPeek, shouldHoldOpen]);

	useEffect(() => {
		if (enabled) return;
		clearOpenTimer();
		clearCloseTimer();
		pointerInRailViewRef.current = null;
		pointerInPeekRef.current = false;
		suppressedViewRef.current = null;
		setPeek(null);
	}, [enabled, clearCloseTimer, clearOpenTimer, setPeek]);

	useEffect(() => () => {
		clearOpenTimer();
		clearCloseTimer();
	}, [clearCloseTimer, clearOpenTimer]);

	const onRailPointerEnter = useCallback((view: SidebarPeekView, pointerType: string) => {
		if (suppressedViewRef.current && suppressedViewRef.current !== view) suppressedViewRef.current = null;
		if (pointerType !== 'touch') pointerInRailViewRef.current = view;
		const action = resolveSidebarPeekEnter({
			enabled: enabledRef.current,
			pointerType,
			view,
			currentPeek: peekViewRef.current,
			suppressedView: suppressedViewRef.current,
		});
		if (action.kind === 'ignore') return;
		clearCloseTimer();
		clearOpenTimer();
		if (action.kind === 'open-now') {
			setPeek(action.view);
			return;
		}
		if (action.kind === 'schedule-open') {
			openTimerRef.current = setTimeout(() => {
				openTimerRef.current = null;
				if (!enabledRef.current || pointerInRailViewRef.current !== action.view || suppressedViewRef.current === action.view) return;
				setPeek(action.view);
			}, SIDEBAR_PEEK_OPEN_DELAY_MS);
		}
	}, [clearCloseTimer, clearOpenTimer, setPeek]);

	const onRailPointerLeave = useCallback((view: SidebarPeekView, event: ReactPointerEvent<HTMLElement>) => {
		if (suppressedViewRef.current === view) suppressedViewRef.current = null;
		if (pointerInRailViewRef.current === view) pointerInRailViewRef.current = null;
		clearOpenTimer();
		if (peekViewRef.current !== null) scheduleClose();
		const target = activePeekElement();
		if (!target || event.pointerType === 'touch') return;
		const origin = { x: event.clientX, y: event.clientY };
		let previous = origin;
		if (!isPointerInSidebarCorridor(origin, previous, origin, target.getBoundingClientRect())) return;
		scheduleClose(SIDEBAR_PEEK_TRANSIT_DELAY_MS);
		const onMove = (next: PointerEvent) => {
			if (next.pointerType === 'touch') return;
			const current = { x: next.clientX, y: next.clientY };
			if (!target.isConnected || !isPointerInSidebarCorridor(origin, previous, current, target.getBoundingClientRect())) scheduleClose();
			previous = current;
		};
		document.addEventListener('pointermove', onMove);
		transitCleanupRef.current = () => document.removeEventListener('pointermove', onMove);
	}, [clearOpenTimer, scheduleClose]);

	const onRailPointerDown = useCallback((view: SidebarPeekView) => {
		clearOpenTimer();
		if (pointerInRailViewRef.current === view) suppressedViewRef.current = view;
	}, [clearOpenTimer]);

	const onRailActivate = useCallback((view: SidebarPeekView) => {
		clearOpenTimer();
		clearCloseTimer();
		if (pointerInRailViewRef.current === view) suppressedViewRef.current = view;
		pointerInPeekRef.current = false;
		setPeek(null);
	}, [clearCloseTimer, clearOpenTimer, setPeek]);

	const onSurfacePointerEnter = useCallback((event: ReactPointerEvent<HTMLElement>) => {
		if (event.pointerType === 'touch') return;
		pointerInPeekRef.current = true;
		clearCloseTimer();
	}, [clearCloseTimer]);

	const onSurfacePointerLeave = useCallback((event: ReactPointerEvent<HTMLElement>) => {
		if (event.pointerType === 'touch') return;
		pointerInPeekRef.current = false;
		scheduleClose();
	}, [scheduleClose]);

	// Register before a peek opens so leaving the window also cancels pending hover intent.
	useEffect(() => {
		if (!enabled) return;
		const onDocumentLeave = () => {
			clearOpenTimer();
			pointerInRailViewRef.current = null;
			pointerInPeekRef.current = false;
			scheduleClose();
		};
		const onWindowBlur = () => {
			clearOpenTimer();
			pointerInRailViewRef.current = null;
			pointerInPeekRef.current = false;
			if (!shouldHoldOpen()) closePeek();
		};
		document.documentElement.addEventListener('pointerleave', onDocumentLeave);
		window.addEventListener('blur', onWindowBlur);
		return () => {
			document.documentElement.removeEventListener('pointerleave', onDocumentLeave);
			window.removeEventListener('blur', onWindowBlur);
		};
	}, [enabled, clearOpenTimer, closePeek, scheduleClose, shouldHoldOpen]);

	useEffect(() => {
		if (peekView === null) return;
		const onPointerDown = (event: PointerEvent) => {
			if (isProtectedTarget(event.target as Node | null)) return;
			closePeek();
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || event.defaultPrevented) return;
			if (isPopoverOpen() || isModalOpen() || isEditingInsidePeek()) return;
			event.preventDefault();
			closePeek();
		};
		const observer = new MutationObserver(() => {
			if (!pointerInRailViewRef.current && !pointerInPeekRef.current && !shouldHoldOpen() && closeTimerRef.current === null) scheduleClose();
		});
		const observePeek = () => {
			const peek = activePeekElement();
			// Removing an inline editor can leave focus on the body without a focusin event.
			if (peek) observer.observe(peek, { childList: true, subtree: true });
		};
		const onFocusIn = (event: FocusEvent) => {
			// Lazy page previews may mount after this effect first runs.
			observePeek();
			if (isProtectedTarget(event.target as Node | null)) return;
			if (!pointerInRailViewRef.current && !pointerInPeekRef.current) scheduleClose();
		};
		const onInteractionEnd = () => {
			if (!pointerInRailViewRef.current && !pointerInPeekRef.current) scheduleClose();
		};
		observePeek();
		observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
		observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
		document.addEventListener('pointerdown', onPointerDown, true);
		window.addEventListener('keydown', onKeyDown);
		document.addEventListener('focusin', onFocusIn);
		document.addEventListener('focusout', onInteractionEnd);
		document.addEventListener('close', onInteractionEnd, true);
		return () => {
			observer.disconnect();
			document.removeEventListener('pointerdown', onPointerDown, true);
			window.removeEventListener('keydown', onKeyDown);
			document.removeEventListener('focusin', onFocusIn);
			document.removeEventListener('focusout', onInteractionEnd);
			document.removeEventListener('close', onInteractionEnd, true);
		};
	}, [peekView, closePeek, scheduleClose, shouldHoldOpen]);

	const surfaceFor = useCallback((view: SidebarPeekView, host?: HTMLElement | null): SidebarPeekSurfaceProps => ({
		active: peekView === view,
		host,
		onPointerEnter: onSurfacePointerEnter,
		onPointerLeave: onSurfacePointerLeave,
	}), [peekView, onSurfacePointerEnter, onSurfacePointerLeave]);

	return {
		peekView,
		closePeek,
		onRailPointerEnter,
		onRailPointerLeave,
		onRailPointerDown,
		onRailActivate,
		onBridgePointerEnter: onSurfacePointerEnter,
		onBridgePointerLeave: onSurfacePointerLeave,
		surfaceFor,
	};
}
