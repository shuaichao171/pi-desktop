import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import type { SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent';
import type { UiConversationRun, UiMessage, UiRunGeneration, UiToolActivity } from '@pidesktop/shared';

export const CONVERSATION_RUN_ENTRY = 'pi-desktop:conversation-run-v1';
type Outcome = Exclude<UiConversationRun['status'], 'running'>;

export function isConversationRunEntry(entry: SessionEntry): boolean { return entry.type === 'custom' && entry.customType === CONVERSATION_RUN_ENTRY; }

export function storedRun(entry: SessionEntry): UiConversationRun | undefined {
  if (!isConversationRunEntry(entry) || entry.type !== 'custom') return;
  const data = entry.data as { version?: unknown; run?: UiConversationRun } | undefined, run = data?.run;
  if (data?.version !== 1 || !run || typeof run.id !== 'string' || !/^[\w-]{1,100}$/.test(run.id) ||
    !Number.isFinite(run.startedAt) || run.startedAt < 0 || !['running', 'completed', 'cancelled', 'failed', 'interrupted'].includes(run.status) ||
    run.finishedAt !== null && (!Number.isFinite(run.finishedAt) || run.finishedAt < run.startedAt) ||
    run.status === 'running' && run.finishedAt !== null) return;
  const generation = readGeneration(run.generation);
  return { id: run.id, startedAt: run.startedAt, finishedAt: run.finishedAt, status: run.status, ...(generation && { generation }) };
}

function readGeneration(value?: UiRunGeneration): UiRunGeneration | undefined {
  if (!value) return;
  const { samples, firstTokenTotalMs, decodeMs, decodedTokens } = value;
  if (Number.isSafeInteger(samples) && samples > 0 && Number.isFinite(firstTokenTotalMs) && firstTokenTotalMs >= 0
    && Number.isFinite(decodeMs) && decodeMs > 0 && Number.isSafeInteger(decodedTokens) && decodedTokens > 0) {
    return { samples, firstTokenTotalMs, decodeMs, decodedTokens };
  }
}

/** Old Codex ACP adapters recorded background child notifications as generic
 * tool calls. Only a complete run containing exclusively those empty receipts
 * is synthetic; keep errors, actual output, prompts and interrupted branches. */
function onlyCodexCompletionReceipts(entries: SessionEntry[], start: number, end: number, before?: SessionEntry): boolean {
  if (start >= end || (end - start) % 2 !== 0) return false;
  // ACP could persist a user input immediately before its run-start record.
  const preceding = start === 1 ? before : entries[start - 2];
  if (preceding?.type === 'message' && preceding.message.role === 'user') return false;
  for (let i = start; i < end; i += 2) {
    const call = entries[i]!, result = entries[i + 1]!;
    if (call.type !== 'message' || result.type !== 'message') return false;
    const request = call.message, receipt = result.message;
    if (request.role !== 'assistant' || request.provider !== 'acp:codex' || request.api !== 'acp'
      || request.stopReason !== 'toolUse' || request.content.length !== 1) return false;
    const part = request.content[0]!;
    if (part.type !== 'toolCall' || part.name !== 'tool' || !part.id.startsWith('subagent-completed-')
      || typeof part.arguments?.prompt !== 'string' || !part.arguments.prompt.startsWith('Complete subagent ')) return false;
    if (receipt.role !== 'toolResult' || receipt.toolName !== 'tool' || receipt.toolCallId !== part.id || receipt.isError
      || receipt.details != null || !receipt.content.every(block => block.type === 'text' && !block.text.trim())) return false;
  }
  return true;
}

/** Only records on the selected branch establish membership and completion. */
export function readConversationRuns(entries: SessionEntry[], live?: UiConversationRun | null, before?: SessionEntry) {
  const runs = new Map<string, UiConversationRun>(), entryRuns = new Map<string, string>(), receiptRuns = new Set<string>();
  let current: string | undefined, start = 0;
  for (const [index, entry] of entries.entries()) {
    const run = storedRun(entry);
    if (run) {
      const previous = runs.get(run.id);
      if (previous && previous.startedAt !== run.startedAt) continue;
      runs.set(run.id, run);
      if (run.status === 'running') { current = run.id; start = index + 1; }
      else if (current === run.id) {
        if (run.status === 'completed' && onlyCodexCompletionReceipts(entries, start, index, before)) receiptRuns.add(run.id);
        current = undefined;
      }
    } else if (current) entryRuns.set(entry.id, current);
  }
  if (live) runs.set(live.id, { ...live });
  return { runs: [...runs.values()].filter(run => !receiptRuns.has(run.id)).map(run => run.status === 'running' && run.id !== live?.id ? { ...run, status: 'interrupted' as const, finishedAt: null } : run), entryRuns, receiptRuns };
}

/** The run whose record is nearest the branch end; its id while still running.
 * Tools only execute inside runs, so the last record names the enclosing turn. */
export function activeRunIdFromEntries(entries: readonly SessionEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.type !== 'custom' || entry.customType !== CONVERSATION_RUN_ENTRY) continue;
    return storedRun(entry)?.status === 'running' ? storedRun(entry)!.id : null;
  }
  return null;
}

/** The tree hides run markers. Selecting a reply must include its own closing
 * marker, but never move through another visible entry or take a sibling's end. */
export function replyBranchHead(entries: readonly SessionEntry[], targetId: string): string {
  const end = entries.findLast(entry => {
    if (entry.parentId !== targetId) return false;
    const run = storedRun(entry);
    return run && run.status !== 'running';
  });
  const outcome = end && storedRun(end);
  if (!end || !outcome) return targetId;
  let ancestor: string | null = targetId;
  for (let index = entries.length - 1; index >= 0 && ancestor; index--) {
    const entry = entries[index]!;
    if (entry.id !== ancestor) continue;
    if (entry.id === targetId && (entry.type !== 'message' || entry.message.role !== 'assistant')) return targetId;
    const run = storedRun(entry);
    if (run) return run.status === 'running' && run.id === outcome.id && run.startedAt === outcome.startedAt ? end.id : targetId;
    ancestor = entry.parentId;
  }
  return targetId;
}

