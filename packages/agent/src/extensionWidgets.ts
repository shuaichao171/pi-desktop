import { stripVTControlCharacters } from 'node:util';
import { cloneTodoWidget, parseTodoWidget, type UiExtensionWidget } from '@pidesktop/shared';

const MAX_WIDGETS = 32;
const MAX_LINES = 100;
const MAX_TEXT_LENGTH = 16_384;

/** Bound third-party text before it crosses IPC. Never run terminal factories. */
export class ExtensionWidgets {
	private readonly widgets = new Map<string, UiExtensionWidget>();

	clear(): void { this.widgets.clear(); }

	snapshot(): UiExtensionWidget[] {
		return [...this.widgets.values()].map(widget => ({ ...widget, lines: [...widget.lines], ...(widget.todo ? { todo: cloneTodoWidget(widget.todo) } : {}) }));
	}

	set(key: string, content: unknown, placement?: string): boolean {
		if (typeof key !== 'string' || !key || key.length > 128) return false;
		if (content == null || Array.isArray(content) && content.length === 0) return this.widgets.delete(key);
		if (!Array.isArray(content)) return false;
		for (const line of content) if (typeof line !== 'string') return false;
		if (!this.widgets.has(key) && this.widgets.size >= MAX_WIDGETS) return false;
		const lines: string[] = [];
		let remaining = MAX_TEXT_LENGTH;
		let truncated = content.length > MAX_LINES;
		for (const line of content.slice(0, MAX_LINES) as string[]) {
			if (remaining <= 0) { truncated = true; break; }
			// Strip terminal escapes as well as non-printing C0/C1 controls. React
			// renders these strings as text; plugin HTML never becomes markup.
			const text = stripVTControlCharacters(line.slice(0, remaining))
				.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
			lines.push(text);
			truncated ||= line.length > remaining;
			remaining -= Math.min(line.length, remaining);
		}
		if (truncated) lines.push('…');
		const todo = truncated ? undefined : parseTodoWidget(lines);
		const widget: UiExtensionWidget = { key, lines, placement: placement === 'belowEditor' ? 'belowEditor' : 'aboveEditor', ...(todo ? { todo } : {}) };
		if (JSON.stringify(this.widgets.get(key)) === JSON.stringify(widget)) return false;
		this.widgets.set(key, widget);
		return true;
	}
}
