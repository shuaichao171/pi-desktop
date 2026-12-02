import type { UiMessage, UiToolActivity } from '@pidesktop/shared';

export type TimelineRow =
  | { readonly key: string; readonly kind: 'message'; readonly order: number; readonly message: UiMessage }
  | { readonly key: string; readonly kind: 'tool'; readonly order: number; readonly activity: UiToolActivity }
  | { readonly key: string; readonly kind: 'tools'; readonly order: number; readonly activities: UiToolActivity[] }
  | { readonly key: string; readonly kind: 'notices'; readonly order: number; readonly messages: UiMessage[] };

function completedSuccessfully(activity: UiToolActivity): boolean {
  return activity.status === 'done' && (activity.exitCode == null || activity.exitCode === 0);
}

/** Fold adjacent successful work within one run; legacy entries without a run ID stay together. */
export function chatTimeline(messages: readonly UiMessage[], activities: readonly UiToolActivity[]): TimelineRow[] {
  const rows: TimelineRow[] = [
    ...messages.map((message) => ({ key: `m:${message.id}`, kind: 'message' as const, order: message.order, message })),
    ...activities.map((activity) => ({ key: `t:${activity.id}`, kind: 'tool' as const, order: activity.order, activity })),
  ].sort((a, b) => a.order - b.order);
  const folded: TimelineRow[] = [];
  for (const row of rows) {
    const previous = folded[folded.length - 1];
    if (row.kind === 'message' && row.message.role === 'system') {
      if (previous?.kind === 'notices') previous.messages.push(row.message);
      else folded.push({ key: `n:${row.message.id}`, kind: 'notices', order: row.order, messages: [row.message] });
    } else if (row.kind === 'tool' && completedSuccessfully(row.activity) && previous?.kind === 'tools' && previous.activities[0].runId === row.activity.runId) {
      previous.activities.push(row.activity);
    } else if (row.kind === 'tool' && completedSuccessfully(row.activity) && previous?.kind === 'tool' && completedSuccessfully(previous.activity) && previous.activity.runId === row.activity.runId) {
      folded[folded.length - 1] = { key: previous.key, kind: 'tools', order: previous.order, activities: [previous.activity, row.activity] };
    } else {
      folded.push(row);
    }
  }
  return folded.reverse();
}