/** A preflight/handled-command result may have no transcript row to anchor it. */
export function latestUnassociatedRunId(timeline: { runs?: UiConversationRun[]; messages: UiMessage[]; activities: UiToolActivity[] }): string | undefined {
  const last = timeline.runs?.at(-1);
  return last && !timeline.messages.some(message => message.runId === last.id) && !timeline.activities.some(activity => activity.runId === last.id) ? last.id : undefined;
}

export function selectConversationRuns(runs: UiConversationRun[] | undefined, messages: UiMessage[], activities: UiToolActivity[], unassociatedRunId?: string): UiConversationRun[] {
  const selected = new Set([...messages, ...activities].map(item => item.runId).filter(Boolean));
  return (runs ?? []).filter(run => selected.has(run.id) || run.status === 'running' || run.id === unassociatedRunId).map(run => ({ ...run }));
}

/** Per-runtime lifecycle state. Custom entries never enter the model's context. */
export class ConversationRunTracker {
  active: UiConversationRun | null = null;
  private outcome: Outcome = 'completed';
  private cancelled = false;
  private cancelledRunId: string | null = null;
  private stepStarted: number | null = null;
  private firstDelta: number | null = null;
  private steps: { timestamp: number; durationMs?: number; firstTokenMs?: number; retries?: number }[] = [];
  private retries = 0;
  hasMessages = false;
  readonly manager: SessionManager;
  private publish: (run: UiConversationRun) => void;
  private failed: (error: unknown) => void;
  constructor(manager: SessionManager, publish: (run: UiConversationRun) => void, failed: (error: unknown) => void) {
    this.manager = manager; this.publish = publish; this.failed = failed;
  }

  begin(followUp = false): UiConversationRun {
    if (this.active) return this.active;
    // Pi signals the new step *before* delivering a queued follow-up user
    // message. Only this transition can inherit an already observed start.
    if (!followUp || this.firstDelta !== null) this.stepStarted = null;
    this.firstDelta = null;
    this.steps = [];
    this.retries = 0;
    this.outcome = 'completed'; this.cancelled = false; this.hasMessages = false;
    this.active = { id: randomUUID(), startedAt: Date.now(), finishedAt: null, status: 'running' };
    this.record(this.active); return this.active;
  }
  /** Pi's turn_start precedes request assembly, including waiting for the provider.
   * ACP streams without that boundary do not produce a synthetic measurement. */
  stepStart(now = performance.now()): void {
    this.stepStarted = now;
    this.firstDelta = null;
  }
  token(now = performance.now()): void {
    if (this.stepStarted !== null) this.firstDelta ??= now;
  }
  retry(): void { if (this.active) this.retries++; }
  assistantEnd(stopReason: string, output = 0, now = performance.now(), timestamp?: number): void {
    this.outcome = stopReason === 'aborted' ? 'cancelled' : stopReason === 'error' ? 'failed' : 'completed';
    const start = this.stepStarted, first = this.firstDelta;
    this.stepStarted = this.firstDelta = null;
    if (this.active && timestamp !== undefined && Number.isFinite(timestamp)) {
      this.steps.push({ timestamp, ...(start !== null && now >= start && { durationMs: now - start }),
        ...(start !== null && first !== null && first >= start && first <= now && { firstTokenMs: first - start }),
        ...(this.retries > 0 && { retries: this.retries }) });
      this.retries = 0;
    }
    if (!this.active || this.outcome !== 'completed' || start === null || first === null || first < start || now <= first
      || !Number.isSafeInteger(output) || output <= 0) return;
    const prior = this.active.generation;
    this.active = { ...this.active, generation: {
      samples: (prior?.samples ?? 0) + 1,
      firstTokenTotalMs: (prior?.firstTokenTotalMs ?? 0) + first - start,
      decodeMs: (prior?.decodeMs ?? 0) + now - first,
      decodedTokens: (prior?.decodedTokens ?? 0) + output,
    } };
  }
  requestCancel(): void { if (this.active) { this.cancelled = true; this.cancelledRunId = this.active.id; } }
  wasCancelled(id: string): boolean { return this.cancelledRunId === id; }
  finish(status?: Outcome): void {
    if (!this.active) return;
    const run = { ...this.active, finishedAt: Math.max(this.active.startedAt, Date.now()), status: this.cancelled ? 'cancelled' as const : status ?? this.outcome };
    this.active = null; this.record(run);
  }
  private record(run: UiConversationRun): void {
    try {
      // Keep per-step diagnostics off the hot ready/stream payload.
      this.manager.appendCustomEntry(CONVERSATION_RUN_ENTRY, { version: 1, run,
        ...(run.status !== 'running' && this.steps.length && { steps: this.steps }) });
      // Pi defers a fresh JSONL until the first assistant. Persist the observed
      // start now so a crash while authenticating/waiting for a token is recoverable.
      const path = this.manager.getSessionFile(), header = this.manager.getHeader();
      if (this.manager.isPersisted() && path && header && !existsSync(path)) {
        writeFileSync(path, [header, ...this.manager.getEntries()].map(entry => JSON.stringify(entry)).join('\n') + '\n', { flag: 'wx', mode: 0o600 });
        this.manager.setSessionFile(path);
      }
    } catch (error) { this.failed(error); }
    this.publish({ ...run });
  }
}
