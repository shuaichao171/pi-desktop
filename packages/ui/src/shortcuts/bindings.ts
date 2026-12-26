/**
 * Declarative shortcut registry (4.3). Handlers match events through
 * matchesShortcut() so user overrides apply everywhere at once, and the
 * settings page renders straight from this list.
 */
export type ShortcutScope = 'global' | 'composer' | 'transcript';

export interface ShortcutBinding {
	id: string;
	/** Default key spec, e.g. 'Ctrl+K'; empty means unassigned. Ctrl renders as ⌘ on macOS. */
	keys: string;
	/** i18n key for the human label. */
	labelKey: string;
	scope: ShortcutScope;
	/** Typing semantics (Enter family, Esc stop) stay fixed. */
	fixed?: boolean;
}

export const SHORTCUT_BINDINGS: readonly ShortcutBinding[] = [
	{ id: 'search', keys: 'Ctrl+K', labelKey: 'settings.shortcutSearch', scope: 'global' },
	{ id: 'commandPalette', keys: 'Ctrl+Shift+P', labelKey: 'settings.shortcutPalette', scope: 'global' },
	{ id: 'toggleSidebar', keys: 'Ctrl+B', labelKey: 'settings.shortcutSidebar', scope: 'global' },
	{ id: 'focusChats', keys: 'Ctrl+Alt+U', labelKey: 'sidebar.focusChats', scope: 'global' },
	{ id: 'newSession', keys: 'Ctrl+N', labelKey: 'sidebar.newSession', scope: 'global' },
	{ id: 'openProject', keys: 'Ctrl+O', labelKey: 'sidebar.openProject', scope: 'global' },
	{ id: 'toggleTerminal', keys: 'Ctrl+`', labelKey: 'settings.shortcutTerminal', scope: 'global' },
	{ id: 'historyBack', keys: 'Ctrl+[', labelKey: 'settings.shortcutHistoryBack', scope: 'global' },
	{ id: 'historyForward', keys: 'Ctrl+]', labelKey: 'settings.shortcutHistoryForward', scope: 'global' },
	{ id: 'nextLoadedSession', keys: 'Ctrl+Tab', labelKey: 'settings.shortcutNextLoaded', scope: 'global' },
	{ id: 'previousLoadedSession', keys: 'Ctrl+Shift+Tab', labelKey: 'settings.shortcutPreviousLoaded', scope: 'global' },
	{ id: 'findInTranscript', keys: 'Ctrl+F', labelKey: 'chat.find.label', scope: 'transcript' },
	{ id: 'previousTurn', keys: 'Alt+ArrowUp', labelKey: 'settings.shortcutPrevTurn', scope: 'transcript' },
	{ id: 'nextTurn', keys: 'Alt+ArrowDown', labelKey: 'settings.shortcutNextTurn', scope: 'transcript' },
	{ id: 'stopGeneration', keys: 'Escape', labelKey: 'settings.shortcutStop', scope: 'transcript', fixed: true },
	{ id: 'send', keys: 'Enter', labelKey: 'settings.shortcutSend', scope: 'composer', fixed: true },
	{ id: 'newline', keys: 'Shift+Enter', labelKey: 'settings.shortcutNewline', scope: 'composer', fixed: true },
	{ id: 'steer', keys: 'Ctrl+Enter', labelKey: 'settings.shortcutSteer', scope: 'composer', fixed: true },
];

export const SHORTCUT_STORAGE_KEY = 'pi-desktop.shortcuts.v1';

export interface ParsedKeys { ctrl: boolean; shift: boolean; alt: boolean; key: string }

const KEY_ALIASES: Record<string, string> = {
	'[': '[',
	']': ']',
	escape: 'Escape',
	enter: 'Enter',
	space: 'Space',
	spacebar: 'Space',
	arrowup: 'ArrowUp',
	arrowdown: 'ArrowDown',
	arrowleft: 'ArrowLeft',
	arrowright: 'ArrowRight',
};

/** Parses a 'Ctrl+Shift+X' spec; Ctrl means the primary modifier (Ctrl/⌘). */
export function parseKeys(spec: string): ParsedKeys | null {
	const parts = spec.trim().split('+').map((part) => part.trim());
	// The final two empty parts of "Ctrl++" represent one literal plus.
	if (parts.at(-1) === '' && parts.at(-2) === '') parts.splice(-2, 2, '+');
	const parsed: ParsedKeys = { ctrl: false, shift: false, alt: false, key: '' };
	for (const part of parts) {
		if (!part) return null;
		const lower = part.toLowerCase();
		if (lower === 'ctrl' || lower === 'cmd' || lower === 'meta') parsed.ctrl = true;
		else if (lower === 'shift') parsed.shift = true;
		else if (lower === 'alt') parsed.alt = true;
		else if (parsed.key) return null;
		else parsed.key = Object.hasOwn(KEY_ALIASES, lower) ? KEY_ALIASES[lower] : part;
	}
	if (!parsed.key) return null;
	return parsed;
}

