/** The query capability is independent of pairing codes and business access tokens. */
export interface RemoteDirectoryRoute {
  readonly url: string;
  readonly publicKey: string;
  readonly readToken: string;
}

/** Shared URL parsing without crypto imports, also usable from build configuration. */
export function parseDirectoryOriginUrl(value: unknown): URL {
  // URL silently repairs whitespace, backslashes and dot paths; reject them first.
  if (typeof value !== 'string' || value.length > 2_048 || /[\s\\]/.test(value) ||
      !/^https?:\/\/[^/?#]+\/?$/i.test(value)) throw new Error('Invalid remote directory address');
  const url = new URL(value);
  if (!url.hostname || url.hostname.length > 253 || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Invalid remote directory address');
  }
  return url;
}

/** Normalize only configuration; signed origins are checked separately. */
export function normalizeDirectoryRoute(value: unknown): RemoteDirectoryRoute {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid remote directory route');
  const fields = Object.keys(value);
  if (fields.length !== 3 || fields.some((key) => !['url', 'publicKey', 'readToken'].includes(key))) {
    throw new Error('Invalid remote directory route');
  }
  const route = value as Record<string, unknown>;
  const url = parseDirectoryOriginUrl(route.url);
  if (url.protocol !== 'https:' || typeof route.publicKey !== 'string' || !/^[a-f0-9]{64}$/.test(route.publicKey) ||
      typeof route.readToken !== 'string' || !/^[a-f0-9]{64}$/.test(route.readToken)) throw new Error('Invalid remote directory route');
  return { url: url.origin, publicKey: route.publicKey, readToken: route.readToken };
}
