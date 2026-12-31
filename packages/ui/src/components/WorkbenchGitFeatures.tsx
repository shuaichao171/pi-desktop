import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { GitDeliveryPreview, TaskWorktree, UiFileCheckpoint, WorkbenchFeaturesBridge } from '@pidesktop/shared/workbenchFeatures';
import { useChatStore } from '../store';
import { gitTasks, openTaskWorktree, runCreateWorktreeInBackground, runDeliveryPushInBackground, runDraftPrInBackground } from '../gitTasks';
import { WorkbenchTextView } from './WorkbenchTextView';
import { Icon } from './Icons';
import './workbenchFeatures.css';
import { formatDate } from '../dateFormat';
import { useT } from '../i18n';
type View = 'checkpoint' | 'worktree' | 'delivery';
export interface WorkbenchGitFeatureOpenRequest {
  requestId: number;
  view: 'delivery' | 'worktree';
  /** A persistent trigger, so closing the dialog can restore focus. */
  anchor: HTMLElement;
}
export interface WorkbenchGitFeaturesProps {
  openRequest?: WorkbenchGitFeatureOpenRequest | null;
  hideToolbar?: boolean;
  onRequestClose?(): void;
}
function CheckpointEntry({ file, label }: { file: UiFileCheckpoint['files'][number]; label: string }) {
  const [expanded, setExpanded] = useState(false);
  // Closed native details still mount React children. Avoid building rows
  // and scheduling syntax analysis for every file in the checkpoint.
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>
      <Icon name="chevronRight" width="14" height="14" />
      <span className="pd-checkpoint-file">{file.path}</span>
      <span className={`pd-checkpoint-status is-${file.status}`}>{label}</span>
    </summary>
    {file.reason && <p className="pd-checkpoint-reason">{file.reason}</p>}
    {expanded && file.diff && <WorkbenchTextView diff text={file.diff} path={file.path} />}
  </details>;
}

