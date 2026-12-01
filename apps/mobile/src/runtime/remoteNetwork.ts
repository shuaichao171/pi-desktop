interface MobileNetworkState {
  readonly type: string;
  readonly isConnected: boolean | null;
  readonly details?: object | null;
}

/** Do not restart ICE for the initial subscription, signal strength, or reachability polling. */
export function createMobileNetworkChangeDetector(): (state: MobileNetworkState) => boolean {
  let previous: { type: string; identity: Record<string, string> } | undefined;
  let wasOffline = false;
  return (state) => {
    if (state.type === 'unknown' || state.isConnected === null) return false;
    if (!state.isConnected || state.type === 'none') {
      wasOffline = previous !== undefined;
      return false;
    }
    const identity: Record<string, string> = {};
    for (const field of ['ipAddress', 'ssid', 'bssid', 'carrier']) {
      const value = (state.details as Readonly<Record<string, unknown>> | null | undefined)?.[field];
      if (typeof value === 'string' && value.length > 0) identity[field] = value;
    }
    // Permission-dependent fields can arrive later. Missing -> populated is not
    // evidence of a route change, and these identifiers are never logged.
    const changed = previous !== undefined && (wasOffline || state.type !== previous.type ||
      Object.keys(identity).some((field) => previous!.identity[field] !== undefined && previous!.identity[field] !== identity[field]));
    previous = { type: state.type, identity: previous?.type === state.type ? { ...previous.identity, ...identity } : identity };
    wasOffline = false;
    return changed;
  };
}
