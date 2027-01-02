import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { contextMenuPosition, type ContextMenuPoint } from '../contextMenuPosition';

// Popovers mark the <html> element so drag regions (frameless title areas)
// can stop swallowing mouse events while a menu is open — otherwise clicks
// on the header never reach the outside-press handler that closes it.
let openPopoverCount = 0;

/** A measured, keyboard-accessible menu shared by the sidebar controls. */
export function SidebarPopover({ id, anchor, trigger = anchor, point, label, dialog = false, placement = 'bottom', align = 'end', container, autoFocus = true, className, children, onClose }: {
	id?: string;
	anchor: HTMLElement; trigger?: HTMLElement; point?: ContextMenuPoint; label: string; dialog?: boolean; placement?: 'bottom' | 'top';
	/** A pane-local surface uses CSS positioning so it follows splitters without remeasuring the viewport. */
	container?: HTMLElement | null;
	autoFocus?: boolean;
	/** Which anchor edge the menu lines up with: sidebar menus hang from the right, composer menus from the left. */
	align?: 'start' | 'end'; className?: string; children: ReactNode; onClose(): void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const closeRef = useRef(onClose);
	closeRef.current = onClose;

	useEffect(() => {
		openPopoverCount += 1;
		document.documentElement.classList.add('pd-popover-open');
		return () => {
			openPopoverCount -= 1;
			if (openPopoverCount === 0) document.documentElement.classList.remove('pd-popover-open');
		};
	}, []);
	const [position, setPosition] = useState<{ top: number; left: number; origin: string } | null>(null);
	useLayoutEffect(() => {
		const menu = ref.current;
		if (!menu || container) return;
		const place = () => {
			const rect = anchor.getBoundingClientRect();
			// Measure layout dimensions rather than the transform-scaled bounding rect
			// so the entrance scale animation never underestimates height and overlaps the trigger.
			const box = { width: menu.offsetWidth, height: menu.offsetHeight };
			const gap = 8;
			const next = point ? contextMenuPosition(point, box, { width: window.innerWidth, height: window.innerHeight }) : {
				left: Math.max(8, Math.min(align === 'start' ? rect.left : rect.right - box.width, window.innerWidth - box.width - 8)),
				top: placement === 'top'
					? Math.max(8, Math.min(rect.top - box.height - gap, window.innerHeight - box.height - 8))
					: Math.max(8, Math.min(rect.bottom + gap, window.innerHeight - box.height - 8)),
			};
			const origin = point
				? `${next.left >= point.x - 1 ? 'left' : 'right'} ${next.top >= point.y - 1 ? 'top' : 'bottom'}`
				: `${align === 'start' ? 'left' : 'right'} ${placement === 'top' ? 'bottom' : 'top'}`;
			setPosition((old) => old?.top === next.top && old.left === next.left && old.origin === origin ? old : { ...next, origin });
		};
		place();
		const observer = new ResizeObserver(place);
		observer.observe(menu);
		observer.observe(anchor);
		window.addEventListener('resize', place);
		return () => { observer.disconnect(); window.removeEventListener('resize', place); };
	}, [anchor, placement, align, point?.x, point?.y, container]);
	const positioned = Boolean(container) || position !== null;
	useLayoutEffect(() => {
		if (positioned && autoFocus) ref.current?.querySelector<HTMLElement>('input, button:not(:disabled)')?.focus();
	}, [positioned, autoFocus, anchor, trigger, point?.x, point?.y]);
	useEffect(() => {
		if (autoFocus) return;
		// A card that appeared without taking focus still responds to Escape.
		const escape = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || document.querySelector('.pd-sidebar-submenu')) return;
			event.preventDefault();
			closeRef.current();
		};
		document.addEventListener('keydown', escape);
		return () => document.removeEventListener('keydown', escape);
	}, [autoFocus]);
	useEffect(() => {
		const outside = (event: Event) => {
			const target = event.target as Node;
			// A context menu may be positioned against an entire row. Only its
			// actual toggle button is exempt from outside dismissal.
			// A flyout submenu is portaled outside this menu but still belongs to it.
			const inSubmenu = target instanceof Element && Boolean(target.closest('.pd-sidebar-submenu'));
			if (!ref.current?.contains(target) && !trigger.contains(target) && !inSubmenu) closeRef.current();
		};
		document.addEventListener('pointerdown', outside, true);
		document.addEventListener('focusin', outside);
		return () => {
			document.removeEventListener('pointerdown', outside, true);
			document.removeEventListener('focusin', outside);
			if (autoFocus) queueMicrotask(() => {
				// Keep a newly mounted editor's focus; otherwise restore keyboard
				// navigation after an action unmounts this portal.
				if (document.activeElement !== document.body) return;
				const available = (element: HTMLElement) => !element.closest('[inert]') && element.getClientRects().length > 0;
				if (trigger.isConnected && available(trigger)) { trigger.focus(); return; }
				[...document.querySelectorAll<HTMLButtonElement>('.pd-sidebar-mode [aria-selected="true"], .pd-new-session, .pd-activity-sessions')].find(available)?.focus();
			});
		};
	}, [trigger, autoFocus]);
	return createPortal(<div id={id} ref={ref} className={`pd-sidebar-popover${dialog ? ' is-form' : ''}${className ? ` ${className}` : ''}`} role={dialog ? 'dialog' : 'menu'} aria-label={label}
		style={container ? undefined : { top: position?.top, left: position?.left, transformOrigin: position?.origin, visibility: positioned ? 'visible' : 'hidden' }} onKeyDown={(event) => {
			if (event.nativeEvent.isComposing) return;
			if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); trigger.focus(); return; }
			if (dialog || event.target instanceof Element && event.target.closest('.pd-sidebar-submenu')) return;
			// Single-key accelerators shown beside menu rows (data-shortcut), e.g. P = pin.
			if (!event.ctrlKey && !event.metaKey && !event.altKey && (event.key.length === 1 || event.key === 'Delete')) {
				const key = event.key.toUpperCase();
				const target = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button[data-shortcut]:not(:disabled)') ?? [])].find((button) => button.dataset.shortcut?.toUpperCase() === key);
				if (target) { event.preventDefault(); target.click(); return; }
			}
			if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
			event.preventDefault();
			const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
			const index = items.indexOf(document.activeElement as HTMLButtonElement);
			const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
			items[next]?.focus();
		}}>{children}</div>, container ?? document.body);
}
