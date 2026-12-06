import { requireOptionalNativeModule } from 'expo-modules-core';
import { getRandomBytes } from 'expo-crypto';
import type { FetchLike } from '@pidesktop/shared/remoteClient';

export interface SafeHttpModule {
  request(id: string, url: string, method: string, headers: Record<string, string>, body: string | null,
    maxBytes: number, timeoutMs: number): Promise<{ status: number; body: string }>;
  cancel(id: string): void;
}

/** React Native's XHR fetch ignores redirect:error. Credentials must use a native
 * request that refuses redirects before forwarding anything to another host. */
export function createSafeRemoteFetch(native: SafeHttpModule | null, randomId: () => string): FetchLike {
  return async (url, init) => {
    if (!native) throw new Error('Secure remote connections require an updated mobile app.');
    if (init?.signal?.aborted) throw new Error('Remote request cancelled');
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.username || target.password || target.hash) throw new Error('Invalid secure remote URL');
    const method = init?.method ?? 'GET';
    if (method !== 'GET' && method !== 'POST') throw new Error('Unsupported secure remote method');
    const maxBytes = init?.maxResponseBytes ?? 65_536;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 65_536) throw new Error('Invalid secure response limit');
    const id = randomId();
    let rejectCancelled: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      rejectCancelled = () => {
        try { native.cancel(id); } catch { /* Cancellation still rejects in JavaScript. */ }
        reject(new Error('Remote request cancelled'));
      };
      init?.signal?.addEventListener('abort', rejectCancelled, { once: true });
    });
    try {
      const result = await Promise.race([
        native.request(id, target.href, method, init?.headers ?? {}, init?.body ?? null, maxBytes, 10_000), cancelled,
      ]);
      if (init?.signal?.aborted) throw new Error('Remote request cancelled');
      if (!result || !Number.isInteger(result.status) || result.status < 100 || result.status > 599 ||
          typeof result.body !== 'string' || result.body.length > maxBytes || (result.status >= 300 && result.status < 400)) {
        throw new Error('Invalid secure remote response');
      }
      return { status: result.status, ok: result.status >= 200 && result.status < 300,
        json: async () => JSON.parse(result.body) as unknown };
    } finally {
      if (rejectCancelled) init?.signal?.removeEventListener('abort', rejectCancelled);
    }
  };
}

export const safeRemoteFetch = createSafeRemoteFetch(requireOptionalNativeModule<SafeHttpModule>('PiDesktopSafeHttp'),
  () => Array.from(getRandomBytes(16), byte => byte.toString(16).padStart(2, '0')).join(''));
