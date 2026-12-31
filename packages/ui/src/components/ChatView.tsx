import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { elementScroll, useVirtualizer } from '@tanstack/react-virtual';
import { useT } from '../i18n';
import { useChatStore } from '../store';
import { sessionOpenMetrics } from '../sessionOpenMetrics';
import { bindingKeysFor, matchesShortcut } from '../shortcuts/bindings';
import type { ModelManagementTarget } from '../modelManagement';
import type { UiFileDiffScope, UiMessage } from '@pidesktop/shared';
import { buildConversationTimeline, entryContainsMessage, entryContainsRow, type ConversationTimelineEntry } from '../conversationTimeline';
import { anchorBranchForks, buildConversationTreeIndex, type UiBranchFork } from '@pidesktop/shared';
import { ConversationDisclosureProvider } from '../conversationDisclosure';
import { ConversationRail } from './ConversationRail';
import { useExtensionRequestPending } from './ExtensionDialogHost';
import { Composer } from './Composer';
import { GoalBeacon } from './GoalBeacon';
import { SubagentWorkspace } from './FleetCard';
import { ConversationSummaryDock } from './ConversationSummaryLayout';
import { ExtensionWidgets } from './ExtensionWidgets';
import { ChangesCard } from './ComposerChanges';
import { ChangesPanel } from './ChangesPanel';
import { useFileChangeDiffs } from '../fileChangeDiffs';
import { fallbackTurnChanges, mergeTurnFileChanges, sessionFileChanges, withUnavailableDiffs } from '../fileChangeSummary';
import { useChangesFind } from '../useChangesFind';
import { createViewportOwnership } from '../viewportOwnership';
import { RunStatusBar } from './RunStatusBar';
import { ComposerContextBar } from './ComposerContextBar';
import { CompactBackgroundTasks } from './SummaryBackgroundTasks';
import { ProjectOfferBar } from './ProjectOfferBar';
import { Icon } from './Icons';
import { MessageItem } from './MessageItem';
import { ConversationTurn } from './ConversationTurn';
import { presentedFilesByRun } from './PresentedFiles';
import { BranchSwitcher } from './BranchSwitcher';
import { ActivityLabel } from './ActivityDisclosure';
import { TranscriptFind } from './TranscriptFind';
import { lazy, Suspense, useSyncExternalStore } from 'react';
import { closeRecords, recordsSnapshot, subscribeRecords } from '../recordPanel';
import { useConversationCopy } from '../conversationCopy';
import { readReading, recentReading, readingKey, saveReading, type ReadingPosition } from '../conversationState';
import { createToolOutputIndex, createTranscriptFindIndex, createTranscriptSearchText, stepFindIndex, type TranscriptFindScope } from '../transcriptFind';
import { pinTranscriptBottom, resolveFollowsBottom } from '../scrollFollow';
import { locateHistoryMessage } from '../conversationNavigation';
import { TranscriptSearchContext, paintTranscriptMatches, revealTranscriptRange } from '../transcriptSearch';
import { JumpToMessageContext } from '../transcriptJump';
import './conversationEnhancements.css';

const BOTTOM_THRESHOLD = 24;
const SCROLL_TO_BOTTOM_DURATION = 260;
// Mount only nearby rows before a medium-size transcript can parse dozens of Markdown replies at once.
const VIRTUALIZE_THRESHOLD = 24;
const EMPTY_FIND_IDS = new Set<string>();
/** Scrolling closer than this to the top loads one more history page (2.6). */
const LOAD_OLDER_TRIGGER_PX = 600;

function EmptyState() {
	const { t } = useT();
	const sideChat = useChatStore(s => s.appInfo?.sideChat);
	if (sideChat) return (
		<div className="pd-side-chat-empty">
			<Icon name="messagePlus" width="34" height="34" />
			<h1>{t('workbenchTabs.sideChat')}</h1>
			<p>{t('chat.sideChat.hint')}</p>
		</div>
	);
	return (
		<div className="pd-empty-state">
			<svg className="pd-empty-mark" viewBox="48 66 136 128" aria-hidden="true" focusable="false">
				<path d="M52 72h120v24H52zM68 92h24v76c0 12-8 20-20 20h-4V92zm72 0h24v76c0 12-8 20-20 20h-4V92z" />
				<circle cx="168" cy="164" r="12" />
			</svg>
			<h1>{t('chat.empty.title')}</h1>
		</div>
	);
}

function SessionLoading() {
	const { t } = useT();
	return (
		<div className="pd-session-loading" role="status" aria-live="polite">
			<svg className="pd-session-loading-mark" viewBox="0 0 224 224" aria-hidden="true" focusable="false">
				<path d="M52 72h120v24H52zM68 92h24v76c0 12-8 20-20 20h-4V92zm72 0h24v76c0 12-8 20-20 20h-4V92z" />
				<circle cx="168" cy="164" r="12" />
			</svg>
			<span>{t('chat.loadingSession')}</span>
		</div>
	);
}

/** Slim top progress bar shown while a switch keeps the previous conversation visible (zcode no-blank-out). */
function SessionSwitchingBar() {
	const { t } = useT();
	return (
		<div className="pd-session-switching" role="status" aria-label={t('chat.loadingSession')}>
			<span className="pd-session-switching-track" aria-hidden="true"><span className="pd-session-switching-fill" /></span>
		</div>
	);
}

export interface SearchMessageTarget { sessionPath: string; messageId: string; snippet?: string; requestId: number }

const SessionRecordsPanel = lazy(() => import('./SessionRecordsPanel'));

// React callbacks created in one render can share its entire lexical scope.
// Keep pane-lifetime cleanup and virtualizer handles separate from the
// transcript so a large first conversation can be collected after switching.
function useTranscriptMotion() {
	const scrollRef = useRef<HTMLDivElement>(null);
	const getScrollElement = useCallback(() => scrollRef.current, []);
	// Measurement corrections can land after a pin but before the next scroll
	// event. Keep that programmatic motion separate from a reader scrolling up.
	const lastScrollTopRef = useRef(0);
	const scrollToFn = useCallback<typeof elementScroll>((offset, options, instance) => {
		elementScroll(offset, options, instance);
		if (options.adjustments !== undefined && instance.scrollElement) lastScrollTopRef.current = instance.scrollElement.scrollTop;
	}, []);
	const scrollAnimationRef = useRef<number | null>(null);
	const locationRequest = useRef<AbortController | null>(null);
	const viewport = useRef(createViewportOwnership()).current;
	const pendingJumpRef = useRef<{ frame: number } | null>(null);
	const cancelPendingJump = useCallback(() => {
		const pending = pendingJumpRef.current;
		if (!pending) return;
		cancelAnimationFrame(pending.frame);
		pendingJumpRef.current = null;
	}, []);
	const pendingRestoreRef = useRef<{ saved: ReadingPosition; tries: number; frame: number; token: number } | null>(null);
	const cancelPendingRestore = useCallback(() => {
		// Interruption always releases the viewport, even when no deferred restore is
		// registered: the locate that took it was aborted, so its completion never runs
		// and this is the last place that can hand the viewport back.
		viewport.interrupt();
		const pending = pendingRestoreRef.current;
		if (!pending) return;
		cancelAnimationFrame(pending.frame);
		pendingRestoreRef.current = null;
	}, [viewport]);

	function cancelScrollAnimation() {
		if (scrollAnimationRef.current === null) return;
		cancelAnimationFrame(scrollAnimationRef.current);
		scrollAnimationRef.current = null;
	}

	useEffect(() => () => { cancelScrollAnimation(); cancelPendingRestore(); }, []);
	useEffect(() => () => locationRequest.current?.abort(), []);
	return {
		scrollRef, getScrollElement, scrollToFn, lastScrollTopRef, scrollAnimationRef, cancelScrollAnimation, locationRequest,
		viewport, pendingJumpRef, cancelPendingJump, pendingRestoreRef, cancelPendingRestore,
	};
}

