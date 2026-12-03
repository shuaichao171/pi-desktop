export type SidebarPeekView = 'chat' | 'automations' | 'plugins' | 'remote';

/** Brief hover intent delay when opening from closed so quick clicks/swipes never flash a peek pane. */
export const SIDEBAR_PEEK_OPEN_DELAY_MS = 120;
/** Grace period when leaving the rail or peek surface so crossing the gap never drops the pane. */
export const SIDEBAR_PEEK_CLOSE_DELAY_MS = 200;
/** Upper bound for crossing diagonally from a rail button to its floating pane. */
export const SIDEBAR_PEEK_TRANSIT_DELAY_MS = 1_000;

interface Point { x: number; y: number }
interface PeekBounds { left: number; right: number; top: number; bottom: number }

/** A small tolerance absorbs hand jitter, while movement away from the pane ends protection. */
export function isPointerInSidebarCorridor(origin: Point, previous: Point, current: Point, target: PeekBounds): boolean {
	if (target.right <= target.left || target.bottom <= target.top) return false;
	const direction = origin.x <= target.left ? 1 : origin.x >= target.right ? -1 : 0;
	if (!direction || (current.x - previous.x) * direction < -2) return false;
	const edge = direction === 1 ? target.left + 4 : target.right - 4;
	const start = origin.x - direction * 4;
	const progress = (current.x - start) / (edge - start);
	if (progress < 0 || progress > 1) return false;
	const top = origin.y + (target.top - 8 - origin.y) * progress;
	const bottom = origin.y + (target.bottom + 8 - origin.y) * progress;
	return current.y >= top - 4 && current.y <= bottom + 4;
}

export interface SidebarPeekTriggerInput {
	enabled: boolean;
	pointerType: string;
	view: SidebarPeekView;
	currentPeek: SidebarPeekView | null;
	suppressedView: SidebarPeekView | null;
}

export type SidebarPeekTriggerAction =
	| { kind: 'ignore' }
	| { kind: 'keep' }
	| { kind: 'open-now'; view: SidebarPeekView }
	| { kind: 'schedule-open'; view: SidebarPeekView };

/** Pure hover-intent transition when a pointer enters a left-rail view button. */
export function resolveSidebarPeekEnter(input: SidebarPeekTriggerInput): SidebarPeekTriggerAction {
	if (!input.enabled || input.pointerType === 'touch') return { kind: 'ignore' };
	if (input.suppressedView === input.view) return { kind: 'ignore' };
	if (input.currentPeek === input.view) return { kind: 'keep' };
	if (input.currentPeek !== null) return { kind: 'open-now', view: input.view };
	return { kind: 'schedule-open', view: input.view };
}

export interface SidebarPeekHoldState {
	pointerInRail: boolean;
	pointerInPeek: boolean;
	popoverOpen: boolean;
	modalOpen: boolean;
	dragging: boolean;
	editingInsidePeek: boolean;
}

/** Keeps the floating peek sidebar open while the user interacts with it or its overlays. */
export function shouldHoldSidebarPeekOpen(state: SidebarPeekHoldState): boolean {
	return state.pointerInRail || state.pointerInPeek || state.popoverOpen || state.modalOpen || state.dragging || state.editingInsidePeek;
}