type ShortcutEvent = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>
	& Partial<Pick<KeyboardEvent, 'code' | 'isComposing' | 'keyCode' | 'getModifierState' | 'target'>>;

function eventKey(event: ShortcutEvent): string {
	if (event.isComposing || event.keyCode === 229) return '';
	// AltGraph can appear as Ctrl+Alt during text entry. Keep navigation keys usable.
	if ((event.key.length === 1 || event.key === 'Dead') && event.getModifierState?.('AltGraph')) return '';
	if (['Control', 'Meta', 'Shift', 'Alt', 'AltGraph', 'Process', 'Unidentified'].includes(event.key)) return '';
	if (event.key === ' ') return 'Space';
	const lower = event.key.toLowerCase();
	if (Object.hasOwn(KEY_ALIASES, lower)) return KEY_ALIASES[lower];
	if (event.code === 'BracketLeft') return '[';
	if (event.code === 'BracketRight') return ']';
	if (event.code === 'Backquote') return '`';
	return event.key === 'Dead' ? '' : event.key;
}

export function shortcutParts({ ctrl, alt, shift, key }: ParsedKeys): string[] {
	return [ctrl && 'Ctrl', alt && 'Alt', shift && 'Shift', key].filter((part): part is string => Boolean(part));
}

const KEY_GLYPHS: Record<string, string> = { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc' };
const MAC_MODIFIERS: Record<string, string> = { Ctrl: '⌘', Alt: '⌥', Shift: '⇧' };

export function shortcutKeycaps(spec: string, isMac: boolean): string[] {
	const parsed = parseKeys(spec);
	if (!parsed) return [];
	return shortcutParts(parsed).map(part => {
		if (isMac && Object.hasOwn(MAC_MODIFIERS, part)) return MAC_MODIFIERS[part];
		return Object.hasOwn(KEY_GLYPHS, part) ? KEY_GLYPHS[part] : part;
	});
}

/** Record the same layout-dependent key that the window handlers will match. */
export function shortcutFromEvent(event: ShortcutEvent): string | null {
	const key = eventKey(event);
	if (!key) return null;
	const upper = key.toUpperCase();
	return shortcutParts({
		ctrl: event.ctrlKey || event.metaKey, alt: event.altKey, shift: event.shiftKey,
		key: upper.length === 1 ? upper : key,
	}).join('+');
}

export function matchesShortcut(event: ShortcutEvent, spec: string): boolean {
	const parsed = parseKeys(spec);
	if (!parsed) return false;
	const primary = event.ctrlKey || event.metaKey;
	if (parsed.ctrl !== primary) return false;
	if (parsed.shift !== event.shiftKey) return false;
	if (parsed.alt !== event.altKey) return false;
	// Single printable keys are valid shortcuts outside text editors.
	if (!primary && !event.altKey && event.key.length === 1
		&& (event.target as Element | null)?.closest?.('input, textarea, [contenteditable]:not([contenteditable="false"])')) return false;
	return eventKey(event).toLowerCase() === parsed.key.toLowerCase();
}

// Keep a failed write effective in this window until another window changes the stored value.
let sessionOnly: { previous: string | null | undefined; overrides: Record<string, string> } | undefined;

function readStoredShortcuts(): string | null | undefined {
	try { return localStorage.getItem(SHORTCUT_STORAGE_KEY); }
	catch { return undefined; }
}

export function readShortcutOverrides(): Record<string, string> {
	const raw = readStoredShortcuts();
	if (sessionOnly && (raw === undefined || raw === sessionOnly.previous)) return { ...sessionOnly.overrides };
	sessionOnly = undefined;
	if (!raw) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
		const overrides: Record<string, string> = {};
		for (const { id, fixed } of SHORTCUT_BINDINGS) {
			if (fixed) continue;
			const keys = (parsed as Record<string, unknown>)[id];
			if (typeof keys === 'string' && parseKeys(keys)) overrides[id] = keys;
		}
		return overrides;
	} catch {
		return {};
	}
}

export function writeShortcutOverrides(overrides: Record<string, string>): void {
	try {
		localStorage.setItem(SHORTCUT_STORAGE_KEY, JSON.stringify(overrides));
		sessionOnly = undefined;
	} catch {
		sessionOnly = { previous: readStoredShortcuts(), overrides: { ...overrides } };
	}
}

/** Effective keys for a binding id: the user override or the registry default. */
export function bindingKeysFor(id: string, overrides: Record<string, string> = readShortcutOverrides()): string {
	const binding = SHORTCUT_BINDINGS.find((entry) => entry.id === id);
	if (!binding) return '';
	return binding.fixed ? binding.keys : overrides[id] ?? binding.keys;
}
