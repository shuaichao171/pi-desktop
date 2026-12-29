import type { AgentSnapshot, UiHistoryPage, UiInputQueueScope } from '@pidesktop/shared';
import { applyRemoteAgentEvent, historyOffsetAfterToolReplacement } from '@pidesktop/shared/remoteClient';

type RemoteEvent = Parameters<typeof applyRemoteAgentEvent>[1];
type FetchHistory = (params: { offset: number; limit: number }, signal: AbortSignal, scope: UiInputQueueScope) => Promise<UiHistoryPage>;

/** Coalesce streaming/idempotent events so a slow or failed resync never buffers unbounded chunks. */
function appendRefreshEvent(events: RemoteEvent[], envelope: RemoteEvent): void {
  const previous = events[events.length - 1];
  const nextEvent = envelope.event;
  if (previous) {
    const prevEvent = previous.event;
    if (prevEvent.type === 'assistant-delta' && nextEvent.type === 'assistant-delta' && prevEvent.id === nextEvent.id) {
      events[events.length - 1] = {
        sequence: envelope.sequence,
        event: { ...nextEvent, delta: prevEvent.delta + nextEvent.delta },
      };
      return;
    }
    if (prevEvent.type === 'assistant-thinking' && nextEvent.type === 'assistant-thinking' && prevEvent.id === nextEvent.id) {
      events[events.length - 1] = envelope;
      return;
    }
    if (
      prevEvent.type === nextEvent.type &&
      (nextEvent.type === 'context-usage' ||
        nextEvent.type === 'queue' ||
        nextEvent.type === 'file-changes' ||
        (nextEvent.type === 'subagent-fleet' && prevEvent.type === 'subagent-fleet' && prevEvent.sessionPath === nextEvent.sessionPath) ||
        (nextEvent.type === 'background-tasks' &&
          prevEvent.type === 'background-tasks' &&
          prevEvent.sessionPath === nextEvent.sessionPath &&
          prevEvent.sessionId === nextEvent.sessionId))
    ) {
      events[events.length - 1] = envelope;
      return;
    }
  }
  events.push(envelope);
}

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

function checkHistoryPage(total: number | undefined, page: UiHistoryPage, offset: number, limit: number): void {
  // Live appends can increase the total. A shorter timeline invalidates the
  // reader's cursor even when it still contains the full requested interval.
  if (page.offset !== offset || page.messages.length + page.activities.length !== limit
    || page.total < Math.max(offset + limit, total ?? 0)) {
    throw new RemoteHistoryChangedError();
  }
}

/** Current live rows win over an overlapping page (including running activities). */
export function mergeRemoteHistoryPage(current: AgentSnapshot, page: UiHistoryPage): AgentSnapshot {
  return mergeRemoteHistoryPages(current, [page]);
}

/** Pages arrive newest first. Merge oldest first so later rows win, then sort once. */
function mergeRemoteHistoryPages(current: AgentSnapshot, pages: UiHistoryPage[]): AgentSnapshot {
  if (!pages.length) return current;
  const messages = new Map<string, UiHistoryPage['messages'][number]>();
  const activities = new Map<string, UiHistoryPage['activities'][number]>();
  const runs = new Map<string, NonNullable<UiHistoryPage['runs']>[number]>();
  for (let i = pages.length - 1; i >= 0; i--) {
    const page = pages[i]!;
    for (const item of page.messages) messages.set(item.id, item);
    for (const item of page.activities) activities.set(item.id, item);
    for (const item of page.runs ?? []) runs.set(item.id, item);
  }
  for (const item of current.messages) messages.set(item.id, item);
  for (const item of current.activities) activities.set(item.id, item);
  for (const item of current.runs ?? []) runs.set(item.id, item);
  return {
    ...current,
    messages: [...messages.values()].sort((a, b) => a.order - b.order),
    activities: [...activities.values()].sort((a, b) => a.order - b.order),
    runs: [...runs.values()],
    historyTotal: Math.max(current.historyTotal ?? 0, pages[pages.length - 1]!.total),
    historyOffset: pages[pages.length - 1]!.offset,
  };
}

/** One explicit page at a time; hello/ready/navigation invalidate its branch. */
export class RemoteHistoryPager {
  private generation = 0;
  private pending: { controller: AbortController; promise: Promise<boolean> } | null = null;
  private refresh: { snapshot: AgentSnapshot; offset: number; events: RemoteEvent[] } | null = null;
  private readonly loading: (value: boolean) => void;
  private readonly refreshFailed: (value: boolean) => void;

  constructor(loading: (value: boolean) => void, refreshFailed: (value: boolean) => void = () => {}) {
    this.loading = loading;
    this.refreshFailed = refreshFailed;
  }

  invalidate(): void {
    this.refresh = null;
    this.interrupt();
  }

  private cancelPending(): void {
    this.generation++;
    this.pending?.controller.abort();
    this.pending = null;
  }

  /** Drop requests on a failed route while retaining any unfinished same-branch resync. */
  interrupt(): void {
    this.cancelPending();
    this.loading(false);
    this.refreshFailed(this.refresh !== null);
  }

