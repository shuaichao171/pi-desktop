import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { UiFileChange, UiFileDiff } from '@pidesktop/shared';
import { useT } from '../i18n';
import { useDiffParse } from '../useDiffParse';
import { FileLabel } from './FileChangePresentation';
import { Icon } from './Icons';
import './changesPanel.css';

function DiffPreview({ item, diff, wrap }: { item: UiFileChange; diff?: UiFileDiff; wrap: boolean }) {
  const { t } = useT();
  const raw = diff?.diff ?? '';
  // Oversized diffs parse in a worker; null while that answer is on its way.
  const lines = useDiffParse('unified', raw);
  return <>
    {diff?.preview && <p className="pd-changes-notice" role="status">{t(`changes.preview.${diff.preview}`)}</p>}
    {lines === null
      ? <p className="pd-changes-notice" role="status">{t('changes.loadingDiff')}</p>
      : lines.length > 0 ? <div className={`pd-changes-code${wrap ? ' is-wrapped' : ''}`} tabIndex={0} role="region" aria-label={t('changes.diffFor', { path: item.path })}>
        <pre>{lines.map((line, index) => <span className={`pd-diff-line is-${line.kind}`} key={index}>
          <span className="pd-diff-number" aria-hidden="true">{line.oldLine}</span><span className="pd-diff-number" aria-hidden="true">{line.newLine}</span><span className="pd-diff-text">{line.text || ' '}</span>
        </span>)}</pre>
      </div> : !diff?.preview && <p className="pd-changes-notice">{t('changes.emptyFile')}</p>}
  </>;
}

function canRestoreFocus(element: HTMLElement | null | undefined): element is HTMLElement {
  return Boolean(element?.isConnected && element.getClientRects().length && !element.closest('[inert],[hidden],[aria-hidden="true"]')
    && !element.matches(':disabled') && getComputedStyle(element).visibility !== 'hidden');
}

export interface ChangesPanelProps {
  items: UiFileChange[];
  /** Lazily loaded diffs keyed by path; null while the scope is still loading. */
  diffs: Map<string, UiFileDiff> | null;
  initialPath: string;
  requestId: number;
  scopeLabel: string;
  returnFocus: HTMLElement | null;
  getReturnFocus?(): HTMLElement | null;
  onClose(): void;
}

