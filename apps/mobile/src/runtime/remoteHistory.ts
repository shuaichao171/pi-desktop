import type { AgentSnapshot, UiHistoryPage } from '@pidesktop/shared';

/** Pin the legacy count-based cursor before live messages can change the count. */
export function normalizeRemoteHistory(snapshot: AgentSnapshot): AgentSnapshot {
  const offset = snapshot.historyOffset;
  if (Number.isInteger(offset) && offset! >= 0) return snapshot;
  const count = snapshot.messages.length + snapshot.activities.length;
  return { ...snapshot, historyOffset: Math.max(0, (snapshot.historyTotal ?? count) - count) };
}

export class RemoteHistoryChangedError extends Error {
  constructor() { super('History changed; load it again'); }
}

function sameSession(first: AgentSnapshot, second: AgentSnapshot | null): second is AgentSnapshot {
  return second !== null && first.cwd === second.cwd && first.sessionId === second.sessionId && first.sessionPath === second.sessionPath;
}

/** Current live rows win over an overlapping page (including running activities). */
export function mergeRemoteHistoryPage(current: AgentSnapshot, page: UiHistoryPage): AgentSnapshot {
  const messages = new Map(page.messages.map((item) => [item.id, item]));
  const activities = new Map(page.activities.map((item) => [item.id, item]));
  const runs = new Map((page.runs ?? []).map((item) => [item.id, item]));
  for (const item of current.messages) messages.set(item.id, item);
  for (const item of current.activities) activities.set(item.id, item);
  for (const item of current.runs ?? []) runs.set(item.id, item);
  return {
    ...current,
    messages: [...messages.values()].sort((a, b) => a.order - b.order),
    activities: [...activities.values()].sort((a, b) => a.order - b.order),
    runs: [...runs.values()],
    historyTotal: Math.max(current.historyTotal ?? 0, page.total),
    historyOffset: page.offset,
  };
}

/** One explicit page at a time; hello/ready/navigation invalidate its branch. */
export class RemoteHistoryPager {
  private generation = 0;
  private pending: { controller: AbortController; promise: Promise<boolean> } | null = null;
  private readonly loading: (value: boolean) => void;

  constructor(loading: (value: boolean) => void) { this.loading = loading; }

  invalidate(): void {
    this.generation++;
    this.pending?.controller.abort();
    this.pending = null;
    this.loading(false);
  }

  load(
    current: () => AgentSnapshot | null,
    fetch: (params: { offset: number; limit: number }, signal: AbortSignal) => Promise<UiHistoryPage>,
    publish: (snapshot: AgentSnapshot) => void,
  ): Promise<boolean> {
    if (this.pending) return this.pending.promise;
    const initial = current();
    const before = initial?.historyOffset ?? 0;
    if (!initial?.sessionId || before <= 0) return Promise.resolve(false);
    const limit = Math.min(20, before);
    const offset = before - limit;
    const generation = this.generation;
    const controller = new AbortController();
    this.loading(true);
    const promise = Promise.resolve().then(async () => {
      if (generation !== this.generation) return false;
      try {
        const page = await fetch({ offset, limit }, controller.signal);
        if (generation !== this.generation) return false;
        const latest = current();
        if (!sameSession(initial, latest)) return false;
        if (page.offset !== offset || page.messages.length + page.activities.length !== limit || page.total < before) {
          throw new RemoteHistoryChangedError();
        }
        publish(mergeRemoteHistoryPage(latest, page));
        return true;
      } catch (error) {
        if (generation !== this.generation || !sameSession(initial, current())) return false;
        throw error;
      }
    }).finally(() => {
      if (generation !== this.generation) return;
      this.pending = null;
      this.loading(false);
    });
    this.pending = { controller, promise };
    return promise;
  }
}
