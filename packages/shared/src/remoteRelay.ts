/** Public route metadata for the encrypted, full-traffic WebSocket relay. */
export interface RemoteRelayRoute {
  readonly url: string;
  readonly room: string;
  readonly hostPublicKey: string;
  /** Pairing capability. Keep it in secure storage, never in relay requests. */
  readonly key?: string;
}

export const RELAY_PROTOCOL = 'pi-desktop-relay-v1';
export const RELAY_CONNECT_TIMEOUT_MS = 25_000;
export const RELAY_ROOM_PATTERN = /^[a-f0-9]{32}$/;
export const RELAY_KEY_PATTERN = /^[a-f0-9]{64}$/;
export const RELAY_SIGNATURE_PATTERN = /^[a-f0-9]{128}$/;

export function normalizeRelayUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== 'wss:' || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('Relay requires a wss:// address without credentials or query parameters');
  }
  if (url.pathname === '/') url.pathname = '/relay';
  return url.href;
}

/** A synthetic origin: requests to it must use the route's private transport. */
export function relayRemoteOrigin(room: string): string {
  if (!RELAY_ROOM_PATTERN.test(room)) throw new Error('Invalid relay room');
  return `https://${room}.relay.invalid`;
}
