import type { UiConversationRun, UiMessage, UiToolActivity } from './index.ts';
import type { RemoteWsPushEvent } from './remoteAccess.ts';

export const REMOTE_RECENT_HISTORY_LIMIT = 20;
export const REMOTE_RECENT_HISTORY_CHARS = 128 * 1024;

interface RemoteTimeline {
  readonly messages: UiMessage[];
  readonly activities: UiToolActivity[];
  readonly runs?: UiConversationRun[];
  readonly historyTotal?: number;
  readonly historyOffset?: number;
}

/**
 * A small, contiguous suffix of complete timeline entries. One oversized newest
 * entry and in-flight work are retained in full even when they exceed the target
 * budget. Earlier entries stay available through the existing history-page RPC.
 * Pinned in-flight entries do not move the suffix cursor or create paging holes.
 */
export function recentRemoteHistory<T extends RemoteTimeline>(timeline: T): T & { historyTotal: number; historyOffset: number } {
  const entries = [...timeline.messages, ...timeline.activities].sort((a, b) => a.order - b.order);
  const historyTotal = Math.max(timeline.historyTotal ?? entries.length, entries.length);
  const available = timeline.historyOffset === undefined ? entries.length : Math.min(entries.length, historyTotal - timeline.historyOffset);
  let count = 0;
  let chars = 0;
  for (let index = entries.length - 1; index >= entries.length - available && count < REMOTE_RECENT_HISTORY_LIMIT; index--) {
    const size = JSON.stringify(entries[index]).length + 1;
    if (count > 0 && chars + size > REMOTE_RECENT_HISTORY_CHARS) break;
    count++;
    chars += size;
  }
  const selected = new Set(entries.slice(entries.length - count));
  const messages = timeline.messages.filter(message => selected.has(message) || message.status === 'streaming');
  const activities = timeline.activities.filter(activity => selected.has(activity) || activity.status === 'running');
  const runIds = new Set([...messages, ...activities].map(entry => entry.runId).filter(Boolean));
  const lastRun = timeline.runs?.at(-1);
  const unassociatedRunId = lastRun && !entries.some(entry => entry.runId === lastRun.id) ? lastRun.id : undefined;
  return {
    ...timeline,
    messages,
    activities,
    ...(timeline.runs ? { runs: timeline.runs.filter(run => runIds.has(run.id) || run.status === 'running' || run.id === unassociatedRunId) } : {}),
    historyTotal,
    historyOffset: historyTotal - count,
  };
}

export function recentRemoteHistoryEvent(event: RemoteWsPushEvent): RemoteWsPushEvent {
  if (event.channel !== 'agent-event' || event.payload.event.type !== 'ready') return event;
  return { ...event, payload: { ...event.payload, event: recentRemoteHistory(event.payload.event) } };
}