  /** A same-sequence handoff resumes required refresh work, never an extra older page. */
  resumeRefresh(
    current: () => AgentSnapshot | null,
    fetch: FetchHistory,
    publish: (snapshot: AgentSnapshot) => void,
  ): Promise<boolean> {
    return this.refresh ? this.load(current, fetch, publish) : Promise.resolve(false);
  }

  applyEvent(
    current: () => AgentSnapshot | null,
    envelope: RemoteEvent,
    fetch: FetchHistory,
    publish: (snapshot: AgentSnapshot) => void,
  ): Promise<boolean> {
    const previous = current();
    const next = applyRemoteAgentEvent(previous, envelope);
    if (!next || next === previous) return Promise.resolve(false);
    const event = envelope.event;
    if (event.type !== 'ready' && event.type !== 'reset') {
      const refresh = this.refresh;
      let shifted = previous?.historyOffset !== next.historyOffset;
      if (refresh) {
        appendRefreshEvent(refresh.events, envelope);
        if (event.type === 'tool' && event.replacedPosition !== undefined) {
          // The refresh spans [reader cursor, ready cursor). A removal inside that
          // interval shifts only its end, one before it shifts both boundaries.
          const end = historyOffsetAfterToolReplacement(refresh.snapshot.historyOffset!, event.replacedPosition);
          shifted = end !== refresh.snapshot.historyOffset;
          if (shifted) {
            refresh.snapshot = { ...refresh.snapshot, historyOffset: end };
            refresh.offset = next.historyOffset!;
          }
        }
      }
      publish(next);
      if (shifted && this.pending) {
        // A page from the old index space cannot be distinguished by total or length.
        this.cancelPending();
        if (refresh || next.historyOffset) return this.load(current, fetch, publish);
        this.loading(false);
      }
      return Promise.resolve(false);
    }

    // Even a same-branch resync can renumber the timeline and replace live IDs.
    // An in-flight page therefore belongs to the old index space.
    this.invalidate();
    const normalized = normalizeRemoteHistory(next);
    const offset = previous ? normalizeRemoteHistory(previous).historyOffset! : 0;
    if (event.type === 'ready' && event.resync && previous && normalized.sessionId && sameSession(previous, next)
      && offset < normalized.historyOffset!) {
      this.refresh = { snapshot: normalized, offset, events: [] };
      // Keep the mounted rows (and the native reading anchor) until the entire
      // previously visible range is ready. Never briefly collapse to 20 rows.
      publish({ ...normalized, messages: previous.messages, activities: previous.activities,
        runs: previous.runs, historyTotal: previous.historyTotal, historyOffset: offset });
      return this.load(current, fetch, publish);
    }
    publish(normalized);
    return Promise.resolve(false);
  }

  load(
    current: () => AgentSnapshot | null,
    fetch: FetchHistory,
    publish: (snapshot: AgentSnapshot) => void,
  ): Promise<boolean> {
    if (this.pending) return this.pending.promise;
    const initial = current();
    const refresh = this.refresh;
    const before = (refresh?.snapshot ?? initial)?.historyOffset ?? 0;
    if (!initial?.sessionId || (!refresh && before <= 0)) return Promise.resolve(false);
    // The host can switch before the matching ready event reaches this phone.
    // Keep every page, including a multi-page resync, on the original transcript.
    const scope = { cwd: initial.cwd, sessionPath: initial.sessionPath, sessionId: initial.sessionId };
    const limit = Math.min(20, before);
    const offset = before - limit;
    const generation = this.generation;
    const controller = new AbortController();
    this.loading(true);
    const promise = Promise.resolve().then(async () => {
      if (generation !== this.generation) return false;
      try {
        if (refresh) {
          const pages: UiHistoryPage[] = [];
          let end = before;
          let total = refresh.snapshot.historyTotal;
          // Refresh only the range the reader already opened, never older pages.
          // A union with the live rows would retain temporary messages that the
          // host removed while persisting a long (e.g. tool-only ACP) turn.
          while (end > refresh.offset) {
            const limit = Math.min(20, end - refresh.offset);
            const offset = end - limit;
            const page = await fetch({ offset, limit }, controller.signal, scope);
            if (generation !== this.generation || !sameSession(initial, current())) return false;
            checkHistoryPage(total, page, offset, limit);
            pages.push(page);
            total = page.total;
            end = offset;
          }
          let restored = mergeRemoteHistoryPages(refresh.snapshot, pages);
          // Events continue to update the visible list while pages are fetched.
          // Replay them on the authoritative rows so a new turn cannot be lost.
          for (const event of refresh.events) restored = applyRemoteAgentEvent(restored, event)!;
          this.refresh = null;
          this.refreshFailed(false);
          // Tool replacements already adjusted the range above. Replaying their
          // content must not apply that cursor shift a second time.
          publish({ ...restored, historyOffset: refresh.offset });
          return true;
        }
        const page = await fetch({ offset, limit }, controller.signal, scope);
        if (generation !== this.generation) return false;
        const latest = current();
        if (!sameSession(initial, latest) || latest.historyOffset !== before) return false;
        checkHistoryPage(latest.historyTotal, page, offset, limit);
        publish(mergeRemoteHistoryPage(latest, page));
        return true;
      } catch (error) {
        if (generation !== this.generation || !sameSession(initial, current())) return false;
        if (refresh) this.refreshFailed(true);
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
