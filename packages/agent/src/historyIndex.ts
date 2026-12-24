import type { UiConversationRun, UiHistoryPage, UiMessage, UiToolActivity } from '@pidesktop/shared';

/** Projectors close over SDK entries. Large tool output and attachments are only
 * interpreted for the requested rows, even when call and result are far apart. */
export type HistoryRow =
	| { runId?: string; message: () => UiMessage }
	| { runId?: string; id: string; order: number; activity: () => UiToolActivity };

type IndexedRun = { order: number; run: UiConversationRun; anchored: boolean };

/** One branch between ready events. Older rows are lazy. The live suffix refers
 * to the same objects as the snapshot so streaming deltas and transient ids survive. */
export class HistoryIndex {
	private readonly rows: HistoryRow[];
	private readonly runs = new Map<string, IndexedRun>();
	private readonly running = new Set<string>();
	private lastRun?: IndexedRun;
	private readonly toolPositions = new Map<string, number>();

	constructor(rows: HistoryRow[] = [], runs: UiConversationRun[] = []) {
		this.rows = rows;
		for (const run of runs) this.setRun(run);
		for (const [position, row] of rows.entries()) {
			this.anchor(row.runId);
			if ('activity' in row) this.toolPositions.set(row.id, position);
		}
	}

	get total(): number { return this.rows.length; }

	setRun(run: UiConversationRun): void {
		const previous = this.runs.get(run.id);
		if (previous) previous.run = run;
		else {
			this.lastRun = { order: this.runs.size, run, anchored: false };
			this.runs.set(run.id, this.lastRun);
		}
		if (run.status === 'running') this.running.add(run.id);
		else this.running.delete(run.id);
	}

	private anchor(runId?: string): void {
		const indexed = runId && this.runs.get(runId);
		if (indexed) indexed.anchored = true;
	}

	appendMessage(message: UiMessage): void {
		this.rows.push({ runId: message.runId, message: () => message });
		this.anchor(message.runId);
	}

	/** A fresh call reusing an id moves to the tail. Return the removed row's
	 * page position, which can differ from its order after earlier replacements. */
	setActivity(activity: UiToolActivity): number | undefined {
		let position = this.toolPositions.get(activity.id) ?? this.rows.length;
		const previous = this.rows[position];
		let replacedPosition: number | undefined;
		if (previous && 'activity' in previous && previous.order !== activity.order) {
			replacedPosition = position;
			this.rows.splice(position, 1);
			for (let i = position; i < this.rows.length; i++) {
				const row = this.rows[i]!;
				if ('activity' in row) this.toolPositions.set(row.id, i);
			}
			position = this.rows.length;
		}
		this.toolPositions.set(activity.id, position);
		this.rows[position] = { runId: activity.runId, id: activity.id, order: activity.order, activity: () => activity };
		this.anchor(activity.runId);
		return replacedPosition;
	}

	/** Replace the just-rendered suffix with its live, attachment-budgeted objects. */
	bindLive(page: UiHistoryPage): void {
		this.rows.length = page.offset;
		let m = 0, a = 0;
		while (m < page.messages.length || a < page.activities.length) {
			const message = page.messages[m], activity = page.activities[a];
			if (message && (!activity || message.order < activity.order)) {
				this.appendMessage(message);
				m++;
			} else if (activity) {
				this.setActivity(activity);
				a++;
			}
		}
	}

	page(offset: number, limit: number): UiHistoryPage {
		const messages: UiMessage[] = [], activities: UiToolActivity[] = [];
		const selected = new Set(this.running);
		const end = Math.min(offset + limit, this.rows.length);
		for (let i = offset; i < end; i++) {
			const row = this.rows[i]!;
			if (row.runId) selected.add(row.runId);
			if ('message' in row) messages.push(row.message());
			else activities.push(row.activity());
		}
		if (end === this.rows.length && this.lastRun && !this.lastRun.anchored) selected.add(this.lastRun.run.id);
		const runs = [...selected].flatMap(id => this.runs.get(id) ?? [])
			.sort((a, b) => a.order - b.order)
			.map(({ run }) => ({ ...run }));
		return { offset, limit, total: this.rows.length, messages, activities, runs };
	}
}
