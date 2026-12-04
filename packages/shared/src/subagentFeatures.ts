/**
 * pi-subagents plugin integration surface.
 *
 * The plugin reports live async child-agent work to RPC hosts through a
 * bounded JSON snapshot on the `subagent-async` widget key
 * (`PI_SUBAGENT_ASYNC_JSON:` payload) and answers on-demand detail requests
 * through `/subagents-inspect-rpc` replies on the `subagent-inspect` widget
 * key (`PI_SUBAGENT_INSPECT_JSON:` payload, correlated by requestId).
 *
 * Everything here is defensive: unknown fields, malformed payloads, and a
 * missing plugin are all valid states and must degrade to null/empty without
 * errors. Forward compatibility rule from the plugin docs: ignore unknown
 * fields and event types.
 */

/** Node states used by the plugin's async status snapshot (version 1). */
export type UiSubagentFleetState = 'queued' | 'running' | 'complete' | 'failed' | 'partial' | 'paused' | 'stopped' | 'rejected';

export type UiSubagentFleetNodeKind = 'subagent' | 'workflow' | 'step' | 'host-step';

/** Live activity of one child (best effort, all fields optional). */
export interface UiSubagentFleetActivity {
	state?: string;
	currentTool?: string;
	lastActivityAt?: number;
	currentToolStartedAt?: number;
	turnCount?: number;
	toolCount?: number;
}

/** Host-owned monitor row (watchdog verdicts, LSP checks...), display-only. */
export interface UiSubagentFleetHostStep {
	kind: string;
	state: string;
	provider?: string;
	role?: string;
	verdict?: string;
	reasonCode?: string;
	detail?: string;
	target?: string;
	stale?: boolean;
	report?: string;
}

export interface UiSubagentFleetNode {
	id: string;
	kind: UiSubagentFleetNodeKind;
	label: string;
	/** Metadata supplied by the child session, independent of parent tool output. */
	task?: string;
	model?: string;
	/** Reasoning effort reported by the child; never inherited from the parent. */
	effort?: string;
	/** Native agents expose cancellation per child; absent for plugin-owned runs. */
	canCancel?: boolean;
	state: UiSubagentFleetState;
	startedAt?: number;
	updatedAt?: number;
	endedAt?: number;
	activity?: UiSubagentFleetActivity;
	hostStep?: UiSubagentFleetHostStep;
	children?: UiSubagentFleetNode[];
}

/** Bounded projection of the plugin's `pi-subagents.async-status-snapshot` (version 1). */
export interface UiSubagentFleetSnapshot {
	/** Absent for legacy pi-subagents widget snapshots. */
	source?: 'codex';
	generatedAt: number;
	/** Runs dropped by the plugin's snapshot caps (display as "+N more"). */
	omittedRuns: number;
	omittedChildren: number;
	runs: UiSubagentFleetNode[];
}

export interface UiSubagentInspectImage {
	mimeType: string;
	data: string;
	name?: string;
}

export interface UiSubagentInspectTool {
	name: string;
	title?: string;
	status?: 'running' | 'done' | 'error' | 'interrupted';
	command?: string;
	output?: string;
	files?: string[];
}

/** One message of an inspect reply's transcript tail, in occurrence order. */
export interface UiSubagentInspectMessage {
	id?: string;
	role?: string;
	text: string;
	tool?: UiSubagentInspectTool;
	/** Bounded child-owned images; these are not parent tool-result references. */
	images?: UiSubagentInspectImage[];
}

/** Defensive projection of a `pi-subagents.inspect-reply` (version 1). */
export interface UiSubagentInspectReply {
	/** Correlates with the requestId the caller passed to /subagents-inspect-rpc. */
	requestId: string;
	asyncId?: string;
	childId?: string;
	status?: string;
	label?: string;
	model?: string;
	effort?: string;
	/** The child session's first user message, when attributable. */
	task?: string;
	/** Transcript tail, newest last, bounded (--lines). */
	messages?: UiSubagentInspectMessage[];
	finalOutput?: string;
	truncated?: boolean;
	error?: { code: string; message: string };
}

/** True while a single fleet node is still queued or running. */
export function isSubagentFleetNodeActive(node: UiSubagentFleetNode): boolean {
	return node.state === 'running' || node.state === 'queued';
}

/** True when a fleet node or any non-monitor descendant is still queued or running. */
export function subagentFleetNodeHasActive(node: UiSubagentFleetNode): boolean {
	if (node.kind === 'host-step') return false;
	return isSubagentFleetNodeActive(node) || Boolean(node.children?.some(subagentFleetNodeHasActive));
}

/** True when the fleet snapshot still has active (queued or running) subagent work. */
export function subagentFleetHasActive(fleet: UiSubagentFleetSnapshot | null | undefined): boolean {
	return Boolean(fleet?.runs.some(subagentFleetNodeHasActive));
}
