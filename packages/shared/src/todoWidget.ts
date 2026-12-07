/**
 * Structured view of the `@99percentpeople/pi-todo` RPC widget.
 *
 * Outside the terminal the extension can only publish plain text through
 * `ctx.ui.setWidget`: a progress header plus a window of task lines
 * (`✓ done #1 ← #2`, `◐ active`, `○ pending`). The desktop parses exactly that
 * shape so the renderer can draw status icons, a progress bar and a collapse
 * control; any other content stays plain text.
 */

export type UiTodoStatus = 'pending' | 'in_progress' | 'completed';

export interface UiTodoItem {
	subject: string;
	status: UiTodoStatus;
	/** Plan-order display number; only tasks in the dependency graph carry one. */
	displayNumber?: number;
	/** Display numbers of the prerequisites, when the extension shows them. */
	dependencyNumbers?: number[];
}

export interface UiTodoWidget {
	done: number;
	total: number;
	/** The extension's optimistic-concurrency counter; a tooltip detail, not progress. */
	revision: number | null;
	/** Tasks outside the collapsed window that the extension did not publish. */
	hidden: number;
	items: UiTodoItem[];
}

// `Todo 1/3 completed · rev 2` / `Todo 1/4 completed · rev 2 · 1 more`
const HEADER = /^Todo (\d{1,3})\/(\d{1,3}) completed(?: · rev (\d+))?(?: · (\d{1,3}) more)?$/;
const GLYPHS: Record<string, UiTodoStatus> = { '✓': 'completed', '◐': 'in_progress', '○': 'pending' };
const TASK_LINE = /^([✓◐○]) (.+)$/;
// Trailing ` #2` and ` ← #1, #3`. Subjects may legitimately end in `#12`, so a
// number is only treated as a plan reference when it is a real one (numbering
// starts at 1) and fits inside the plan.
const SUFFIX = /^(.*?)(?: #([1-9]\d{0,2}))?(?: ← (#[1-9]\d{0,2}(?:, #[1-9]\d{0,2})*))?$/;

function parseNumbers(list: string | undefined): number[] | undefined {
	return list ? list.split(',').map(value => Number(value.trim().slice(1))) : undefined;
}

function parseTask(line: string, total: number): UiTodoItem | null {
	const match = TASK_LINE.exec(line);
	if (!match) return null;
	const status = GLYPHS[match[1]];
	if (!status) return null;
	const rest = match[2];
	const suffix = SUFFIX.exec(rest);
	if (!suffix) return null;
	const displayNumber = suffix[2] ? Number(suffix[2]) : undefined;
	const dependencyNumbers = parseNumbers(suffix[3]);
	// Every trailing number must fit the plan; otherwise the whole tail is subject text.
	const structured = (displayNumber === undefined || displayNumber <= total)
		&& (!dependencyNumbers || dependencyNumbers.every(number => number <= total));
	const subject = (structured ? suffix[1] : rest).trim();
	if (!subject) return null;
	return {
		subject,
		status,
		...(structured && displayNumber !== undefined ? { displayNumber } : {}),
		...(structured && dependencyNumbers?.length ? { dependencyNumbers } : {}),
	};
}

/** Returns undefined unless every line matches the pi-todo RPC layout. */
export function parseTodoWidget(lines: readonly string[]): UiTodoWidget | undefined {
	if (lines.length === 0) return undefined;
	const header = HEADER.exec(lines[0]);
	if (!header) return undefined;
	const done = Number(header[1]);
	const total = Number(header[2]);
	if (total < 1 || done > total) return undefined;
	const items: UiTodoItem[] = [];
	let completed = 0;
	for (const line of lines.slice(1)) {
		const item = parseTask(line, total);
		if (!item) return undefined;
		if (item.status === 'completed') completed += 1;
		items.push(item);
	}
	// The window is a slice of the plan, so it can never list more tasks or more finished ones than the header counts.
	if (items.length > total || completed > done) return undefined;
	const hidden = header[4] ? Number(header[4]) : total - items.length;
	return { done, total, revision: header[3] ? Number(header[3]) : null, hidden, items };
}

/** Detached copy for snapshots: renderers must never alias extension-owned state. */
export function cloneTodoWidget(todo: UiTodoWidget): UiTodoWidget {
	return { ...todo, items: todo.items.map(item => ({ ...item, ...(item.dependencyNumbers ? { dependencyNumbers: [...item.dependencyNumbers] } : {}) })) };
}