// The virtualizer keeps its initial options. Provide access to the current
// rows while still invalidating measurements whenever the timeline changes.
function useRowMeasurements(timeline: ConversationTimelineEntry[], disclosureScope: string) {
	const rows = useRef(timeline);
	rows.current = timeline;
	return useMemo(() => ({
		estimateSize: (index: number) => rows.current[index]?.kind === 'turn' ? 180 : 100,
		getItemKey: (index: number) => {
			const entry = rows.current[index]!;
			return `${disclosureScope}:${entry.kind}:${entry.id}`;
		},
	}), [disclosureScope, timeline]);
}

export function ChatView({ onOpenModelManagement, searchTarget, historyControls, navigationError, compact = false, active = true }: { onOpenModelManagement(target: ModelManagementTarget): void; searchTarget?: SearchMessageTarget | null; historyControls?: ReactNode; navigationError?: string | null; compact?: boolean; /** False while another main view hides the chat; rising edges re-apply the remembered reading position (12). */ active?: boolean }) {
	const recordView = useSyncExternalStore(subscribeRecords, recordsSnapshot, () => null);
	const { t } = useT();
	const extensionRequestPending = useExtensionRequestPending();
	const messages = useChatStore((s) => s.messages);
	const c = useConversationCopy();
	const historyGeneration = useChatStore((s) => s.historyGeneration);
	const activities = useChatStore((s) => s.activities);
	const runs = useChatStore((s) => s.runs);
	const cwd = useChatStore((s) => s.cwd);
	const sessionPath = useChatStore((s) => s.sessionPath);
	const sessionId = useChatStore((s) => s.sessionId);
	const transcriptOwner = useChatStore((s) => s.transcriptOwner);
	const contentCwd = transcriptOwner?.cwd ?? cwd;
	const contentSessionPath = transcriptOwner ? transcriptOwner.sessionPath : sessionPath;
	// A saved transcript is identified by its workspace and file, not the live id
	// (cleared by reset, then filled in by ready). Drafts still need distinct ids.
	const draftId = contentSessionPath === null ? (transcriptOwner ? transcriptOwner.sessionId : sessionId) : null;
	const disclosureScope = useMemo(() => JSON.stringify([contentCwd, contentSessionPath, draftId]), [contentCwd, contentSessionPath, draftId]);
	// A reveal is a one-time request for this visit, not a choice to replay on return.
	const disclosureVisit = useMemo(() => ({}), [disclosureScope]);
	const keepOverConversation = contentCwd !== cwd || contentSessionPath !== sessionPath;
	const fileChanges = useChatStore((s) => s.fileChanges);
	const changesRegionRef = useRef<HTMLDivElement>(null);
	const fileChangeTurns = useChatStore((s) => s.fileChangeTurns);
	// Turn-level settlement: each completed run's changes render at that turn's tail.
	// Sessions recorded before the tracker existed fall back to aggregating
	// edit/write tool calls from the transcript (paths only, approximate stats);
	// from the tracker's first recorded run on, its records are authoritative.
	const trackedRunIds = useMemo(() => new Set(fileChangeTurns.map(turn => turn.runId)), [fileChangeTurns]);
	const fallbackChanges = useMemo(() => fallbackTurnChanges(contentCwd, activities, trackedRunIds), [contentCwd, activities, trackedRunIds]);
	const mergedTurns = useMemo(() => mergeTurnFileChanges(fileChangeTurns, fallbackChanges), [fileChangeTurns, fallbackChanges]);
	const changesByRun = useMemo(() => new Map(mergedTurns.map(turn => [turn.runId, turn.items])), [mergedTurns]);
	const deliveries = useMemo(() => presentedFilesByRun(activities), [activities]);
	// Session-scope rows are the tracker's session-level net records (same source
	// as the conversation-scope diff body; net-zero paths stay out), plus paths
	// only the pre-tracker fallback knows, with the union approximation.
	const sessionChanges = useMemo(() => sessionFileChanges(fileChangeTurns, fileChanges, mergedTurns), [fileChangeTurns, fileChanges, mergedTurns]);
	const legacyChanges = changesByRun.get(null) ?? [];
	const agentError = useChatStore((s) => s.error);
	const agentStatus = useChatStore((s) => s.status);
	const error = navigationError ?? agentError;
	const timelineRevision = useChatStore((s) => s.timelineRevision);
	const sessionLoading = useChatStore((s) => s.sessionLoading);
	const navigationPending = useChatStore((s) => s.navigationPending);
	useEffect(() => { if (active && (sessionLoading || navigationPending)) closeRecords(); }, [active, sessionLoading, navigationPending]);
	const sessionPreparation = useChatStore((s) => s.sessionPreparation);
	const historyTotal = useChatStore((s) => s.historyTotal);
	const loadingOlder = useChatStore((s) => s.loadingOlder);
	const loadOlderMessages = useChatStore((s) => s.loadOlderMessages);
	const timelineRef = useRef<{ revision: number; runs: typeof runs; entries: ConversationTimelineEntry[] } | null>(null);
	if (timelineRef.current?.revision !== timelineRevision || timelineRef.current.runs !== runs) {
		timelineRef.current = { revision: timelineRevision, runs, entries: buildConversationTimeline(messages, activities, runs) };
	}
	const timeline = timelineRef.current.entries;
	// Branch navigation (conversation tree): forks sit at entries of the visible
	// path with sibling subtrees; a switcher renders directly below the nearest
	// visible message at or above the fork point so the alternatives below it
	// (edited prompts, forked continuations) swap in place. Forks with no visible
	// message above them (several roots, or an edit of the opening prompt, which
	// forks at the session's leading model/thinking entries) lead the transcript.
	const branchTree = useChatStore((s) => s.branchTree);
	const branchSwitchPending = useChatStore((s) => s.branchSwitchPending);
	const branchIndex = useMemo(() => branchTree ? buildConversationTreeIndex(branchTree) : null, [branchTree]);
	const branchAnchors = useMemo(() => {
		if (!branchIndex) return null;
		const visible = new Set(messages.map(message => message.id));
		return anchorBranchForks(branchIndex, id => visible.has(id));
	}, [branchIndex, messages]);
	// Scope render callbacks to the displayed transcript, including keep-over previews.
	const switchBranch = useCallback((targetId: string) => {
		void useChatStore.getState().switchConversationBranch(targetId).catch(() => { /* The store surfaces the failure. */ });
	}, [disclosureScope]);
	const branchSwitchers = useCallback((forks: readonly UiBranchFork[]) => forks.map(fork => (
		<BranchSwitcher key={`branch:${fork.forkId}`} fork={fork} disabled={agentStatus !== 'idle' || branchSwitchPending} onSwitch={switchBranch} />
	)), [agentStatus, branchSwitchPending, switchBranch]);
	const switchersAfter = useCallback((entry: ConversationTimelineEntry) => {
		if (!branchAnchors) return null;
		const ids = entry.kind === 'message' ? [entry.id] : entry.entries.flatMap(item => item.kind === 'message' ? [item.id] : []);
		const forks = ids.flatMap(id => branchAnchors.after.get(id) ?? []);
		return forks.length ? branchSwitchers(forks) : null;
	}, [branchAnchors, branchSwitchers]);
	const hasOlderHistory = historyTotal > messages.length + activities.length;
	// Leading forks belong above the conversation's opening; while only a recent
	// window is loaded that opening is not on screen, so they wait for older pages.
	// They render inside the first timeline row (not as a list sibling) so a
	// virtualized list measures them instead of overlapping the first row.
	const leadingSwitchers = branchAnchors && !hasOlderHistory && branchAnchors.leading.length ? branchSwitchers(branchAnchors.leading) : null;
	const emptyTimeline = timeline.length === 0 && fileChanges.length === 0;
	const layoutPending = !sessionPreparation && (sessionLoading || navigationPending || agentStatus === 'starting' || agentStatus === 'uninitialized' || !sessionId && agentStatus !== 'error');
	useLayoutEffect(() => {
		if (layoutPending || !sessionId) return;
		const request = sessionOpenMetrics.rendered(cwd, sessionPath, sessionId);
		if (request === null) return;
		let second = 0;
		const first = requestAnimationFrame(() => { second = requestAnimationFrame(() => sessionOpenMetrics.painted(request)); });
		return () => { cancelAnimationFrame(first); cancelAnimationFrame(second); };
	}, [layoutPending, cwd, sessionPath, sessionId]);
	// Layout memory is scoped to a conversation. While the same session stays
	// pending (resync/restart), the settled layout is preserved so an existing
	// chat never flashes its blank draft. A pending switch keeps the previous
	// conversation on screen (store keep-over) or paints a keep-warm preview
	// immediately; the full-screen placeholder only ever covers a view that has
	// nothing to keep.
	const settledLayout = useRef<{ scope: string; empty: boolean } | null>(null);
	const isNewConversation = layoutPending
		? settledLayout.current && settledLayout.current.scope === disclosureScope ? settledLayout.current.empty : emptyTimeline
		: emptyTimeline;
	useLayoutEffect(() => {
		if (!layoutPending) settledLayout.current = { scope: disclosureScope, empty: emptyTimeline };
	}, [layoutPending, disclosureScope, emptyTimeline]);
	const isEmpty = isNewConversation && !error;
	// Empty-draft chrome — centered composer, transparent header, project context
	// bar — belongs to a settled new conversation. A pending switch keeps the
	// bottom composer layout and shows only the loading placeholder.
	const sideChat = useChatStore(s => s.appInfo?.sideChat);
	const settledEmpty = isEmpty && !sessionLoading && !sideChat;
	const hasSummaryTasks = useChatStore(s => Boolean(s.subagentFleet?.runs.length || s.backgroundTasks.length));
	// The project bar stays on a new conversation that shows an error, so a failed
	// project change can be retried from the composer.
	const showProjectBar = isNewConversation && !sessionLoading && !sideChat;
	const awaitingResponse = !layoutPending && agentStatus === 'busy' && !runs.some(run => run.status === 'running') && !error && !messages.some((message) => message.status === 'streaming') && !activities.some((activity) => activity.status === 'running');
	const [revealMessage, setRevealMessage] = useState<{ id: string; request: number; visit: object } | null>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const {
		scrollRef, getScrollElement, scrollToFn, lastScrollTopRef, scrollAnimationRef, cancelScrollAnimation, locationRequest,
		viewport, pendingJumpRef, cancelPendingJump, pendingRestoreRef, cancelPendingRestore,
	} = useTranscriptMotion();
	const messageListRef = useRef<HTMLDivElement>(null);
	const followsBottomRef = useRef(true);
	const [showBackToBottom, setShowBackToBottom] = useState(false);
	// Re-showing the chat view restores a stale scrollTop and fires a scroll event
	// that would otherwise cancel bottom-following (12). Re-apply the remembered
	// intent before that event: pin to the newest content when the last position
	// was the bottom; a remembered middle position restores via its saved anchor.
	const chatActiveRef = useRef(active);
	useLayoutEffect(() => {
		if (chatActiveRef.current === active) return;
		chatActiveRef.current = active;
		if (!active) return;
		const node = scrollRef.current;
		if (!node || node.clientHeight === 0) return;
		if (followsBottomRef.current || readingAnchor.current?.followsBottom !== false) {
			followsBottomRef.current = true;
			lastScrollTopRef.current = pinTranscriptBottom(node);
			setShowBackToBottom(false);
		}
	}, [active]);
	const handledSearchRequest = useRef<number | null>(null);
	const [highlightedMessage, setHighlightedMessage] = useState<SearchMessageTarget | null>(null);
	const [locationStatus, setLocationStatus] = useState<'loading' | 'missing' | null>(null);
	const [locationTarget, setLocationTarget] = useState<{ id: string; snippet?: string } | null>(null);
	const readingAnchor = useRef<ReadingPosition | null>(null);
	const memoryKey = readingKey(contentCwd, contentSessionPath, messages.at(-1)?.id ?? 'empty');
	const memoryKeyRef = useRef(memoryKey);
	const memoryIdentity = useRef({ scope: disclosureScope, historyGeneration });
	const restoredReading = useRef<{ scope: string; revision: number; virtual: boolean } | null>(null);

	// --- In-conversation find (2.5) ---
	// The reset effect runs after render. Do not search a new transcript for
	// the outgoing query during the intervening render.
	const reviewOwner = JSON.stringify([cwd, sessionPath, sessionId]);
	const [findOwner, setFindOwner] = useState<string | null>(null);
	const findOpen = findOwner === reviewOwner;
	const [findQuery, setFindQuery] = useState('');
	const [findKey, setFindKey] = useState<string | null>(null);
	// Repeated Ctrl+F re-focuses the bar even while it is already open.
	const [findFocusTick, setFindFocusTick] = useState(0);
	const findOpenRef = useRef(findOpen);
	findOpenRef.current = findOpen;
	const [findScope, setFindScope] = useState<TranscriptFindScope>('conversation');
	const searchingMessages = findOpen && findScope === 'conversation';
	const conversationQuery = searchingMessages ? findQuery : '';
	const searchText = useMemo(() => searchingMessages ? createTranscriptSearchText() : undefined, [searchingMessages]);
	useEffect(() => {
		// Use the pause between opening Find and typing. Skip live or large
		// replies and let the exact synchronous search fill any remaining gaps.
		if (!active || !searchText || conversationQuery || agentStatus !== 'idle' || sessionLoading
			|| typeof window.requestIdleCallback !== 'function') return;
		let cursor = 0;
		const prepare = (idle: IdleDeadline) => {
			const until = performance.now() + 4;
			while (cursor < messages.length && idle.timeRemaining() > 1 && performance.now() < until) {
				const message = messages[cursor++]!;
				if (message.role === 'assistant' && message.status === 'done' && message.text.length <= 4096) searchText(message);
			}
			if (cursor < messages.length) task = window.requestIdleCallback(prepare);
		};
		let task = window.requestIdleCallback(prepare);
		return () => window.cancelIdleCallback(task);
	}, [active, searchText, conversationQuery, agentStatus, sessionLoading, messages]);
	const searchConversation = useMemo(() => createTranscriptFindIndex(conversationQuery, searchText), [conversationQuery, searchText]);
	const findMatches = useMemo(() => searchConversation(timeline, messages, activities), [searchConversation, timeline, messages, activities]);
	const searchOutputs = useMemo(() => findOpen && findScope === 'output' ? createToolOutputIndex(findQuery) : null, [findOpen, findScope, findQuery]);
	const outputMatches = useMemo(() => searchOutputs?.(timeline, activities), [searchOutputs, timeline, activities]);
	const matchCount = outputMatches?.length ?? findMatches.length;
	// -1: no file opened yet, so the first step lands on the first (or last) match.
	const [changesFindFile, setChangesFindFile] = useState(-1);
	// Keep a single pane mounted across file/turn selections, scoped to its transcript.
	const [reviewRequest, setChangesReview] = useState<{ owner: string; scope: UiFileDiffScope; path: string; trigger: HTMLElement | null; requestId: number } | null>(null);
	const reviewSequence = useRef(0);
	const changesReview = reviewRequest?.owner === reviewOwner && !sessionLoading ? reviewRequest : null;
	useEffect(() => { setChangesReview(null); }, [reviewOwner]);
	const openChangesReview = useCallback((scope: UiFileDiffScope, path: string, trigger?: HTMLElement | null) => {
		setChangesReview({ owner: reviewOwner, scope, path, trigger: trigger ?? null, requestId: ++reviewSequence.current });
	}, [reviewOwner]);
	const reviewItems = useMemo(() => {
		if (!changesReview) return [];
		if (changesReview.scope.kind === 'conversation') return sessionChanges;
		return changesByRun.get(changesReview.scope.runId) ?? [];
	}, [changesReview, sessionChanges, changesByRun]);
	useEffect(() => { if (changesReview && reviewItems.length === 0) setChangesReview(null); }, [changesReview, reviewItems.length]);
	const reviewDiffs = useFileChangeDiffs(changesReview?.scope ?? null);
	const findDiffs = useFileChangeDiffs(findOpen && findScope === 'changes' ? { kind: 'conversation' } : null);
	// Fallback-listed paths have no recorded diff; once a scope's diffs load they
	// degrade to "recorded but unavailable" instead of "no text differences".
	const reviewPanelDiffs = useMemo(() => {
		const loaded = changesReview && changesReview.scope.kind === 'conversation' && findOpen && findScope === 'changes' ? findDiffs : reviewDiffs;
		return loaded === null || !changesReview ? null : withUnavailableDiffs(loaded, reviewItems);
	}, [changesReview, findOpen, findScope, findDiffs, reviewDiffs, reviewItems]);
	const changesFindable = fileChanges.length > 0;
	// Below the size limit this stays the old synchronous memo; larger scans run in the diff worker.
	const changesFind = useChangesFind(findScope === 'changes' && findOpen, fileChanges, findQuery, findDiffs);
	useEffect(() => { setChangesFindFile(-1); changesFindAutoLandRef.current = false; }, [findQuery]);
	useEffect(() => { if (changesFind && changesFindFile >= changesFind.files.length) setChangesFindFile(-1); }, [changesFind, changesFindFile]);
	const stepChangesFind = (delta: 1 | -1, files = changesFind?.files ?? [], current = changesFindFile) => {
		if (!files.length) return;
		const next = current < 0 || current >= files.length
			? (delta > 0 ? 0 : files.length - 1)
			: (current + delta + files.length) % files.length;
		setChangesFindFile(next);
		openChangesReview({ kind: 'conversation' }, files[next]!.path);
	};
	// Lazy diffs (or worker matches on large diffs) arrive after switching into changes scope;
	// land on the first match once ready, without stealing focus while typing a new query.
	const changesFindAutoLandRef = useRef(false);
	useEffect(() => {
		changesFindAutoLandRef.current = findOpen && findScope === 'changes';
	}, [findOpen, findScope]);
	useEffect(() => {
		if (!changesFindAutoLandRef.current || !findDiffs || !findOpen || findScope !== 'changes' || !findQuery.trim() || changesFindFile >= 0) return;
		if (changesFind?.files.length) {
			changesFindAutoLandRef.current = false;
			stepChangesFind(1);
		}
	}, [findDiffs, findOpen, findScope, findQuery, changesFind, changesFindFile]);
	const findIndex = useMemo(() => Math.max(0, (outputMatches ?? findMatches).indexOf(findKey)), [outputMatches, findMatches, findKey]);
	const outputHit = useMemo(() => outputMatches?.at(findIndex), [outputMatches, findIndex]);
	const activeFind = useMemo(() => findOpen ? outputHit ?? findMatches.at(findIndex) : undefined, [findOpen, outputHit, findMatches, findIndex]);
	const activeFindId = activeFind?.kind === 'message' ? activeFind.messageId : null;
	const activeFindTurnId = activeFind?.kind === 'tool' ? activeFind.turnId : null;
	const findMatchSet = findMatches.messageIds;
	const findTurnIds = outputMatches?.turnIds ?? findMatches.turnIds;
	useEffect(() => { if (activeFind && activeFind.key !== findKey) setFindKey(activeFind.key); }, [activeFind, findKey]);
	// Session switches reset find (sideQuestionTarget semantics): the next
	// conversation starts with a clean bar instead of another session's matches.
	useEffect(() => { setFindOwner(null); setFindQuery(''); setFindKey(null); setFindScope('conversation'); }, [reviewOwner]);
	// Mark the user turns (rail markers) that contain a find hit — tool-title hits
	// light the user turn whose segment owns their turn.
	const railMarkedIds = useMemo(() => {
		if (!findOpen || matchCount === 0) return null;
		const marked = new Set<string>();
		let currentUser: string | null = null;
		let segmentHit = false;
		const visitMessage = (message: UiMessage) => {
			if (message.role === 'user') {
				if (currentUser && segmentHit) marked.add(currentUser);
				currentUser = message.id;
				segmentHit = findMatchSet.has(message.id);
			} else if (findMatchSet.has(message.id)) segmentHit = true;
		};
		for (const entry of timeline) {
			if (entry.kind === 'message') visitMessage(messages[entry.index]!);
			else for (const item of entry.entries) {
				if (item.kind === 'message') visitMessage(messages[item.index]!);
				else if (findTurnIds.has(entry.id)) segmentHit = true;
			}
		}
		if (currentUser && segmentHit) marked.add(currentUser);
		return marked;
	}, [findOpen, matchCount, findMatchSet, findTurnIds, timeline, messages]);

	const closeFind = useCallback(() => {
		setFindOwner(null);
		setFindQuery('');
		setFindKey(null);
		document.querySelector<HTMLTextAreaElement>('.pd-composer-shell textarea')?.focus();
	}, [disclosureScope]);

	useEffect(() => {
		if (!active) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing || document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return;
			if (matchesShortcut(event, bindingKeysFor('findInTranscript'))) {
				event.preventDefault();
				setFindOwner(reviewOwner);
				setFindFocusTick((tick) => tick + 1);
				return;
			}
			// Escape outside the bar and editable surfaces closes an open find; the
			// bar's own input closes itself and editable owners keep their Escape.
			// Any other focus inside the bar (step/scope/close buttons) also closes
			// find — it must never fall through to the stop-generation binding.
			if (event.key === 'Escape' && findOpenRef.current) {
				const origin = event.target instanceof Element ? event.target : null;
				if (origin?.closest('.pd-transcript-find')) {
					event.preventDefault();
					closeFind();
					return;
				}
				if (!origin?.closest('textarea, input, [contenteditable="true"], [contenteditable=""]')) {
					event.preventDefault();
					closeFind();
					return;
				}
			}
			if (matchesShortcut(event, bindingKeysFor('stopGeneration'))) {
				const state = useChatStore.getState();
				if (state.status !== 'busy' && !state.agent?.hasCancellableSubagents) return;
				// zcode escapeStop: events whose path crosses an open dialog are
				// ignored (the dialog itself consumes Esc to close). Focus inside the
				// composer must NOT block stopping — typing while a run streams and
				// pressing Esc is the most common stop path. The composer cancels a
				// history recall first and stops propagation, so that Esc never gets here.
				// (The global query at the top of this listener additionally keeps the
				// old conservative gate: while any modal dialog is open, stop stays silent.)
				const origin = event.target instanceof Element ? event.target : null;
				if (origin?.closest('dialog[open], [role="dialog"][aria-modal="true"]')) return;
				event.preventDefault();
				void state.abort();
			}
		};
		window.addEventListener('keydown', onKeyDown);
		return () => window.removeEventListener('keydown', onKeyDown);
	}, [active, closeFind, reviewOwner]);

	// --- Virtualized transcript (2.6) ---
	const virtualize = timeline.length > VIRTUALIZE_THRESHOLD;
	const { estimateSize, getItemKey } = useRowMeasurements(timeline, disclosureScope);
	const virtualizer = useVirtualizer({
		enabled: virtualize,
		count: timeline.length,
		getScrollElement,
		scrollToFn,
		useAnimationFrameWithResizeObserver: true,
		estimateSize,
		overscan: 8,
		getItemKey,
	});
	// Measurement keys include their transcript owner. A long-lived virtualizer
	// otherwise keeps every previously visited session's row heights. Retain
	// the new rows already measured by refs during this commit.
	useLayoutEffect(() => {
		const prefix = disclosureScope + ':';
		for (const key of virtualizer.itemSizeCache.keys()) {
			if (typeof key === 'string' && !key.startsWith(prefix)) virtualizer.itemSizeCache.delete(key);
		}
	}, [virtualizer, disclosureScope]);

	// Latest virtualizer handle for the restore path, kept in refs so the restore
	// effect stays keyed to content identity instead of list gating.
	const virtualizerRef = useRef(virtualizer);
	virtualizerRef.current = virtualizer;
	const virtualizeRef = useRef(virtualize);
	virtualizeRef.current = virtualize;
	/** Exact one-write restore (zcode restoreScrollMemory): the anchor row must be mounted. */
	const applyReadingRow = useCallback((saved: ReadingPosition): boolean => {
		const node = scrollRef.current;
		if (!node || !saved.messageId) return false;
		const row = node.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(saved.messageId)}"]`);
		if (!row || row.closest('[inert],[hidden],[aria-hidden="true"]')) return false;
		node.scrollTop += row.getBoundingClientRect().top - node.getBoundingClientRect().top - saved.offset;
		readingAnchor.current = saved;
		followsBottomRef.current = false;
		lastScrollTopRef.current = node.scrollTop;
		setShowBackToBottom(true);
		return true;
	}, [disclosureScope]);
	// Virtualized restore refinement: the anchor can exist in the loaded timeline
	// while sitting outside the mounted window. The switch lands at the bottom
	// first (coherent paint), then moves the window after paint and applies the
	// saved offset once the row mounts. User input cancels; the loop is bounded.
	function schedulePendingRestore() {
		const pending = pendingRestoreRef.current;
		if (!pending) return;
		pending.frame = requestAnimationFrame(() => {
			const current = pendingRestoreRef.current;
			if (current !== pending) return;
			if (applyReadingRow(current.saved)) { pendingRestoreRef.current = null; viewport.release(current.token); return; }
			if (current.tries === 0 && virtualizeRef.current && current.saved.messageId) {
				const index = timelineRef.current?.entries.findIndex((entry) => entryContainsMessage(entry, current.saved.messageId!)) ?? -1;
				if (index >= 0) virtualizerRef.current.scrollToIndex(index, { align: 'start' });
			}
			current.tries += 1;
			if (current.tries < 90) { schedulePendingRestore(); return; }
			pendingRestoreRef.current = null;
			viewport.release(current.token);
		});
	}
	const scrollToRow = useCallback((id: string) => {
		const transcript = scrollRef.current;
		if (!transcript) return false;
		const row = transcript.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`) ?? transcript.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(id)}"]`);
		if (!row || row.closest('[inert],[hidden],[aria-hidden="true"]')) return false;
		// Scroll ONLY the transcript container: native scrollIntoView also walks
		// every scrollable ancestor, dragging the composer column and app body
		// along with the jump (viewport-equivalent of block: 'center').
		const bounds = transcript.getBoundingClientRect();
		const rowRect = row.getBoundingClientRect();
		const target = transcript.scrollTop + rowRect.top - bounds.top - Math.max(0, (bounds.height - rowRect.height) / 2);
		transcript.scrollTop = Math.max(0, Math.min(target, transcript.scrollHeight - transcript.clientHeight));
		setShowBackToBottom(transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight > BOTTOM_THRESHOLD);
		return true;
	}, [disclosureScope]);

	const jumpToMessage = useCallback((id: string) => {
		cancelPendingJump();
		cancelPendingRestore();
		const transcript = scrollRef.current;
		if (!transcript) return;
		cancelScrollAnimation();
		followsBottomRef.current = false;
		readingAnchor.current = null;
		setRevealMessage(previous => ({ id, request: (previous?.request ?? 0) + 1, visit: disclosureVisit }));
		if (virtualize) {
			const index = timelineRef.current?.entries.findIndex((entry) => entryContainsRow(entry, id)) ?? -1;
			if (index >= 0) virtualizer.scrollToIndex(index, { align: 'center' });
		}
		// Wait for disclosure/virtual rows to mount, keeping only the latest target.
		const pending = { frame: 0 };
		pendingJumpRef.current = pending;
		pending.frame = requestAnimationFrame(() => {
			if (pendingJumpRef.current !== pending) return;
			pending.frame = requestAnimationFrame(() => {
				if (pendingJumpRef.current !== pending) return;
				pendingJumpRef.current = null;
				scrollToRow(id);
			});
		});
	}, [cancelPendingJump, cancelPendingRestore, virtualize, virtualizer, scrollToRow, disclosureVisit]);
	useLayoutEffect(() => cancelPendingJump, [cancelPendingJump, disclosureVisit, cwd, sessionId, sessionPath, historyGeneration, sessionLoading]);

	useEffect(() => {
		// Closed or empty searches need no delayed jump or frame cleanup.
		if (!findOpen || !activeFind) return;
		const rowId = activeFindId ?? activeFindTurnId;
		if (rowId) jumpToMessage(rowId);
		let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => {
			const node = scrollRef.current; if (!node) return;
			if (outputHit) {
				const mark = node.querySelector('[data-find-output-active]');
				if (mark) {
					// Expanding an earlier result can produce a bottom-pinned scroll
					// event during the two mount frames. It must not undo this jump.
					followsBottomRef.current = false;
					readingAnchor.current = null;
					const range = document.createRange();
					range.selectNodeContents(mark);
					revealTranscriptRange(range, node);
				}
				return;
			}
			const range = paintTranscriptMatches(node, conversationQuery, activeFindId, activeFind?.kind === 'message' ? activeFind.ordinal : 0, useChatStore.getState().status === 'busy');
			if (range) revealTranscriptRange(range, node);
		}); });
		return () => cancelAnimationFrame(frame);
	}, [activeFind?.key, activeFindTurnId, findQuery, findOpen, findScope]);
	const findClearedRef = useRef(true);
	useLayoutEffect(() => {
		// An empty query only needs one clear pass; skip the rescan while find stays closed.
		if (!conversationQuery.trim() && findClearedRef.current) return;
		findClearedRef.current = !conversationQuery.trim();
		if (scrollRef.current) paintTranscriptMatches(scrollRef.current, conversationQuery, activeFindId, activeFind?.kind === 'message' ? activeFind.ordinal : 0, agentStatus === 'busy');
	});

	useLayoutEffect(() => {
		if (followsBottomRef.current && scrollRef.current) {
			lastScrollTopRef.current = pinTranscriptBottom(scrollRef.current);
		}
	}, [messages, activities, runs, fileChanges, error, awaitingResponse]);

	// A settled turn re-publishes the visible window so live rows swap to persisted
	// entry ids. The row the reader anchored on can change identity without moving
	// (zcode: content commits never move the reader), so re-derive the anchor from the
	// live DOM before it is saved; otherwise the dead id later fails to restore and
	// forces a jump to the bottom on reopen.
	useLayoutEffect(() => {
		if (viewport.restoring) return;
		const anchor = readingAnchor.current;
		if (!anchor?.messageId || messages.some((message) => message.id === anchor.messageId)) return;
		const node = scrollRef.current;
		if (!node) return;
		const top = node.getBoundingClientRect().top;
		let position: ReadingPosition | null = null;
		for (const row of node.querySelectorAll<HTMLElement>('[data-message-id]')) {
			if (row.closest('[inert],[hidden],[aria-hidden="true"]')) continue;
			const rect = row.getBoundingClientRect();
			if (rect.bottom <= top) continue;
			position = { messageId: row.dataset.messageId ?? null, offset: rect.top - top, followsBottom: anchor.followsBottom };
			break;
		}
		readingAnchor.current = position;
	}, [messages]);

	useLayoutEffect(() => {
		const list = messageListRef.current;
		if (!list) return;
		// Disclosure transitions keep changing layout after the data update.
		let frame: number | null = null;
		const observer = new ResizeObserver(() => {
			// Scrolling can mount and measure virtual rows. Let this observer delivery finish first.
			if (frame !== null) return;
			frame = requestAnimationFrame(() => {
				frame = null;
				const node = scrollRef.current;
				if (!node) return;
				if (followsBottomRef.current) lastScrollTopRef.current = pinTranscriptBottom(node);
				else if (!viewport.restoring && readingAnchor.current?.messageId) {
					const row = node.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(readingAnchor.current.messageId)}"]`);
					if (row && !row.closest('[inert],[hidden],[aria-hidden="true"]')) {
						const delta = row.getBoundingClientRect().top - node.getBoundingClientRect().top - readingAnchor.current.offset;
						if (Math.abs(delta) > .5) node.scrollTop += delta;
					}
				}
				setShowBackToBottom(node.scrollHeight - node.scrollTop - node.clientHeight > BOTTOM_THRESHOLD);
			});
		});
		observer.observe(list);
		if (changesRegionRef.current) observer.observe(changesRegionRef.current);
		if (scrollRef.current) observer.observe(scrollRef.current);
		return () => { observer.disconnect(); if (frame !== null) cancelAnimationFrame(frame); };
	}, [isEmpty, disclosureScope]);

	// Reading-position restore on conversation switches (zcode ConversationTimeline
	// restoreScrollMemory): one synchronous scrollTop write in the same commit that
	// swaps the transcript. The old path chased the anchor through RPC history pages
	// and then scrollIntoView'd to it via animation frames — the reader saw bottom,
	// shaking prepends, a centered jump and an offset nudge, i.e. the transcript
	// "jumping around" on every sidebar click.
	useLayoutEffect(() => {
		const searchOwnsRestore = searchTarget?.sessionPath === sessionPath && handledSearchRequest.current !== searchTarget.requestId;
		const canRestore = contentSessionPath !== null && !keepOverConversation && !searchOwnsRestore;
		const previous = restoredReading.current;
		const layoutChanged = previous?.scope === disclosureScope && previous.virtual !== virtualize;
		// A target preview already restored this exact transcript. reset and a
		// matching ready change runtime metadata, not the reader's viewport.
		if (canRestore && previous?.scope === disclosureScope && previous.revision === timelineRevision && !layoutChanged) return;
		restoredReading.current = canRestore ? { scope: disclosureScope, revision: timelineRevision, virtual: virtualize } : null;
		// Adding a turn or an older page can swap the row layout in the same session.
		// Keep the live anchor, unless a search/jump already owns the viewport.
		if (layoutChanged && (pendingJumpRef.current || (viewport.restoring && !pendingRestoreRef.current))) return;
		const layoutAnchor = layoutChanged && !followsBottomRef.current ? readingAnchor.current : null;
		cancelScrollAnimation(); locationRequest.current?.abort(); setLocationStatus(null); setLocationTarget(null); readingAnchor.current = null;
		cancelPendingRestore();
		lastScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
		memoryKeyRef.current = memoryKey;
		// Don't write scroll offsets into a keep-over transcript or a search-owned view.
		if (!canRestore) return;
		const saved = layoutChanged ? layoutAnchor : readReading(memoryKey) ?? recentReading(contentCwd, contentSessionPath)?.position;
		followsBottomRef.current = saved?.followsBottom ?? true;
		setShowBackToBottom(!followsBottomRef.current);
		const node = scrollRef.current;
		if (!node) return;
		if (!saved || saved.followsBottom || !saved.messageId) { lastScrollTopRef.current = pinTranscriptBottom(node); return; }
		// The committed rows render in this same commit (ready and the keep-warm preview
		// swap messages atomically), so a mounted anchor restores with a single
		// pre-paint write — no flash of the bottom before the remembered position.
		if (applyReadingRow(saved)) return;
		// The anchor is outside the loaded window (long session, cold cache): land at
		// the bottom like zcode's clamped restore. The replaced RPC page-chase
		// reloaded history with uncompensated prepends and then jumped — exactly the
		// jumping the switch fix removes.
		lastScrollTopRef.current = pinTranscriptBottom(node);
		followsBottomRef.current = true;
		setShowBackToBottom(false);
		const anchorId = saved.messageId;
		if (anchorId && (timelineRef.current?.entries.some((entry) => entryContainsMessage(entry, anchorId)) ?? false)) {
			// The anchor exists in the loaded (virtualized) timeline but is not mounted;
			// refine after the first paint.
			pendingRestoreRef.current = { saved, tries: 0, frame: 0, token: viewport.own() };
			schedulePendingRestore();
		}
	}, [contentCwd, contentSessionPath, disclosureScope, keepOverConversation, sessionId, sessionPath, historyGeneration, sessionLoading, virtualize, applyReadingRow, cancelPendingRestore, viewport]);
	useLayoutEffect(() => {
		const previous = memoryIdentity.current;
		if (previous.scope === disclosureScope && previous.historyGeneration === historyGeneration && readingAnchor.current && !viewport.restoring) saveReading(memoryKey, readingAnchor.current);
		memoryKeyRef.current = memoryKey; memoryIdentity.current = { scope: disclosureScope, historyGeneration };
	}, [memoryKey, disclosureScope, historyGeneration, viewport]);

	useLayoutEffect(() => {
		// Empty drafts can scroll as a whole; clear that offset when the dock moves.
		if (bodyRef.current) bodyRef.current.scrollTop = 0;
	}, [isEmpty, sessionId]);

	const jumpRef = useRef(jumpToMessage); jumpRef.current = jumpToMessage;
	const locate = useCallback((id: string, snippet?: string) => {
		locationRequest.current?.abort(); const controller = new AbortController(); locationRequest.current = controller;
		cancelPendingRestore();
		setLocationTarget({ id, snippet });
		followsBottomRef.current = false; const token = viewport.own(); setLocationStatus('loading');
		void locateHistoryMessage(id, controller.signal, snippet).then((found) => {
			if (controller.signal.aborted) return;
			viewport.release(token); setLocationStatus(found ? null : 'missing');
			if (found) { jumpRef.current(found); setHighlightedMessage({ sessionPath: useChatStore.getState().sessionPath ?? '', messageId: found, requestId: Date.now() }); }
		});
	}, [viewport, disclosureScope]);
	useEffect(() => {
		if (sessionLoading || !searchTarget || searchTarget.sessionPath !== sessionPath || handledSearchRequest.current === searchTarget.requestId) return;
		handledSearchRequest.current = searchTarget.requestId;
		locate(searchTarget.messageId, searchTarget.snippet);
	}, [searchTarget, sessionPath, sessionLoading, locate]);
	useEffect(() => {
		if (!highlightedMessage) return;
		const timer = window.setTimeout(() => setHighlightedMessage(null), 3000);
		return () => window.clearTimeout(timer);
	}, [highlightedMessage]);

	function handleScroll() {
		const node = scrollRef.current;
		if (!node) return;
		// Loading swaps the transcript content and clamps scrollTop; the resulting
		// events are layout noise, not reading intent.
		if (viewport.restoring || sessionLoading) return;
		const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight <= BOTTOM_THRESHOLD;
		if (scrollAnimationRef.current === null) {
			// Sending a message resizes the composer and appends rows, so a view that
			// was pinned to the bottom can transiently sit past BOTTOM_THRESHOLD with
			// its scrollTop unchanged. resolveFollowsBottom keeps that transient from
			// cancelling bottom-following: only an actual upward scroll breaks it,
			// and arriving near the bottom re-arms it.
			followsBottomRef.current = resolveFollowsBottom(followsBottomRef.current, nearBottom, node.scrollTop, lastScrollTopRef.current);
		}
		lastScrollTopRef.current = node.scrollTop;
		const follows = followsBottomRef.current;
		setShowBackToBottom(!nearBottom);
		// Save before navigation or history loading can replace the visible rows.
		const top = node.getBoundingClientRect().top;
	let position: ReadingPosition = { messageId: null, offset: 0, followsBottom: follows };
		for (const row of node.querySelectorAll<HTMLElement>('[data-message-id]')) {
			if (row.closest('[inert],[hidden],[aria-hidden="true"]')) continue;
			const rect = row.getBoundingClientRect();
			if (rect.bottom <= top) continue;
			position = { messageId: row.dataset.messageId ?? null, offset: rect.top - top, followsBottom: follows };
			break;
		}
		// A scroll over cleared content has no anchor row; never overwrite a real
		// remembered position with a null placeholder (12).
		if (!position.messageId) return;
		readingAnchor.current = position;
		saveReading(memoryKeyRef.current, position);
		// Long sessions fetch the next older slice as the reader approaches the top.
		if (hasOlderHistory && !loadingOlder && node.scrollTop < LOAD_OLDER_TRIGGER_PX) void loadOlderMessages();
	}

	// Direct user interaction with the transcript cancels programmatic motion and any
	// pending restore refinement: the reader takes ownership of the view (zcode
	// user-scroll cancels pendingDetachedScrollRestore).
	function cancelUserScrollOwnership() {
		cancelScrollAnimation();
		cancelPendingRestore();
	}

	function scrollToBottom() {
		cancelPendingJump();
		cancelPendingRestore();
		const node = scrollRef.current;
		if (!node) return;
		cancelScrollAnimation();
		const start = node.scrollTop;
		const finish = () => {
			scrollAnimationRef.current = null;
			followsBottomRef.current = true;
			lastScrollTopRef.current = pinTranscriptBottom(node);
			setShowBackToBottom(false);
		};
		if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || node.scrollHeight - node.clientHeight - start <= BOTTOM_THRESHOLD) {
			finish();
			return;
		}
		// Keep stream/layout updates from jumping ahead of the scroll animation.
		followsBottomRef.current = false;
		const started = performance.now();
		const tick = (now: number) => {
			const progress = Math.min(1, (now - started) / SCROLL_TO_BOTTOM_DURATION);
			if (progress >= 1) { finish(); return; }
			const target = Math.max(0, node.scrollHeight - node.clientHeight);
			node.scrollTop = start + (target - start) * (1 - (1 - progress) ** 3);
			scrollAnimationRef.current = requestAnimationFrame(tick);
		};
		scrollAnimationRef.current = requestAnimationFrame(tick);
	}



	// Regeneration rewinds to the latest user turn; offered only on the last reply while idle (3.4).
	let lastReplyId: string | null = null;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const message = messages[i]!;
		if (message.role === 'user') break;
		if (message.role === 'assistant' && (message.text.trim() || message.status === 'error')) { lastReplyId = message.id; break; }
	}
	const canRegenerateLatest = agentStatus === 'idle' && lastReplyId !== null;
	const runsById = useMemo(() => new Map(runs.map(run => [run.id, run])), [runs]);
	const highlightedId = activeFindId ?? (highlightedMessage?.sessionPath === sessionPath ? highlightedMessage.messageId : null);
	// Plugin notices pop above the composer instead of joining the transcript.
	const renderEntry = (entry: ConversationTimelineEntry): ReactNode => {
		const switchers = switchersAfter(entry);
		const run = entry.kind === 'turn' && entry.runId !== undefined ? runsById.get(entry.runId) : undefined;
		const content = entry.kind === 'message'
		? (messages[entry.index]!.systemKind === 'extension-notice' ? null : <MessageItem
			message={messages[entry.index]!}
			highlighted={(highlightedMessage?.sessionPath === sessionPath && highlightedMessage.messageId === entry.id) || activeFindId === entry.id}
			findMatch={findOpen && entry.id !== activeFindId && findMatchSet.has(entry.id)}
			showHeading={entry.showAssistantHeading}
			canRegenerate={canRegenerateLatest && entry.id === lastReplyId}
		/>)
		: <ConversationTurn entry={entry} messages={messages} activities={activities}
			presentedFiles={!keepOverConversation && entry.lastForRun && entry.runId ? deliveries.get(entry.runId) : undefined}
			run={run} changes={entry.runId && entry.lastForRun ? changesByRun.get(entry.runId) : undefined} changesReview={openChangesReview} legacyRunning={!run && agentStatus === 'busy' && entry === timeline.at(-1)}
			highlightedId={highlightedId}
			findIds={findOpen ? findMatchSet : EMPTY_FIND_IDS} query={conversationQuery} reveal={revealMessage?.visit === disclosureVisit ? revealMessage : null}
			outputHit={outputHit?.turnId === entry.id ? outputHit : undefined}
			findTurnIds={findOpen ? findTurnIds : undefined} activeFindTurnId={activeFindTurnId}
			canRegenerateId={canRegenerateLatest && lastReplyId !== null && entryContainsMessage(entry, lastReplyId) ? lastReplyId : null} />;
		const leading = entry === timeline[0] ? leadingSwitchers : null;
		// Always the same keyed wrapper, so a switcher appearing below a row after an
		// edit never changes the row's element type (which would remount the message).
		return <Fragment key={`${disclosureScope}:${entry.kind}:${entry.id}`}>{leading}{content}{switchers}</Fragment>;
	};

	return (
		<JumpToMessageContext.Provider value={jumpToMessage}>
		<main className={`pd-main${settledEmpty ? ' is-empty' : ''}${compact ? ' is-compact' : ''}`}>
			{historyControls && <div className="pd-compact-controls">{historyControls}</div>}
			{active && recordView && <Suspense fallback={null}><SessionRecordsPanel key={sessionPath ?? sessionId} initial={recordView} /></Suspense>}

			<div className={`pd-chat-review-layout${changesReview && reviewItems.length > 0 ? ' has-changes' : ''}`}>
			<div className="pd-chat-review-conversation">
			<SubagentWorkspace>
			<div className="pd-conversation-surface">
			<div ref={bodyRef} className={`pd-conversation-body${settledEmpty ? ' is-empty' : ''}${extensionRequestPending ? ' has-extension-request' : ''}`}>
				<div className="pd-chat-content">
					{/* zcode-style slim switch indicator: overlays the kept conversation instead of blanking it. */}
					{!isEmpty && layoutPending && <SessionSwitchingBar />}
					{findOpen && <div className="pd-transcript-find-anchor">
						<TranscriptFind
							query={findQuery}
							onQueryChange={(query) => { setFindQuery(query); setFindKey(null); }}
							focusRequest={findFocusTick}
							index={matchCount > 0 ? Math.min(findIndex, matchCount - 1) : null}
							total={matchCount}
							outputTruncated={outputMatches?.truncated}
							loadedMessages={messages.length}
							hasOlder={hasOlderHistory}
							loadingOlder={loadingOlder}
							onLoadOlder={() => { void loadOlderMessages(); }}
							onStep={(delta) => {
								if (findScope === 'changes') { stepChangesFind(delta); return; }
								if (!matchCount) return;
								const next = stepFindIndex(findIndex, matchCount, delta);
								setFindKey((outputMatches ?? findMatches).at(next)!.key);
							}}
							scope={findScope}
							onScopeChange={(next) => {
								setFindScope(next);
								setFindKey(null);
								setChangesFindFile(-1);
							}}
							hasChanges={changesFindable}
							changesSummary={changesFind ? { files: changesFind.files.length, total: changesFind.total } : null}
							onClose={closeFind}
						/>
					</div>}
					{locationStatus && <div className="pd-conversation-location" role="status">{c(locationStatus === 'loading' ? 'locating' : 'missing')}{locationStatus === 'missing' && locationTarget && <button type="button" onClick={() => locate(locationTarget.id, locationTarget.snippet)}>{c('retry')}</button>}</div>}
					<TranscriptSearchContext.Provider value={findOpen && findScope === 'conversation' ? findQuery : ''}>
					<ConversationDisclosureProvider scope={disclosureScope}>
					<div ref={scrollRef} className={`pd-transcript${keepOverConversation && !isEmpty ? ' is-keep-over' : ''}` + (outputHit ? ' is-finding-output' : '')} onScroll={handleScroll} onWheel={cancelUserScrollOwnership} onTouchStart={cancelUserScrollOwnership} onPointerDown={cancelUserScrollOwnership} onKeyDown={(event) => {
						if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) cancelUserScrollOwnership();
					}}>
						{/* zcode no-blank-out: the previous conversation stays visible while the target loads; the full-screen placeholder is only for the very first load when there is no previous content to keep showing. */}
						{isEmpty ? (sessionLoading ? <SessionLoading /> : <EmptyState />) : (
							<div ref={messageListRef} className="pd-message-list" style={virtualize ? { display: 'block', position: 'relative', height: `${virtualizer.getTotalSize()}px` } : undefined}>
								{virtualize && hasOlderHistory && <div className="pd-load-older" role="status"><ActivityLabel active={loadingOlder}>{t(loadingOlder ? 'chat.loadingOlder' : 'chat.hasOlder')}</ActivityLabel></div>}
								{virtualize
									? virtualizer.getVirtualItems().map((item) => (
										<div className="pd-virtual-row" key={item.key} ref={virtualizer.measureElement} data-index={item.index} style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` }}>
											{renderEntry(timeline[item.index]!)}
										</div>
									))
									: timeline.map((entry) => renderEntry(entry))}
							</div>
						)}
							{/* Submitted-while-busy inputs show as pending bubbles until the SDK consumes them. */}
							<div ref={changesRegionRef} className="pd-transcript-end pd-transcript-changes">{!sessionLoading && agentStatus !== 'busy' && legacyChanges.length > 0 && <ChangesCard key={`legacy:${disclosureScope}`} items={legacyChanges} scope={{ kind: 'conversation' }} variant="conversation" review={openChangesReview} />}</div>
						{awaitingResponse && <div className="pd-transcript-end"><div className="pd-message-column"><div className="pd-response-pending" role="status"><ActivityLabel active>{t('message.preparing')}</ActivityLabel></div></div></div>}
						{error && <div className="pd-transcript-end">
							{navigationError
								? <div className="pd-error-banner" role="alert"><strong>{t('navigation.error')}</strong><span>{error}</span></div>
								: <RunStatusBar onOpenModelManagement={() => onOpenModelManagement({ kind: 'manage' })} />}
						</div>}
						{!error && <div className="pd-transcript-end"><RunStatusBar onOpenModelManagement={() => onOpenModelManagement({ kind: 'manage' })} /></div>}
					</div>
					</ConversationDisclosureProvider>
					</TranscriptSearchContext.Provider>
					<button type="button" className={`pd-back-to-bottom${showBackToBottom ? ' is-visible' : ''}`} aria-label={t('chat.backToBottom')} aria-hidden={!showBackToBottom} tabIndex={showBackToBottom ? 0 : -1} onClick={showBackToBottom ? scrollToBottom : undefined}>
						{agentStatus === 'busy' ? <span className="pd-back-to-bottom-dots" aria-hidden="true"><span /><span /><span /></span> : <Icon name="arrowDown" width="20" height="20" />}
					</button>
				</div>
				{!isEmpty && !sessionLoading && <ConversationRail key={disclosureScope} active={active} messages={messages} getScrollElement={getScrollElement} markedIds={railMarkedIds ?? undefined} onJumpToMessage={jumpToMessage} />}
				<div className="pd-conversation-footer">
					<GoalBeacon />
					{!sideChat && <ProjectOfferBar />}
					{/* Panes, side chats and the pai window have no conversation summary to list these in. */}
					{compact && <CompactBackgroundTasks />}
					<ExtensionWidgets placement="aboveEditor" />
					<Composer header={showProjectBar ? <ComposerContextBar /> : undefined} onOpenModelManagement={onOpenModelManagement} />
					<ExtensionWidgets placement="belowEditor" />
				</div>
			</div>
			<ConversationSummaryDock reviewOpen={changesReview !== null && reviewItems.length > 0}
				draftScope={settledEmpty && !hasSummaryTasks ? disclosureScope : null} />
			</div>
			</SubagentWorkspace>
			</div>
			{changesReview !== null && reviewItems.length > 0 && <ChangesPanel
				items={reviewItems} diffs={reviewPanelDiffs} requestId={changesReview.requestId}
				scopeLabel={t(changesReview.scope.kind === 'turn' ? 'composerChanges.thisTurn' : 'composerChanges.thisConversation')}
				initialPath={changesReview.path} returnFocus={changesReview.trigger}
				getReturnFocus={() => document.querySelector<HTMLElement>('.pd-conversation-changes .pd-changes-card-main') ?? document.querySelector<HTMLTextAreaElement>('.pd-composer-shell textarea')}
				onClose={() => setChangesReview(null)} />}
			</div>

		</main>
		</JumpToMessageContext.Provider>
	);
}
