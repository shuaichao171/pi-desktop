import type { LoadedSessionEntry } from './loadedSessions';

export interface LoadedSessionSwitchState { entries: LoadedSessionEntry[]; index: number }
export type LoadedSessionSwitchAction = 1 | -1 | 'accept' | 'cancel';

/** A gesture snapshots the order; highlights never navigate. Only accept commits,
 * after checking the target is still loaded (it may have closed in the meantime). */
export function createLoadedSessionSwitcher(options: {
  entries(): LoadedSessionEntry[];
  currentPath(): string | null;
  blocked(): boolean;
  changed(state: LoadedSessionSwitchState | null): void;
  accept(entry: LoadedSessionEntry): void;
}) {
  let state: LoadedSessionSwitchState | null = null;
  const update = (value: LoadedSessionSwitchState | null) => { state = value; options.changed(value); };
  return {
    get state() { return state; },
    step(direction: 1 | -1): void {
      if (state) { update({ ...state, index: (state.index + direction + state.entries.length) % state.entries.length }); return; }
      if (options.blocked()) return;
      const entries = options.entries().map(entry => ({ ...entry }));
      if (!entries.length) return;
      const current = entries.findIndex(entry => entry.path === options.currentPath());
      if (entries.length === 1 && current === 0) return;
      update({ entries, index: current < 0 ? direction === 1 ? 0 : entries.length - 1 : (current + direction + entries.length) % entries.length });
    },
    pick(index: number): void { if (state && Number.isInteger(index) && index >= 0 && index < state.entries.length) update({ ...state, index }); },
    accept(): void {
      if (!state) return;
      const selected = state.entries[state.index]!;
      update(null);
      if (options.blocked()) return;
      const live = options.entries().find(entry => entry.path === selected.path && entry.cwd === selected.cwd);
      if (live) options.accept(live);
    },
    cancel(): void { if (state) update(null); },
  };
}
