import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UiLoadedSessionSwitchModifier } from '@pidesktop/shared';
import { bindingKeysFor, matchesShortcut, parseKeys } from '../shortcuts/bindings';
import { createLoadedSessionSwitcher, type LoadedSessionSwitchState } from '../loadedSessionSwitcher';
import { getLoadedSessions } from '../loadedSessions';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { Icon } from './Icons';
import './loadedSessionSwitcher.css';

/** Owns the whole Ctrl+Tab gesture, including native-pane handoff. No animation:
 * this is a high-frequency keyboard surface, not a navigation preview. */
export function LoadedSessionSwitcher({ paneMode = false, enabled = true, onNavigate }: { paneMode?: boolean; enabled?: boolean; onNavigate(): void }) {
  const { t } = useT();
  const bridge = useChatStore(state => state.bridge);
  const sessions = useChatStore(state => state.sessionsByWorkspace);
  const currentSessions = useChatStore(state => state.sessions);
  const platform = useChatStore(state => state.appInfo?.platform);
  const [view, setView] = useState<LoadedSessionSwitchState | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const navigate = useRef(onNavigate);
  navigate.current = onNavigate;
  const control = useRef<ReturnType<typeof createLoadedSessionSwitcher> | null>(null);

  useEffect(() => {
    let previousFocus: HTMLElement | null = null;
    let originPanePath: string | undefined;
    let modifier: UiLoadedSessionSwitchModifier | null = null;
    let forwarded: 1 | -1 | null = null;
    const blocked = () => !enabled || useChatStore.getState().navigationPending || Boolean(document.querySelector('[role="dialog"][aria-modal="true"]:not([data-loaded-switcher]), dialog[open]'));
    const restoreFocus = () => { if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true }); };
    // A pane that handed the gesture off keeps forwarding keys until its host says the gesture
    // is over: once the host window took focus, the pane never sees the modifier release itself,
    // and a stale forwarding flag would swallow its next Enter. Every way this gesture ends
    // (accept, cancel, blur, hide, unmount, or nothing opening at all) releases the origin pane.
    const releaseOriginPane = () => {
      if (!originPanePath) return;
      const panePath = originPanePath;
      originPanePath = undefined;
      void useChatStore.getState().bridge?.endLoadedSessionCycleFromPane?.(panePath).catch(() => {});
    };
    const controller = createLoadedSessionSwitcher({
      entries: () => {
        const { main, panes } = getLoadedSessions();
        const held = new Set(panes.map(pane => pane.sessionPath));
        return main.filter(entry => !held.has(entry.path));
      },
      currentPath: () => useChatStore.getState().sessionPath,
      blocked,
      changed: state => {
        setView(state);
        if (!state) { restoreFocus(); releaseOriginPane(); }
      },
      accept: entry => {
        navigate.current();
        void useChatStore.getState().selectSession(entry.cwd, entry.path).catch(() => { /* Store reports navigation errors. */ });
      },
    });
    control.current = controller;
    const cancel = () => {
      const panePath = originPanePath;
      controller.cancel();
      if (panePath) void useChatStore.getState().bridge?.focusHostedSession?.(panePath).catch(() => false);
    };
    const forward = (direction: 1 | -1, phase: 'step' | 'accept' | 'cancel' = 'step') => {
      void useChatStore.getState().bridge?.cycleLoadedSessionFromPane?.(direction, phase, modifier).catch(() => {});
    };
    const onLoadedCycleKeyDown = (event: KeyboardEvent) => {
      if (!enabled || event.isComposing || event.keyCode === 229) return;
      if (paneMode && forwarded && (event.key === 'Escape' || event.key === 'Enter')) {
        event.preventDefault(); event.stopImmediatePropagation();
        forward(forwarded, event.key === 'Escape' ? 'cancel' : 'accept'); forwarded = null; return;
      }
      const direction = matchesShortcut(event, bindingKeysFor('nextLoadedSession')) ? 1 : matchesShortcut(event, bindingKeysFor('previousLoadedSession')) ? -1 : 0;
      if (direction && !event.defaultPrevented && (controller.state || !blocked())) {
        event.preventDefault(); event.stopImmediatePropagation();
        if (!controller.state) {
          const parsed = parseKeys(bindingKeysFor(direction === 1 ? 'nextLoadedSession' : 'previousLoadedSession'));
          modifier = parsed?.ctrl ? (event.metaKey ? 'Meta' : 'Control') : parsed?.alt ? 'Alt' : parsed?.shift ? 'Shift' : null;
        }
        if (paneMode) { forwarded = direction; forward(direction); return; }
        if (!controller.state) {
          originPanePath = undefined;
          previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }
        controller.step(direction); return;
      }
      if (!controller.state) return;
      // Consume all input while choosing: never trigger composer/terminal actions.
      event.preventDefault(); event.stopImmediatePropagation();
      if (event.key === 'Escape') cancel();
      else if (event.key === 'Enter') controller.accept();
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') controller.step(event.key === 'ArrowDown' ? 1 : -1);
      else if (event.key === 'Home') controller.pick(0);
      else if (event.key === 'End') controller.pick(controller.state.entries.length - 1);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (paneMode && forwarded && modifier && event.key === modifier) {
        forward(forwarded, 'accept'); forwarded = null;
      } else if (controller.state && modifier && event.key === modifier) {
        event.preventDefault(); event.stopImmediatePropagation(); controller.accept();
      }
    };
    // Losing the app cancels without focusing a native pane (which could steal
    // focus back from the application the user just switched to).
    const onBlur = () => { if (!paneMode) controller.cancel(); };
    const onVisibility = () => { if (document.hidden) { forwarded = null; controller.cancel(); } };
    const stopCommands = bridge?.onAppCommand?.(command => {
      if (paneMode) { if (command.type === 'loaded-session-cycle-ended') forwarded = null; return; }
      if (command.type !== 'cycle-loaded-session') return;
      if (command.phase === 'accept') controller.accept();
      else if (command.phase === 'cancel') cancel();
      else {
        if (!controller.state) {
          previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          originPanePath = command.sourceSessionPath;
          modifier = command.modifier === undefined ? (platform === 'darwin' ? 'Meta' : 'Control') : command.modifier;
        }
        controller.step(command.direction);
        // A blocked or empty chooser never opened: tell the pane right away instead of leaving it forwarding.
        if (!controller.state) releaseOriginPane();
      }
    });
    window.addEventListener('keydown', onLoadedCycleKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopCommands?.(); controller.cancel(); control.current = null;
      window.removeEventListener('keydown', onLoadedCycleKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [bridge, paneMode, platform, enabled]);

  useLayoutEffect(() => {
    if (!view) return;
    list.current?.focus({ preventScroll: true });
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [view]);
  if (!view || paneMode) return null;
  const allSessions = [...currentSessions, ...Object.values(sessions).flat()];
  return createPortal(<div className="pd-loaded-switcher-overlay" onPointerDown={event => { if (event.target === event.currentTarget) control.current?.cancel(); }}>
    <section className="pd-loaded-switcher" role="dialog" aria-modal="true" aria-label={t('loaded.switchTitle')} data-loaded-switcher>
      <header><strong>{t('loaded.switchTitle')}</strong><span>{view.index + 1} / {view.entries.length}</span></header>
      <div ref={list} className="pd-loaded-switcher-list" tabIndex={-1} role="listbox" aria-label={t('loaded.title')} aria-activedescendant={`pd-loaded-switch-option-${view.index}`}>
        {view.entries.map((entry, index) => {
          const session = allSessions.find(session => session.path === entry.path);
          const title = session?.name || session?.firstMessage || entry.path.split(/[\\/]/).pop()!.replace(/\.jsonl$/i, '');
          const project = entry.cwd.split(/[\\/]/).filter(Boolean).pop() || entry.cwd;
          return <div id={`pd-loaded-switch-option-${index}`} key={entry.path} role="option" aria-selected={index === view.index} className={`pd-loaded-switcher-row${index === view.index ? ' is-selected' : ''}`} title={`${project} › ${title}\n${entry.cwd}`} onPointerDown={event => event.preventDefault()} onClick={() => { control.current?.pick(index); control.current?.accept(); }}>
            <Icon name="message" width="16" height="16" /><span className="pd-loaded-switcher-project">{project}</span><span className="pd-loaded-switcher-sep">›</span><span className="pd-loaded-switcher-title">{title}</span>{session?.unread && <span className="pd-session-indicator is-unread" />}
          </div>;
        })}
      </div>
      <footer>{t('loaded.switchHint')}</footer>
    </section>
  </div>, document.body);
}
