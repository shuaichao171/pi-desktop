import { useEffect, useState } from 'react';
import type { CcSwitchProtocolState } from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT } from '../i18n';

export function CcSwitchProtocolControls() {
  const { t } = useT();
  const bridge = useChatStore(state => state.bridge);
  const [state, setState] = useState<CcSwitchProtocolState | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState(false);
  const refresh = () => bridge?.getCcSwitchProtocolState?.().then(setState).catch(() => setError(true));
  useEffect(() => { let active = true; void bridge?.getCcSwitchProtocolState?.().then(value => { if (active) setState(value); }).catch(() => { if (active) setError(true); }); return () => { active = false; }; }, [bridge]);
  async function setEnabled(enabled: boolean) {
    if (busy || !bridge?.setCcSwitchProtocolEnabled) return;
    setBusy(true); setError(false);
    try { setState(await bridge.setCcSwitchProtocolEnabled(enabled)); setConfirm(false); }
    catch { setError(true); }
    finally { setBusy(false); }
  }
  if (!bridge?.getCcSwitchProtocolState) return null;
  return <section className="pd-cc-import-review" data-ccswitch-protocol>
    <strong>{t('settings.ccProtocol.title')}</strong>
    <p className="pd-model-settings-notice">{t(!state ? 'settings.ccProtocol.loading' : !state.supported ? 'settings.ccProtocol.unsupported' : state.isDefault ? 'settings.ccProtocol.active' : state.registered ? 'settings.ccProtocol.registered' : 'settings.ccProtocol.inactive')}</p>
    {state?.supported && <>
      <p className="pd-model-settings-notice">{t('settings.ccProtocol.hint')}</p>
      <div className="pd-model-settings-form-actions">
        {!state.registered && <button type="button" data-action="enable-ccswitch" className="pd-btn pd-model-settings-button" disabled={busy} onClick={() => setConfirm(true)}>{t('settings.ccProtocol.enable')}</button>}
        {state.canRestore && <button type="button" data-action="restore-ccswitch" className="pd-btn pd-model-settings-button" disabled={busy} onClick={() => void setEnabled(false)}>{t('settings.ccProtocol.restore')}</button>}
        <button type="button" data-action="ccswitch-defaults" className="pd-btn pd-model-settings-button" disabled={busy} onClick={() => { void bridge.openCcSwitchDefaultApps?.().catch(() => setError(true)); }}>{t('settings.ccProtocol.defaults')}</button>
        <button type="button" data-action="refresh-ccswitch" className="pd-btn pd-model-settings-button" disabled={busy} onClick={() => { setError(false); void refresh(); }}>{t('settings.modelSettingsRefresh')}</button>
      </div>
      {confirm && <div role="group" aria-label={t('settings.ccProtocol.confirm')}><p>{t('settings.ccProtocol.confirm')}</p><div className="pd-model-settings-form-actions"><button type="button" className="pd-btn pd-model-settings-button" disabled={busy} onClick={() => setConfirm(false)}>{t('settings.modelSettingsCancel')}</button><button type="button" data-action="confirm-ccswitch" className="pd-btn is-primary pd-settings-primary" disabled={busy} onClick={() => void setEnabled(true)}>{t('settings.ccProtocol.confirmAction')}</button></div></div>}
    </>}
    {error && <p role="alert" className="pd-settings-error">{t('settings.ccProtocol.error')}</p>}
  </section>;
}