export function WorkbenchGitFeatures({ openRequest, hideToolbar = false, onRequestClose }: WorkbenchGitFeaturesProps = {}) {
  const { t, locale } = useT();
  const bridge = useChatStore(state => state.bridge), cwd = useChatStore(state => state.cwd), status = useChatStore(state => state.status), sessionId = useChatStore(state => state.sessionId);
  const api = bridge as (typeof bridge & WorkbenchFeaturesBridge), dialog = useRef<HTMLDialogElement>(null), trigger = useRef<HTMLElement | null>(null), lock = useRef(false), generation = useRef(0);
  const [view, setView] = useState<View | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [checkpoint, setCheckpoint] = useState<UiFileCheckpoint | null>(null), [worktrees, setWorktrees] = useState<TaskWorktree[]>([]), [delivery, setDelivery] = useState<GitDeliveryPreview | null>(null);
  const [ref, setRef] = useState('HEAD'), [branch, setBranch] = useState(''), [remote, setRemote] = useState(''), [base, setBase] = useState('main'), [title, setTitle] = useState(''), [body, setBody] = useState('');
  const [, setGitTaskVersion] = useState(() => gitTasks.getVersion());
  const handledRequest = useRef<number | null>(null), closeRequestRef = useRef(onRequestClose), contextRef = useRef({ cwd, bridge, sessionId });
  closeRequestRef.current = onRequestClose;
  useEffect(() => {
    setGitTaskVersion(gitTasks.getVersion());
    return gitTasks.subscribe(() => setGitTaskVersion(gitTasks.getVersion()));
  }, []);
  useEffect(() => () => { handledRequest.current = null; }, []);
  const worktreeInFlight = Boolean(cwd && gitTasks.isWorktreeBusy(cwd, branch.trim() || undefined));
  const deliveryPushInFlight = Boolean(delivery && remote && gitTasks.isDeliveryPushBusy(delivery.cwd, delivery.branch, remote));
  const draftPrInFlight = Boolean(delivery && remote && gitTasks.isDraftPrBusy(delivery.cwd, delivery.branch, remote));
  function close() { setView(null); setCheckpoint(null); if (openRequest) closeRequestRef.current?.(); }
  useEffect(() => {
    const previous = contextRef.current;
    const changed = previous.cwd !== cwd || previous.bridge !== bridge || previous.sessionId !== sessionId;
    contextRef.current = { cwd, bridge, sessionId };
    generation.current++; setView(null); setCheckpoint(null); setBusy(false); lock.current = false;
    if (changed && handledRequest.current !== null) closeRequestRef.current?.();
    return () => { generation.current++; };
  }, [cwd, bridge, sessionId]);
  useEffect(() => { const element = dialog.current; if (!view || !element) return; element.showModal(); return () => { element.close(); if (trigger.current?.isConnected && !trigger.current.closest('[inert]')) trigger.current.focus(); }; }, [view]);
  const run = async (work: (current: () => boolean) => Promise<void>) => { if (lock.current) return; lock.current = true; setBusy(true); setError(''); const token = generation.current, current = () => token === generation.current && useChatStore.getState().cwd === cwd && useChatStore.getState().bridge === bridge && useChatStore.getState().sessionId === sessionId; try { await work(current); } catch (reason) { if (current()) setError(String(reason)); } finally { if (current()) { lock.current = false; setBusy(false); } } };
  async function open(next: View, element: HTMLElement) {
    if (!api || lock.current) return; trigger.current = element; setView(next); setError(''); setNotice(''); setCheckpoint(null); setDelivery(null);
    await run(async current => {
      if (next === 'checkpoint') { const result = await api.getFileCheckpoint(); if (current()) setCheckpoint(result); }
      if (next === 'worktree') { const result = await api.listTaskWorktrees(); if (current()) { setWorktrees(result); setBranch(`codex/task-${Date.now().toString(36)}`); } }
      if (next === 'delivery') { const result = await api.getGitDeliveryPreview(cwd); if (current()) { setDelivery(result); setRemote(result.remotes.find(item => item.name === 'origin')?.name ?? result.remotes[0]?.name ?? ''); } }
    });
  }
  useEffect(() => {
    if (!openRequest || handledRequest.current === openRequest.requestId || lock.current) return;
    if (!api || !cwd) { closeRequestRef.current?.(); return; }
    handledRequest.current = openRequest.requestId;
    void open(openRequest.view, openRequest.anchor);
    // A request received while busy is handled when the current operation finishes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest?.requestId, busy, api, cwd]);
  async function enter(item: TaskWorktree) {
    if (!api || !bridge) return;
    await openTaskWorktree(api, bridge, item);
    close();
  }
  return <>
    {!hideToolbar && <div className="pd-feature-toolbar">{(['checkpoint', 'worktree', 'delivery'] as View[]).map(kind => <button type="button" key={kind} data-feature={kind} disabled={!cwd || busy} onClick={event => void open(kind, event.currentTarget)}><Icon name={kind === 'checkpoint' ? 'rotateCcw' : kind === 'worktree' ? 'gitBranch' : 'arrowUp'} width="13" height="13" /><span>{t(kind === 'checkpoint' ? 'gitFeatures.checkpoint' : kind === 'worktree' ? 'gitFeatures.worktreeTask' : 'gitFeatures.delivery')}</span></button>)}</div>}
    {view && createPortal(<dialog className="pd-feature-dialog" ref={dialog} aria-modal="true" onCancel={event => { event.preventDefault(); if (!busy) close(); }} onKeyDown={event => event.stopPropagation()}>
      <header><h2>{t(view === 'checkpoint' ? 'gitFeatures.checkpointTitle' : view === 'worktree' ? 'gitFeatures.worktreeTask' : 'gitFeatures.deliveryTitle')}</h2><button type="button" disabled={busy} onClick={close}>{t('gitFeatures.close')}</button></header><p className="pd-feature-path">{cwd}</p>
      {error && <p role="alert" className="pd-workbench-error">{error}</p>}{notice && <p role="status">{notice}</p>}{busy && <p role="status">{t(view === 'checkpoint' && checkpoint ? 'gitFeatures.applyingRewind' : view === 'checkpoint' ? 'gitFeatures.previewingRewind' : 'gitFeatures.working')}</p>}
      {view === 'checkpoint' && <>{!busy && !checkpoint && <p>{t('gitFeatures.noCheckpoint')}</p>}{checkpoint && (() => {
        // zcode ConversationFileRewindDialog: files are grouped into what will
        // be reverted, what is left behind (each with its reason), and what is
        // already back; the confirm gate mirrors canApply.
        const safe = checkpoint.files.filter(file => file.status === 'ready');
        const skipped = checkpoint.files.filter(file => file.status === 'conflict' || file.status === 'uncovered');
        const done = checkpoint.files.filter(file => file.status === 'restored');
        const statusLabel = { ready: t('gitFeatures.statusReady'), conflict: t('gitFeatures.statusConflict'), uncovered: t('gitFeatures.statusUncovered'), restored: t('gitFeatures.statusRestored') };
        const kindLabel = { added: t('gitFeatures.kindAdded'), deleted: t('gitFeatures.kindDeleted'), modified: t('gitFeatures.kindModified') };
        const tier = (title: string, files: typeof checkpoint.files, tone: string) => files.length ? <div className={`pd-checkpoint-tier is-${tone}`}>
          <h3>{t('gitFeatures.tierTitle', { title, count: files.length })}</h3>
          {files.map(file => <CheckpointEntry key={file.path} file={file} label={`${statusLabel[file.status]} · ${kindLabel[file.kind]}`} />)}
        </div> : null;
        return <><p>{formatDate(checkpoint.completedAt, locale, { time: true })} · {t(checkpoint.restored ? 'gitFeatures.undone' : 'gitFeatures.keepIndex')}</p>{checkpoint.warning && <p>{checkpoint.warning}</p>}{checkpoint.recovery && <p role="alert">{checkpoint.recovery}</p>}
        {tier(t('gitFeatures.tierSafe'), safe, 'safe')}
        {tier(t('gitFeatures.tierSkipped'), skipped, 'skipped')}
        {tier(t('gitFeatures.tierDone'), done, 'done')}
        {!checkpoint.files.length && <p>{t('gitFeatures.noFiles')}</p>}
        <button type="button" disabled={busy || status !== 'idle' || checkpoint.restored || !checkpoint.recovery && (!safe.length || checkpoint.files.some(file => file.status === 'conflict'))} onClick={() => void run(async current => { const result = await api!.rewindFileCheckpoint({ id: checkpoint.id, version: checkpoint.version }); if (!current()) return; setCheckpoint(result); setNotice(t(result.restored ? 'gitFeatures.restored' : 'gitFeatures.recovered')); })}>{t(checkpoint.recovery ? 'gitFeatures.resumeRecovery' : 'gitFeatures.confirmUndo')}</button></>;
      })()}</>}
      {view === 'worktree' && <><p>{t('gitFeatures.worktreeHint')}</p><form onSubmit={event => { event.preventDefault(); const targetRef = ref.trim(), targetBranch = branch.trim(); if (busy || !api || !bridge || !targetRef || !targetBranch || gitTasks.isWorktreeBusy(cwd, targetBranch)) return; close(); void runCreateWorktreeInBackground({ api, bridge, cwd, ref: targetRef, branch: targetBranch }); }}><label>{t('gitFeatures.startRef')}<input value={ref} onChange={event => setRef(event.target.value)} disabled={busy} required /></label><label>{t('gitFeatures.newBranch')}<input value={branch} onChange={event => setBranch(event.target.value)} disabled={busy} required /></label><button type="submit" disabled={busy || worktreeInFlight || !ref.trim() || !branch.trim()}>{t('gitFeatures.createTask')}</button></form><h3>{t('gitFeatures.worktrees')}</h3>{worktrees.length ? worktrees.map(item => <div className="pd-feature-worktree" key={item.id}><strong>{item.branch}</strong><code>{item.cwd}</code><span>{t('gitFeatures.worktreeSource', { project: item.project, commit: item.commit.slice(0, 12) })}</span><button type="button" disabled={busy || item.missing} onClick={() => void run(() => enter(item))}>{t(item.missing ? 'gitFeatures.missingFolder' : 'gitFeatures.openTask')}</button></div>) : <p>{t('gitFeatures.noWorktrees')}</p>}</>}
      {view === 'delivery' && delivery && <><p><strong>{delivery.branch}</strong> · {delivery.head.slice(0, 12)}<br />{t('gitFeatures.upstream', { upstream: delivery.upstream || t('gitFeatures.noUpstream') })}</p><label>{t('gitFeatures.remote')}<select disabled={busy} value={remote} onChange={event => { setRemote(event.target.value); setDelivery({ ...delivery, savedPr: undefined }); }}>{delivery.remotes.map(item => <option key={item.name} value={item.name}>{item.name} · {item.url}</option>)}</select></label><button type="button" disabled={busy || deliveryPushInFlight || !remote} onClick={() => { if (busy || !api || !remote || gitTasks.isDeliveryPushBusy(delivery.cwd, delivery.branch, remote)) return; const snapshot = delivery, targetRemote = remote; close(); void runDeliveryPushInBackground({ api, delivery: snapshot, remote: targetRemote }); }}>{t('gitFeatures.push')}</button><p>{t('gitFeatures.pushHint')}</p>{delivery.savedPr && <p><a href={delivery.savedPr} target="_blank" rel="noreferrer">{t('gitFeatures.openPr')}</a></p>}<form onSubmit={event => { event.preventDefault(); const targetBase = base.trim(), targetTitle = title.trim(); if (busy || !api || !remote || !delivery.ghAvailable || !delivery.remotes.find(item => item.name === remote)?.github || !targetBase || !targetTitle || gitTasks.isDraftPrBusy(delivery.cwd, delivery.branch, remote)) return; const snapshot = delivery, targetRemote = remote, targetBody = body; close(); void runDraftPrInBackground({ api, delivery: snapshot, remote: targetRemote, base: targetBase, title: targetTitle, body: targetBody }); }}><label>{t('gitFeatures.base')}<input value={base} onChange={event => setBase(event.target.value)} disabled={busy} required /></label><label>{t('gitFeatures.prTitle')}<input value={title} onChange={event => setTitle(event.target.value)} disabled={busy} required /></label><label>{t('gitFeatures.prBody')}<textarea value={body} onChange={event => setBody(event.target.value)} disabled={busy} rows={5} /></label><button type="submit" disabled={busy || draftPrInFlight || !delivery.ghAvailable || !delivery.remotes.find(item => item.name === remote)?.github || !base.trim() || !title.trim()}>{t('gitFeatures.createPr')}</button>{!delivery.ghAvailable && <p>{t('gitFeatures.ghMissing')}</p>}</form></>}
    </dialog>, document.body)}
  </>;
}
