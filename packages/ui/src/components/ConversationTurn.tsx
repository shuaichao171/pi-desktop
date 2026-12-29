import { memo, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { UiConversationRun, UiFileChange, UiMessage, UiPresentedFile, UiToolActivity } from '@pidesktop/shared';
import { PresentedFiles } from './PresentedFiles';
import { useT } from '../i18n';
import { useMessageStreamShowReasoning } from '../messageStreamShowReasoning';
import { formatRunDuration } from '../conversationRuns';
import { turnAnswer, type ConversationTurnEntry } from '../conversationTimeline';
import { useDisclosureChoice, useDisclosureRequest } from '../conversationDisclosure';
import { ActivityDisclosure, ActivityLabel } from './ActivityDisclosure';
import { MessageItem } from './MessageItem';
import { ThinkingActivity } from './ThinkingActivity';
import { ToolActivityPanel } from './ToolActivity';
import { Icon } from './Icons';
import './conversationTurn.css';
import { ChangesCard, type ChangesReviewApi } from './ComposerChanges';
import { countToolGroup, isExplorationGroup, toolGroupSummaryParts } from '../toolGroupSummary';
import { omittedFindText, toolFindText, type ToolOutputHit } from '../transcriptFind';

/** Stable default so standalone renders (tests) skip turn-level find wiring. */
const EMPTY_FIND_SET: ReadonlySet<string> = new Set();

function RunDuration({ run }: { run: UiConversationRun }) {
  const { locale } = useT();
  const [now, setNow] = useState(Date.now);
  const running = run.status === 'running';
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running, run.id]);
  const end = running ? now : run.finishedAt;
  if (end === null || !Number.isFinite(run.startedAt) || !Number.isFinite(end)) return null;
  const elapsed = Math.max(0, end - run.startedAt);
  // The ticking text is intentionally outside a live region to avoid speaking every second.
  return <span className="pd-turn-duration" data-elapsed-ms={elapsed}>{formatRunDuration(elapsed, locale)}</span>;
}

