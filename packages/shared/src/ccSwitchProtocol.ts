/** Desktop-local only: never expose association changes or secret links over remote RPC. */
export const CC_SWITCH_CHANNELS = {
  state: 'cc-switch:state', setEnabled: 'cc-switch:set-enabled',
  openDefaults: 'cc-switch:open-defaults', take: 'cc-switch:take', pending: 'cc-switch:pending',
  acknowledge: 'cc-switch:acknowledge',
} as const;
export interface CcSwitchProtocolState {
  supported: boolean;
  registered: boolean;
  isDefault: boolean;
  canRestore: boolean;
}
export interface CcSwitchImportRequest { id: string; link: string }
export interface CcSwitchProtocolBridge {
  getCcSwitchProtocolState?(): Promise<CcSwitchProtocolState>;
  setCcSwitchProtocolEnabled?(enabled: boolean): Promise<CcSwitchProtocolState>;
  openCcSwitchDefaultApps?(): Promise<void>;
  takeCcSwitchImport?(): Promise<CcSwitchImportRequest | null>;
  acknowledgeCcSwitchImport?(id: string): Promise<void>;
  onCcSwitchImportPending?(listener: () => void): () => void;
}
/** Envelope only. Full conversion/validation still happens in the preview parser. */
export function isCcSwitchProviderLink(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 256_000 || /[\u0000-\u0020\u007f"<>]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'ccswitch:' && url.hostname === 'v1' && url.pathname === '/import'
      && !url.username && !url.password && !url.port && !url.hash
      && url.searchParams.get('resource') === 'provider';
  } catch { return false; }
}
