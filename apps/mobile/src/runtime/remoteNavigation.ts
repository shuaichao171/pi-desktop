import type { UiAgentStatus, UiModelSummary } from '@pidesktop/shared';
import type { RemoteConnectionClient } from '@pidesktop/shared/remoteClient';

/** Navigation should become usable even while model/provider discovery is slow. */
export async function loadRemoteNavigationData(
  client: Pick<RemoteConnectionClient, 'call'>,
  publish: {
    workspaces(value: string[]): void;
    conversationWorkspaces(value: string[]): void;
    models(value: UiModelSummary[]): void;
    agents(value: UiAgentStatus[]): void;
  },
  isCurrent: () => boolean,
): Promise<void> {
  const load = async <T,>(request: Promise<T>, update: (value: T) => void) => {
    try {
      const value = await request;
      if (isCurrent()) update(value);
    } catch { /* Keep the last successful value; a later refresh retries it. */ }
  };
  const workspaces = load(client.call('agent.listWorkspaces'), publish.workspaces);
  const conversations = load(client.call('agent.listConversationWorkspaces'), publish.conversationWorkspaces);
  void load(client.call('agent.listModels'), publish.models);
  void load(client.call('agent.listAgents'), publish.agents);
  await Promise.all([workspaces, conversations]);
}

export interface SessionListResult<T> {
  readonly cwd: string;
  readonly key: string;
  readonly generation: number;
  readonly version: number;
  readonly list: T;
}

interface PendingSessionList<T> {
  dirty: boolean;
  promise: Promise<SessionListResult<T>>;
}

/** Shares list requests across hello, screen mounting, and change events. */
export class RemoteSessionListRequests<T> {
  private generation = 0;
  private readonly pending = new Map<string, PendingSessionList<T>>();
  private readonly versions = new Map<string, number>();
  private readonly completed = new Map<string, number>();
  private readonly loaded = new Set<string>();
  private readonly keyOf: (cwd: string) => string;
  private readonly onRefresh: (result: SessionListResult<T>) => void;

  constructor(keyOf: (cwd: string) => string, onRefresh: (result: SessionListResult<T>) => void = () => {}) {
    this.keyOf = keyOf;
    this.onRefresh = onRefresh;
  }

  clear(): void {
    this.generation += 1;
    this.pending.clear();
    this.versions.clear();
    this.completed.clear();
    this.loaded.clear();
  }

  hasLoaded(cwd: string): boolean { return this.loaded.has(this.keyOf(cwd)); }

  /** A confirmed change supersedes both in-flight lists and delayed batch updates. */
  invalidate(cwd: string): void {
    const key = this.keyOf(cwd);
    this.loaded.delete(key);
    this.completed.delete(key);
    const pending = this.pending.get(key);
    if (pending) {
      this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
      pending.dirty = true;
    }
  }

  isCurrent(result: SessionListResult<T>): boolean {
    return result.generation === this.generation && this.completed.get(result.key) === result.version;
  }

  load(cwd: string, fetch: () => Promise<T>, changed = false): Promise<SessionListResult<T>> {
    const key = this.keyOf(cwd);
    const existing = this.pending.get(key);
    if (existing) {
      // A notification arriving during a list can describe a change made after
      // that list started. Coalesce notifications into one follow-up fetch.
      if (changed) existing.dirty = true;
      return existing.promise;
    }
    const generation = this.generation;
    const version = (this.versions.get(key) ?? 0) + 1;
    this.versions.set(key, version);
    this.loaded.delete(key);
    const entry: PendingSessionList<T> = { dirty: false, promise: null! };
    entry.promise = Promise.resolve().then(async () => {
      // The same client may already be attached to a different host.
      if (generation !== this.generation) throw new Error('Connection changed');
      const list = await fetch();
      if (generation !== this.generation) throw new Error('Connection changed');
      if (this.versions.get(key) === version) {
        this.completed.set(key, version);
        this.loaded.add(key);
      }
      return { cwd, key, generation, version, list };
    }).finally(() => {
      if (this.pending.get(key) !== entry) return;
      this.pending.delete(key);
      if (entry.dirty && generation === this.generation) {
        // Publish every completed list, even when changes keep arriving. A
        // single next request catches up without waiting for a quiet period.
        void this.load(cwd, fetch).then((result) => {
          if (this.isCurrent(result)) this.onRefresh(result);
        }).catch(() => {});
      }
    });
    this.pending.set(key, entry);
    return entry.promise;
  }
}