export const ConversationTurn = memo(function ConversationTurn({ entry, messages, activities, run, changes, presentedFiles, changesReview, legacyRunning, highlightedId, findIds, query, outputHit, reveal, canRegenerateId, findTurnIds = EMPTY_FIND_SET, activeFindTurnId = null }: {
  entry: ConversationTurnEntry; messages: UiMessage[]; activities: UiToolActivity[]; run?: UiConversationRun;
  /** This run's recorded file changes; rendered as the turn's settlement card. */
  changes?: UiFileChange[];
  presentedFiles?: UiPresentedFile[];
  /** Shared review pane API (owned by ChatView). */
  changesReview: ChangesReviewApi;
  legacyRunning: boolean; highlightedId: string | null; findIds: Set<string>; query: string;
  reveal: { id: string; request: number } | null; canRegenerateId: string | null;
  /** Turns whose folded tool titles contain find hits (Claude-style folded-content find). */
  findTurnIds?: ReadonlySet<string>;
  /** The turn owning the current find hit, when that hit is a tool title. */
  activeFindTurnId?: string | null;
  outputHit?: ToolOutputHit;
}) {
  const { t, locale } = useT();
  const detailId = useId();
  const running = run ? run.status === 'running' : legacyRunning;
  const phase = running ? 'running' : 'settled';
  // An explicit choice during execution does not override automatic folding on completion.
  const [choice, setChoice] = useDisclosureChoice(`turn:${entry.id}:${phase}`);
  const consumeReveal = useDisclosureRequest(`turn:${entry.id}`);
  const answer = turnAnswer(entry, messages, running);
  const ownMessages = entry.entries.flatMap(item => item.kind === 'message' ? [messages[item.index]!] : []);
  const ownTools = entry.entries.flatMap(item => item.kind === 'tools' ? item.indices.map(index => activities[index]!) : []);
  // Plugin notices pop above the composer instead of joining the transcript, so
  // they never sit in the run's fold or split the turn.
  const [showReasoning] = useMessageStreamShowReasoning();
  const processMessages = ownMessages.filter(message => message.id !== answer?.id && message.systemKind !== 'extension-notice');
  const foldMessages = processMessages;
  const hasProcess = ownTools.length > 0 || processMessages.some(message => message.text || (showReasoning && (message.thinking || message.thinkingStatus)) || message.status === 'error') || Boolean(showReasoning && (answer?.thinking || answer?.thinkingStatus));
  // Reuse the rendered-text index. Raw Markdown and hidden thinking do not
  // describe what the find bar counted. Output search expands only its active hit.
  const searchExpands = Boolean(query.trim() && (findTurnIds.has(entry.id) || foldMessages.some(message => findIds.has(message.id))));
  const expanded = hasProcess && (Boolean(outputHit) || searchExpands || (choice ?? running));
  const mountedProcess = useRef(false);
  if (expanded) mountedProcess.current = true;
  // When the live reply is the entire process, promote it in place. Parsing
  // and mounting a second copy on completion also discards selection and focus.
  const direct = Boolean(answer && !hasProcess && mountedProcess.current && ownMessages.length === 1);
  useLayoutEffect(() => {
    // Consume the find jump so it cannot replay on a virtual remount, but
    // leave the reader's own disclosure choice intact after the query clears.
    if (reveal && ownMessages.some(message => message.id === reveal.id) && consumeReveal(reveal.request)
      && !findIds.has(reveal.id) && foldMessages.some(message => message.id === reveal.id)) setChoice(true);
    // A new navigation request opens a folded result; terminal updates still fold the run.
  }, [reveal?.request]);
  const status = run?.status ?? (running ? 'running' : ownMessages.some(message => message.status === 'error') ? 'failed' : 'completed');
  // The turn header is where tool groups are summarized: "Read 3 files · 2 searches"
  // instead of "5 tool calls" (ZCode explore grouping); exploration-only turns say so.
  const toolCounts = countToolGroup(ownTools);
  const toolSummary = toolGroupSummaryParts(toolCounts, locale).join(' · ');
  const exploring = isExplorationGroup(toolCounts) && !processMessages.some(message => message.status === 'error');
  const label = ({ running: t(exploring ? 'turn.exploring' : 'turn.working'), completed: t(exploring ? 'turn.explored' : 'turn.worked'), cancelled: t('turn.stopped'), failed: t('turn.failed'), interrupted: t('turn.interrupted') })[status];
  const failureCount = ownTools.filter(tool => tool.status === 'error').length;
  const header = <>
    <Icon name={running ? 'clock' : status === 'completed' ? 'check' : status === 'failed' ? 'close' : 'square'} width="14" height="14" />
    <ActivityLabel active={running}>{label}</ActivityLabel>
    {run && entry.lastForRun && <RunDuration run={run} />}
    {ownTools.length > 0 && <span className="pd-turn-count">{toolSummary || (t(ownTools.length === 1 ? 'turn.toolCall' : 'turn.toolCalls', { count: ownTools.length }))}</span>}
    {failureCount > 0 && <span className="pd-turn-failures">{t('turn.failureCount', { count: failureCount })}</span>}
    {hasProcess && <Icon name="chevronDown" className={`pd-chevron${expanded ? ' is-open' : ''}`} width="14" height="14" />}
  </>;
  // Legacy direct replies have no timing information: do not invent a duration or extra status row.
  const showHeader = Boolean(run) || hasProcess || running;
  // A folded turn keeps an sr-only placeholder (Claude data-find-omitted): find
  // still hits the omitted tool titles and process text, and screen readers read
  // them; the placeholder disappears once the turn expands.
  const omitted = hasProcess && !expanded ? omittedFindText([...ownTools.map(toolFindText), ...foldMessages.map(message => message.text)]) : null;
  const turnFindActive = entry.id === activeFindTurnId;
  return <section className={`pd-conversation-turn is-${status}${turnFindActive ? ' is-search-match' : ''}${!turnFindActive && findTurnIds.has(entry.id) ? ' is-find-match' : ''}`} data-run-id={entry.runId} data-turn-id={entry.id}>
    <div className="pd-message-column">
      {showHeader && (hasProcess
        ? <button type="button" className="pd-turn-summary" aria-expanded={expanded} aria-controls={detailId} onClick={() => setChoice(!expanded)}>{header}</button>
        : <div className="pd-turn-summary">{header}</div>)}
      {omitted !== null && <span className="pd-find-omitted">{t('chat.find.omittedLabel')}<span data-find-omitted>{omitted}</span></span>}
      {(hasProcess || direct) && <div className={direct ? undefined : 'pd-turn-process'}><ActivityDisclosure id={detailId} expanded={expanded || direct} plain={direct}>
        {(running || mountedProcess.current) && <div className={direct ? undefined : 'pd-turn-steps'}>{entry.entries.map(item => {
          if (item.kind === 'tools') return <ToolActivityPanel key={`tools:${item.id}`} sourceActivities={activities} indices={item.indices} outputHit={outputHit} inline />;
          const message = messages[item.index]!;
          // Plugin notices are transient popups: they are never transcript rows.
          if (message.systemKind === 'extension-notice') return null;
          if (!direct && message.id === answer?.id && !message.thinking && !message.thinkingStatus) return null;
          // Thinking and live prose share a stable position throughout the run.
          // Only the final answer moves out when the whole run has settled.
          return <div key={message.id} className={direct ? 'pd-turn-answer' : undefined}>
            {showReasoning && (message.thinking || message.thinkingStatus) && <div data-thinking-for={message.id}><ThinkingActivity message={message} /></div>}
            {(direct || message.id !== answer?.id) && <MessageItem message={message} process={!direct} hideThinking showHeading={false} hidePending highlighted={highlightedId === message.id} findMatch={findIds.has(message.id)} canRegenerate={direct && canRegenerateId === message.id} />}
          </div>;
        })}</div>}
      </ActivityDisclosure></div>}
      {answer && !direct && <div className="pd-turn-answer"><MessageItem message={answer} hideThinking hidePending showHeading={false} highlighted={highlightedId === answer.id} findMatch={findIds.has(answer.id)} canRegenerate={canRegenerateId === answer.id} /></div>}
      {!running && presentedFiles?.length ? <PresentedFiles files={presentedFiles} /> : null}
      {!running && changes && changes.length > 0 && entry.runId && <div className="pd-turn-changes"><ChangesCard items={changes} scope={{ kind: 'turn', runId: entry.runId }} variant="turn" review={changesReview} /></div>}
    </div>
  </section>;
});
