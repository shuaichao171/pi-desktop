import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { WorkbenchFeaturesBridge, WorkspaceTerminalEvent, WorkspaceTerminalSnapshot } from '@pidesktop/shared/workbenchFeatures';
import { useT } from '../i18n';
import { useChatStore, useChatStoreInstance } from '../store';
import '@xterm/xterm/css/xterm.css';
import './workbenchFeatures.css';
export function WorkspaceTerminalPane({ active }: { active: boolean }) {
  const { t } = useT();
  const store = useChatStoreInstance();
  const cwd = useChatStore(state => state.cwd), bridge = useChatStore(state => state.bridge);
  const features = bridge as (typeof bridge & WorkbenchFeaturesBridge) | null;
  const api = typeof features?.getWorkspaceTerminal === 'function' && typeof features.onWorkspaceTerminalEvent === 'function'
    ? features : null;
  const isCurrentPane = () => {
    const state = store.getState();
    return state.cwd === cwd && state.bridge === bridge;
  };
  const host = useRef<HTMLDivElement>(null), term = useRef<Terminal | null>(null), fit = useRef<FitAddon | null>(null), snapshot = useRef<WorkspaceTerminalSnapshot | null>(null);
  const [terminal, setTerminal] = useState<WorkspaceTerminalSnapshot | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const operation = useRef<symbol | null>(null), generation = useRef(0);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const pasteClipboard = () => {
    const target = term.current, id = snapshot.current?.id, token = generation.current;
    if (!target || !snapshot.current?.running) return;
    // Clipboard reads are asynchronous. A workspace switch or terminal restart
    // must not redirect the pending text (possibly a command) to a new shell.
    void navigator.clipboard.readText().then(text => {
      if (text && generation.current === token && term.current === target && snapshot.current?.id === id &&
          snapshot.current?.running && !operation.current && isCurrentPane()) target.paste(text);
    }).catch(() => {});
  };
  useEffect(() => { generation.current++; operation.current = null; setBusy(false); setMenu(null); return () => { generation.current++; }; }, [cwd, api]);
  useEffect(() => {
    if (!menu) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); setMenu(null); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [menu]);
  useEffect(() => {
    snapshot.current = null;
    setTerminal(null);
    setError('');
    if (!host.current || !api || !cwd) return;
    let alive = true, initialized = false; const waiting: WorkspaceTerminalEvent[] = [];
    const xterm = new Terminal({ cursorBlink: true, scrollback: 1500, fontSize: 13, convertEol: false, allowProposedApi: false, theme: { background: '#14161b', foreground: '#e3e5eb' } });
    const addon = new FitAddon(); xterm.loadAddon(addon); xterm.open(host.current); term.current = xterm; fit.current = addon;
    // zcode terminal clipboard semantics: Ctrl+C copies when a selection
    // exists and falls through to the PTY (SIGINT) otherwise; Ctrl+V writes
    // the clipboard once — returning false alone does not cancel the native
    // paste, which would duplicate the write, so the keydown is cancelled first.
    const modifier = (event: KeyboardEvent) => (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey;
    xterm.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown') return true;
      if (event.key.toLowerCase() === 'c' && modifier(event)) {
        if (xterm.hasSelection()) { void navigator.clipboard.writeText(xterm.getSelection()).catch(() => {}); return false; }
        return true;
      }
      if (event.key.toLowerCase() === 'v' && modifier(event)) {
        event.preventDefault();
        pasteClipboard();
        return false;
      }
      return true;
    });
    const ack = (id: string, sequence: number) => { if (alive) void api.acknowledgeWorkspaceTerminal({ id, sequence }).catch(() => {}); };
    const receive = (event: WorkspaceTerminalEvent) => {
      const current = snapshot.current; if (!alive || !current || event.id !== current.id || event.sequence <= current.sequence) return;
      current.sequence = event.sequence;
      if (event.type === 'data') xterm.write(event.data ?? '', () => ack(event.id, event.sequence));
      else { current.running = false; current.exitCode = event.exitCode; setTerminal({ ...current }); }
    };
    const unsubscribe = api.onWorkspaceTerminalEvent(event => { if (event.cwd !== cwd) return; if (initialized) receive(event); else waiting.push(event); });
    void api.getWorkspaceTerminal(cwd).then(value => {
      if (!alive || !isCurrentPane()) return;
      // Live events advance the local cursor while xterm may still be writing the history.
      snapshot.current = value ? { ...value } : null;
      setTerminal(value);
      if (value) xterm.write(value.output, () => ack(value.id, value.sequence));
      initialized = true; waiting.forEach(receive);
      waiting.length = 0;
      if (snapshot.current?.running) resize();
    }).catch(reason => {
      // A failed snapshot has no cursor to resume from. Drop queued events until retry.
      initialized = true;
      waiting.length = 0;
      if (alive && isCurrentPane()) setError(String(reason));
    });
    let input = Promise.resolve();
    const data = xterm.onData(value => {
      const current = snapshot.current;
      if (!current?.running || operation.current) return;
      // Keep one paste together: the tail must not be sent if its prefix failed.
      input = input.then(async () => {
        for (let offset = 0; offset < value.length;) {
          if (!alive || !isCurrentPane() || operation.current || snapshot.current !== current || !current.running) return;
          let end = Math.min(offset + 16 * 1024, value.length);
          if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1]!)) end--;
          await api.writeWorkspaceTerminal({ id: current.id, data: value.slice(offset, end) });
          offset = end;
        }
      }).catch(reason => { if (alive && isCurrentPane()) setError(String(reason)); });
    });
    const resize = () => {
      if (!alive || !isCurrentPane() || !host.current?.clientWidth || !host.current?.clientHeight) return;
      addon.fit();
      const current = snapshot.current;
      if (!current?.running || xterm.cols < 10 || xterm.rows < 2) return;
      void api.resizeWorkspaceTerminal({ id: current.id, cols: Math.min(xterm.cols, 500), rows: Math.min(xterm.rows, 300) })
        .catch(reason => { if (alive && isCurrentPane()) setError(String(reason)); });
    };
    const observer = new ResizeObserver(resize); observer.observe(host.current); resize();
    return () => { alive = false; unsubscribe(); observer.disconnect(); data.dispose(); xterm.dispose(); term.current = null; fit.current = null; };
  }, [cwd, api, revision, store]);
  useEffect(() => { if (active) { fit.current?.fit(); term.current?.focus(); } }, [active]);
  async function changeTerminal(action: 'start' | 'close') {
    if (!api || !cwd || busy || operation.current || !isCurrentPane()) return;
    const token = generation.current;
    const current = () => generation.current === token && isCurrentPane();
    operation.current = Symbol();
    setBusy(true);
    setError('');
    try {
      if (action === 'close') {
        if (!terminal || terminal.id !== snapshot.current?.id) return;
        await api.closeWorkspaceTerminal(terminal.id);
      } else {
        fit.current?.fit();
        await api.openWorkspaceTerminal({
          cwd, cols: Math.max(10, Math.min(term.current?.cols ?? 80, 500)),
          rows: Math.max(2, Math.min(term.current?.rows ?? 24, 300)),
        });
      }
      if (current()) setRevision(value => value + 1);
    } catch (reason) {
      if (current()) setError(String(reason));
    } finally {
      if (current()) { operation.current = null; setBusy(false); }
    }
  }
  return <section className="pd-terminal-pane" hidden={!active} aria-label={t('workbenchTerminal.title')}>
    <div className="pd-feature-toolbar">
      <strong>{t('workbenchTerminal.title')}</strong>
      {terminal?.running
        ? <button type="button" disabled={busy || !api} onClick={() => void changeTerminal('close')}>{t('workbenchTerminal.stop')}</button>
        : <button type="button" disabled={busy || !cwd || !api} onClick={() => void changeTerminal('start')}>{t('workbenchTerminal.start')}</button>}
      <button type="button" onClick={() => term.current?.clear()}>{t('workbenchTerminal.clear')}</button>
    </div>
    <p className="pd-feature-note" title={terminal?.running ? t('workbenchTerminal.interruptHint') : undefined}>{terminal ? `${terminal.shell} · ${terminal.running ? t('workbenchTerminal.running') : t('workbenchTerminal.exited', { code: String(terminal.exitCode ?? '—') })}` : t('workbenchTerminal.emptyNote')}</p>
    {terminal?.truncated && <p role="status">{t('workbenchTerminal.truncated')}</p>}{error && <p role="alert" className="pd-workbench-error">{error}</p>}
    <div className="pd-terminal-screen" ref={host} onContextMenu={event => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY }); }} />
    {menu && createPortal(<div className="pd-terminal-menu-backdrop" onPointerDown={() => setMenu(null)} onContextMenu={event => { event.preventDefault(); setMenu(null); }}>
      <div className="pd-terminal-menu" role="menu" style={{ left: Math.min(menu.x, window.innerWidth - 168), top: Math.min(menu.y, window.innerHeight - 108) }} onPointerDown={event => event.stopPropagation()}>
        <button type="button" role="menuitem" disabled={!term.current?.hasSelection()} onClick={() => { const text = term.current?.getSelection(); if (text) void navigator.clipboard.writeText(text).catch(() => {}); setMenu(null); }}>{t('workbenchTerminal.copySelection')}</button>
        <button type="button" role="menuitem" onClick={() => { pasteClipboard(); setMenu(null); }}>{t('workbenchTerminal.paste')}</button>
        <button type="button" role="menuitem" onClick={() => { term.current?.clear(); setMenu(null); }}>{t('workbenchTerminal.clear')}</button>
      </div>
    </div>, document.body)}
  </section>;
}
