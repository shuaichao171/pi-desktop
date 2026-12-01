import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { CcSwitchImportRequest } from '@pidesktop/shared';
import { useChatStore } from '../store';
const ImportDialog = lazy(() => import('./ModelSettingsPanel').then(module => ({ default: module.ExternalCcSwitchImportDialog })));

/** A separate modal never navigates away from (or overwrites) settings drafts.
 * Signals carry no keys. Subscribe before taking the cold-start pending link. */
export function CcSwitchImportReceiver() {
  const bridge = useChatStore(state => state.bridge);
  const [request, setRequest] = useState<CcSwitchImportRequest | null>(null);
  const active = useRef(false);
  const pull = useRef<() => void>(() => {});
  useEffect(() => {
    if (!bridge?.takeCcSwitchImport || !bridge.onCcSwitchImportPending) return;
    let alive = true; let fetching = false;
    let retry = false;
    const takeAgain = async () => { if (retry) { retry = false; await take(); } };
    const take = async () => {
      if (!alive || active.current) return;
      if (fetching) { retry = true; return; }
      fetching = true;
      try {
        const value = await bridge.takeCcSwitchImport!();
        if (alive && value) { active.current = true; setRequest(value); await bridge.acknowledgeCcSwitchImport?.(value.id); }
      } catch { /* A reload can replace the owning renderer. Never log secret links. */ }
      finally { fetching = false; if (alive && !active.current) void takeAgain(); }
    };
    pull.current = () => { void take(); };
    const stop = bridge.onCcSwitchImportPending(pull.current);
    void take();
    return () => { alive = false; stop(); pull.current = () => {}; };
  }, [bridge]);
  return request && <Suspense fallback={null}><ImportDialog key={request.id} request={request} onClose={() => { active.current = false; setRequest(null); pull.current(); }} /></Suspense>;
}