/** The diff is the recorded conversation snapshot, never a fresh workspace/Git read. */
export function ChangesPanel({ items, diffs, initialPath, requestId, scopeLabel, returnFocus, getReturnFocus, onClose }: ChangesPanelProps) {
  const { t } = useT();
  const panelRef = useRef<HTMLElement>(null), closeRef = useRef<HTMLButtonElement>(null);
  const fileButtons = useRef(new Map<string, HTMLButtonElement>());
  const focusedFile = useRef<HTMLButtonElement | null>(null);
  const focusReturn = useRef({ returnFocus, getReturnFocus });
  focusReturn.current = { returnFocus, getReturnFocus };
  const titleId = useId(), diffId = useId();
  const [path, setPath] = useState<string | null>(initialPath);
  const [expanded, setExpanded] = useState(true);
  const [width, setWidth] = useState(50);
  const [availableWidth, setAvailableWidth] = useState(0);
  const widthDrag = useRef<{ x: number; width: number; available: number } | null>(null);
  const [wrap, setWrap] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const copyRequest = useRef(0);
  const selectionRequest = useRef(requestId);
  const requestedPath = selectionRequest.current === requestId ? path : initialPath;
  const selected = items.find(item => item.path === requestedPath) ?? items[0];
  const selectedPath = selected?.path ?? null;
  const minWidth = availableWidth >= 760 ? Math.max(35, 320 / availableWidth * 100) : 35;
  const maxWidth = availableWidth >= 760 ? Math.min(65, (availableWidth - 360) / availableWidth * 100) : 65;
  const effectiveWidth = Math.max(minWidth, Math.min(maxWidth, width));

  useLayoutEffect(() => {
    const layout = panelRef.current?.parentElement;
    if (!layout) return;
    const measure = () => setAvailableWidth(layout.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(layout);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      copyRequest.current++;
      // A non-modal pane must not take focus away from someone typing in chat.
      const restore = document.activeElement === document.body || panel?.contains(document.activeElement);
      if (!restore) return;
      // Wait until removed file buttons and their parent card have left the DOM.
      requestAnimationFrame(() => {
        const anotherDialog = [...document.querySelectorAll<HTMLElement>('dialog[open],[role="dialog"][aria-modal="true"]')]
          .some(element => element.getClientRects().length > 0 && !element.closest('[inert],[hidden]'));
        if (anotherDialog) return;
        if (document.activeElement !== document.body && document.activeElement?.isConnected) return;
        const { returnFocus: trigger, getReturnFocus: fallback } = focusReturn.current;
        const target = canRestoreFocus(trigger) ? trigger : fallback?.();
        if (canRestoreFocus(target)) target.focus({ preventScroll: true });
      });
    };
  }, []);

  useLayoutEffect(() => {
    // A new card/file request wins over the previous scope's fallback selection.
    // Commit removals too, so a reappearing path cannot steal selection later.
    const newRequest = selectionRequest.current !== requestId;
    selectionRequest.current = requestId;
    if (newRequest || path !== selectedPath) { setPath(selectedPath); setExpanded(true); }
    const lostRow = focusedFile.current;
    if (lostRow && !lostRow.isConnected && (document.activeElement === document.body || document.activeElement === panelRef.current)) {
      (selectedPath ? fileButtons.current.get(selectedPath) : closeRef.current)?.focus({ preventScroll: true });
    }
  }, [items, path, selectedPath, requestId]);
  useLayoutEffect(() => {
    if (selectedPath) fileButtons.current.get(selectedPath)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    copyRequest.current++; setNotice(null);
  }, [selectedPath, requestId, expanded]);

  function navigateFiles(event: KeyboardEvent<HTMLElement>) {
    if (!(event.target instanceof Element) || !event.target.closest('.pd-changes-file')) return;
    if (event.altKey || event.ctrlKey || event.metaKey || !items.length) return;
    const index = Math.max(0, items.findIndex(item => item.path === selectedPath));
    const next = event.key === 'ArrowDown' ? Math.min(items.length - 1, index + 1)
      : event.key === 'ArrowUp' ? Math.max(0, index - 1) : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : null;
    if (next === null) return;
    event.preventDefault(); event.stopPropagation();
    const nextPath = items[next]!.path;
    setPath(nextPath);
    setExpanded(true);
    const button = fileButtons.current.get(nextPath);
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  async function copy(value: string, kind: 'path' | 'diff') {
    const request = ++copyRequest.current;
    try {
      await navigator.clipboard.writeText(value);
      if (request === copyRequest.current) setNotice({ error: false, text: t(kind === 'path' ? 'changes.pathCopied' : 'changes.rawDiffCopied') });
    } catch {
      if (request === copyRequest.current) setNotice({ error: true, text: t('changes.copyFailed') });
    }
  }

  const resize = (value: number) => setWidth(Math.max(minWidth, Math.min(maxWidth, value)));
  return <aside ref={panelRef} className="pd-changes-panel" aria-labelledby={titleId} style={{ width: `${effectiveWidth}%` }}
    onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
    <div className="pd-changes-panel-resize" role="separator" aria-label={t('workbenchPane.resize')} aria-orientation="vertical" aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={effectiveWidth} tabIndex={0}
      onPointerDown={event => {
        if (event.button !== 0) return;
        const panel = panelRef.current;
        const available = panel?.parentElement?.getBoundingClientRect().width;
        if (!panel || !available) return;
        widthDrag.current = { x: event.clientX, width: panel.getBoundingClientRect().width / available * 100, available };
        event.currentTarget.setPointerCapture(event.pointerId); event.preventDefault();
      }}
      onPointerMove={event => { const drag = widthDrag.current; if (drag) resize(drag.width + (drag.x - event.clientX) / drag.available * 100); }}
      onPointerUp={event => { widthDrag.current = null; if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
      onLostPointerCapture={() => { widthDrag.current = null; }}
      onKeyDown={event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { event.preventDefault(); event.stopPropagation(); resize(event.key === 'Home' ? minWidth : event.key === 'End' ? maxWidth : effectiveWidth + (event.key === 'ArrowLeft' ? 2 : -2)); } }} />
    <header className="pd-changes-panel-header"><div><Icon name="diffSquare" width="17" height="17" /><h2 id={titleId}>{t('changes.title')}</h2></div>
      <button ref={closeRef} type="button" className="pd-icon-button" aria-label={t('changes.close')} onClick={onClose}><Icon name="close" width="18" height="18" /></button>
    </header>
    <div className="pd-changes-panel-summary"><span>{scopeLabel}</span><span>{t('changes.count', { count: items.length })}</span></div>
      <div className="pd-changes-file-list" role="region" aria-label={t('changes.files')} onKeyDown={navigateFiles}>
        {items.map((item, index) => <section className="pd-changes-file-section" key={item.path}><button type="button" ref={node => { if (node) fileButtons.current.set(item.path, node); else fileButtons.current.delete(item.path); }}
          className={`pd-changes-file${selectedPath === item.path ? ' is-selected' : ''}`} data-change-path={item.path} title={item.path}
          tabIndex={selectedPath === item.path ? 0 : -1} aria-current={selectedPath === item.path ? 'true' : undefined} aria-expanded={selectedPath === item.path && expanded} aria-controls={`${diffId}-${index}`}
          onFocus={event => { focusedFile.current = event.currentTarget; }} onClick={() => { setPath(item.path); setExpanded(selectedPath === item.path ? !expanded : true); }}>
          <FileLabel item={item} /><Icon name={selectedPath === item.path && expanded ? 'chevronDown' : 'chevronRight'} width="13" height="13" />
        </button>
      <div id={`${diffId}-${index}`} hidden={selectedPath !== item.path || !expanded}>
      {selectedPath === item.path && expanded && <section className="pd-changes-diff" aria-label={t('changes.diffFor', { path: item.path })}>
        <div className="pd-changes-diff-tools">
          <button type="button" onClick={() => void copy(item.path, 'path')}><Icon name="copy" width="13" height="13" />{t('changes.copyPath')}</button>
          <button type="button" disabled={!diffs?.get(item.path)?.diff} onClick={() => void copy(diffs?.get(item.path)?.diff ?? '', 'diff')}><Icon name="copy" width="13" height="13" />{t('changes.copyDiff')}</button>
          <button type="button" aria-pressed={wrap} onClick={() => setWrap(value => !value)}>{t('changes.wrapLines')}</button>
        </div>
        {notice && <p className={`pd-changes-feedback${notice.error ? ' is-error' : ''}`} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
        {diffs === null
          ? <p className="pd-changes-notice" role="status">{t('changes.loadingDiff')}</p>
          : <DiffPreview key={item.path} item={item} diff={diffs.get(item.path)} wrap={wrap} />}
      </section>}</div></section>)}
      {!selected && <p className="pd-changes-notice" role="status">{t('changes.empty')}</p>}
      </div>
  </aside>;
}
