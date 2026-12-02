import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n';
import { readingRows } from '../workbenchReading';
import { useReadingFind } from '../useReadingFind';

import { useReadingAnalysis } from '../useReadingAnalysis';
import { WordDiffText } from './WordDiffText';
import { Icon } from './Icons';

/** Whole selected lines with their numbers, for "add to chat" (ZCode code comments). */
export interface TextViewQuote { text: string; startLine?: number; endLine?: number }

/** The copy action always uses the original text; line numbers and marks are presentation only. */
export function WorkbenchTextView({ text, path = '', diff = false, command = false, omitted = false, errorRanges = [], initialLine, initialColumn, locationKey, active: isActive = true, onClear, onQuote, onTopLineChange }: { text: string; path?: string; diff?: boolean; command?: boolean; omitted?: boolean; errorRanges?: Array<{ start: number; end: number }>; initialLine?: number; initialColumn?: number; locationKey?: string | number; active?: boolean; onClear?(): void; onQuote?(quote: TextViewQuote): void; onTopLineChange?(line: number): void }) {
  const { t } = useT();
  const [query, setQuery] = useState('');
  const [match, setMatch] = useState(0);
  const [limit, setLimit] = useState(400);
  const [notice, setNotice] = useState('');
  const [following, setFollowing] = useState(true);
  const body = useRef<HTMLDivElement>(null);
  const find = useRef<HTMLInputElement>(null);
  const activeRef = useRef(isActive);
  activeRef.current = isActive;
  // zcode code-viewer line anchor: report the first visible logical line
  // (diff rows report the new-file line, falling back to the old line) so
  // "open in editor" can land where the user is reading. rAF-throttled.
  const topFrame = useRef<number | null>(null);
  const reportTopLine = () => {
    const element = body.current;
    if (!activeRef.current || !element || !onTopLineChange) return;
    // Viewport-relative rects are immune to the offsetParent chain: the reader
    // body is not positioned, so offsetTop would resolve against the page.
    const containerTop = element.getBoundingClientRect().top;
    const lines = element.querySelectorAll<HTMLElement>('[data-row]');
    let index: number | null = null;
    for (const line of lines) {
      if (line.getBoundingClientRect().bottom > containerTop + 2) { index = Number(line.dataset.row); break; }
    }
    const row = rows[index ?? Math.max(0, lines.length - 1)];
    const logical = row?.newLine ?? row?.oldLine;
    if (typeof logical === 'number') onTopLineChange(logical);
  };
  const scheduleTopLine = () => {
    if (topFrame.current !== null) return;
    topFrame.current = requestAnimationFrame(() => { topFrame.current = null; reportTopLine(); });
  };
  useEffect(() => () => { if (topFrame.current !== null) cancelAnimationFrame(topFrame.current); }, []);
  const rows = useMemo(() => readingRows(text, diff), [text, diff]);
  const location = useMemo(() => {
    if (!Number.isInteger(initialLine) || initialLine! < 1 || !rows.length) return null;
    // A diff link addresses the new file. Deleted-only previews fall back to old-file lines.
    const numbering = rows.some(row => row.newLine != null) ? 'newLine' : 'oldLine';
    let rowIndex = -1;
    for (let i = 0; i < rows.length; i++) {
      const line = rows[i]![numbering];
      if (line == null) continue;
      rowIndex = i;
      if (line >= initialLine!) break;
    }
    if (rowIndex < 0) return null;
    const row = rows[rowIndex]!;
    const prefix = row.kind === 'plain' ? 0 : 1;
    const column = Number.isInteger(initialColumn) && initialColumn! > 0 ? Math.min(initialColumn!, Math.max(0, row.text.length - prefix) + 1) : undefined;
    return { rowIndex, line: row[numbering]!, column, prefix };
  }, [rows, initialLine, initialColumn]);
  const handledLocation = useRef<{ location: typeof location; path: string; key: typeof locationKey } | null>(null);
  // Large previews search in the diff worker (audit P2); small ones stay sync.
  const matches = useReadingFind(text, query);
  const matchesByRow = useMemo(() => {
    const result = new Map<number, typeof matches>(); let cursor = 0;
    for (const row of rows) {
      while (matches[cursor] && matches[cursor]!.end <= row.offset) cursor++;
      const ranges: typeof matches = [];
      for (let i = cursor; matches[i] && matches[i]!.start < row.offset + row.text.length; i++) ranges.push(matches[i]!);
      if (ranges.length) result.set(row.offset, ranges);
    }
    return result;
  }, [rows, matches]);
  const index = matches.length ? Math.min(match, matches.length - 1) : 0;
  const active = matches[index];
  const activeRow = active ? rows.findIndex((row, i) => row.offset <= active.start && (rows[i + 1]?.offset ?? Infinity) > active.start) : -1;
  // Include trailing context so a linked line can sit in the middle of the viewport.
  const shown = Math.max(limit, activeRow + 1, location ? Math.min(rows.length, location.rowIndex + 41) : 0);
  const analysis = useReadingAnalysis(text, path, diff ? 'diff' : 'text', !command);
  useEffect(() => { setLimit(400); setMatch(0); }, [path, diff]);
  useEffect(() => { setMatch(0); }, [query]);
  useLayoutEffect(() => {
    if (isActive && active) body.current?.querySelector('[data-current-match]')?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [active?.start, active?.end]);
  useLayoutEffect(() => {
    if (isActive && command && following && !query && body.current) body.current.scrollTop = body.current.scrollHeight;
  }, [text, following, command, query, isActive]);
  const positionLocation = (scroll: boolean) => {
    const element = body.current;
    const line = location && element?.querySelector<HTMLElement>(`[data-row="${location.rowIndex}"]`);
    const code = line?.querySelector('code');
    if (!isActive || !element || !line || !code || !location) return false;
    // Read the rendered text nodes rather than estimating with `ch`: tabs, wide
    // characters and syntax highlighting all affect the real column position.
    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    let remaining = (location.column ?? 1) - 1 + location.prefix;
    let node = walker.nextNode(), last: Node | null = null;
    while (node && remaining > (node.textContent?.length ?? 0)) {
      remaining -= node.textContent?.length ?? 0; last = node; node = walker.nextNode();
    }
    node ??= last;
    const codeRect = code.getBoundingClientRect();
    let left = codeRect.left;
    if (node) {
      const range = document.createRange();
      range.setStart(node, Math.min(remaining, node.textContent?.length ?? 0));
      range.collapse(true);
      const rect = range.getClientRects()[0];
      if (rect) left = rect.left;
    }
    code.style.setProperty('--pd-location-column-offset', `${Math.max(0, left - codeRect.left)}px`);
    if (!scroll) return true;
    const viewport = element.getBoundingClientRect(), target = line.getBoundingClientRect();
    element.scrollTop += target.top - viewport.top - (element.clientHeight - target.height) / 2;
    element.scrollLeft = Math.max(0, element.scrollLeft + left - viewport.left - element.clientWidth / 2);
    scheduleTopLine();
    return true;
  };
  // Repeated links can change only locationKey, retaining the user's find query.
  useLayoutEffect(() => {
    const handled = handledLocation.current;
    if (!isActive || handled?.location === location && handled.path === path && handled.key === locationKey) return;
    if (positionLocation(true)) handledLocation.current = { location, path, key: locationKey };
  }, [location, path, locationKey, isActive]);
  // Worker highlighting replaces spans after the initial scroll; refresh only
  // the caret position so it cannot steal navigation from find or selection.
  useLayoutEffect(() => { positionLocation(false); }, [analysis.html, analysis.words, query, isActive]);
  useLayoutEffect(() => { if (isActive && onTopLineChange) scheduleTopLine(); }, [rows, shown, onTopLineChange, isActive]);
  // Selecting code offers "Add to chat" with the selected rows (always whole lines).
  const [selectedRows, setSelectedRows] = useState<{ start: number; end: number; left: number; top: number } | null>(null);
  useEffect(() => { if (!isActive) setSelectedRows(null); }, [isActive]);
  const inspectSelection = () => {
    const element = body.current;
    const selection = window.getSelection();
    if (!isActive || !onQuote || !element || !selection || selection.isCollapsed || !selection.rangeCount) { setSelectedRows(null); return; }
    const range = selection.getRangeAt(0);
    if (!element.contains(range.startContainer) || !element.contains(range.endContainer)) { setSelectedRows(null); return; }
    const rowOf = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-row]');
    const first = rowOf(range.startContainer), last = rowOf(range.endContainer);
    if (!first || !last) { setSelectedRows(null); return; }
    let start = Number(first.dataset.row), end = Number(last.dataset.row);
    // A triple-click selection ends at offset 0 of the following row.
    if (end > start) {
      const probe = document.createRange();
      probe.setStart(last, 0);
      probe.setEnd(range.endContainer, range.endOffset);
      if (!probe.toString()) end -= 1;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end)) { setSelectedRows(null); return; }
    if (start > end) [start, end] = [end, start];
    const box = range.getBoundingClientRect();
    setSelectedRows({ start, end, left: Math.max(8, Math.min(box.left, window.innerWidth - 160)), top: Math.max(8, Math.min(box.bottom + 6, window.innerHeight - 44)) });
  };
  useEffect(() => {
    if (!isActive || !onQuote) return;
    const clear = () => setSelectedRows(null);
    document.addEventListener('selectionchange', inspectSelection);
    window.addEventListener('scroll', clear, true);
    return () => { document.removeEventListener('selectionchange', inspectSelection); window.removeEventListener('scroll', clear, true); };
  });
  const quoteSelection = () => {
    if (!onQuote || !selectedRows) return;
    const picked = rows.slice(selectedRows.start, selectedRows.end + 1);
    const numbers = picked.map(row => row.newLine ?? row.oldLine).filter((line): line is number => typeof line === 'number');
    onQuote({ text: picked.map(row => row.text).join('\n'), startLine: numbers[0], endLine: numbers.at(-1) });
    window.getSelection()?.removeAllRanges();
    setSelectedRows(null);
  };
  const move = (delta: number) => { setFollowing(false); setMatch((index + delta + matches.length) % Math.max(1, matches.length)); };
  const copy = async () => { try { await navigator.clipboard.writeText(text); setNotice(t('textView.copied')); } catch { setNotice(t('textView.copyFailed')); } };
  function content(row: typeof rows[number], index: number): ReactNode {
    if (query) {
      const ranges = matchesByRow.get(row.offset) ?? [];
      const parts: ReactNode[] = []; let offset = 0;
      for (const range of ranges) {
        const start = Math.max(0, range.start - row.offset), end = Math.min(row.text.length, range.end - row.offset);
        parts.push(row.text.slice(offset, start), <mark key={range.start} data-current-match={range === active || undefined}>{row.text.slice(start, end)}</mark>); offset = end;
      }
      parts.push(row.text.slice(offset)); return parts;
    }
    const words = analysis.words[index];
    if (words?.length) return <WordDiffText text={row.text} ranges={words} />;
    if (analysis.html[index]) return <span dangerouslySetInnerHTML={{ __html: analysis.html[index] }} />;
    return row.text || '\u200b';
  }
  return <div className={`pd-workbench-reader${command ? ' is-command' : ''}`} onKeyDown={event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); event.stopPropagation(); find.current?.focus(); }
  }}>
    <div className="pd-workbench-reader-tools">
      <label className="pd-workbench-reader-find"><Icon name="search" width="12" height="12" /><input ref={find} type="search" aria-label={t('textView.find')} placeholder={t('textView.findPlaceholder')} value={query} onChange={event => { setQuery(event.target.value); setFollowing(false); }} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); move(event.shiftKey ? -1 : 1); } }} /></label>
      {/* Match navigation only appears while searching; copy stays as a quiet icon. */}
      {query && <><span role="status">{matches.length ? `${index + 1}/${matches.length}` : '0/0'}</span>
      <button type="button" className="pd-workbench-reader-icon" disabled={!matches.length} aria-label={t('textView.previousMatch')} title={t('textView.previousMatch')} onClick={() => move(-1)}><Icon name="arrowUp" width="13" height="13" /></button><button type="button" className="pd-workbench-reader-icon" disabled={!matches.length} aria-label={t('textView.nextMatch')} title={t('textView.nextMatch')} onClick={() => move(1)}><Icon name="arrowDown" width="13" height="13" /></button></>}
      <span className="pd-workbench-reader-spacer" />
      <button type="button" className="pd-workbench-reader-icon" aria-label={t('textView.copyRaw')} title={t('textView.copyRaw')} onClick={() => void copy()}><Icon name="copy" width="13" height="13" /></button>
      {onClear && <button type="button" onClick={onClear}>{t('textView.clear')}</button>}
      {command && <button type="button" aria-pressed={following} onClick={() => { setQuery(''); setLimit(rows.length); setFollowing(true); }}>{t('textView.follow')}</button>}
    </div>
    {(omitted || diff && /… (?:仅显示|输出已截断)|Diff preview limited|Output truncated/.test(text)) && <p className="pd-workbench-reader-notice" role="status">{t('textView.truncated')}</p>}
    {notice && <p className="pd-workbench-reader-notice" role="status">{notice}</p>}
    <div ref={body} className="pd-workbench-reader-body" tabIndex={0} aria-label={t('textView.content')} onScroll={() => { const element = body.current; if (command && element) setFollowing(element.scrollHeight - element.scrollTop - element.clientHeight < 24); scheduleTopLine(); }}>
      <div className="pd-workbench-reader-lines">{rows.slice(0, command ? rows.length : shown).map((row, i) => <div key={i} data-row={i} data-location-line={i === location?.rowIndex ? location.line : undefined} data-location-column={i === location?.rowIndex ? location.column : undefined} className={`pd-workbench-code-line is-${row.kind}${i === location?.rowIndex ? ' is-location' : ''}${errorRanges.some(range => range.start < row.offset + row.text.length && range.end > row.offset) ? ' is-stderr' : ''}`}>
        {diff && <span className="pd-workbench-line-number" aria-hidden="true">{row.oldLine}</span>}<span className="pd-workbench-line-number" aria-hidden="true">{row.newLine}</span><code>{content(row, i)}</code>
      </div>)}</div>
      {isActive && selectedRows && onQuote && createPortal(<button type="button" className="pd-quote-selection" style={{ position: 'fixed', zIndex: 'var(--pd-z-selection-action)', left: selectedRows.left, top: selectedRows.top }} onMouseDown={event => event.preventDefault()} onClick={quoteSelection}>{t('textView.addToChat')}</button>, document.body)}
      {!command && shown < rows.length && <button type="button" className="pd-workbench-show-lines" onClick={() => setLimit(value => Math.max(value, shown) + 400)}>{t('textView.moreLines')} ({Math.min(shown, rows.length)}/{rows.length})</button>}
    </div>
  </div>;
}
