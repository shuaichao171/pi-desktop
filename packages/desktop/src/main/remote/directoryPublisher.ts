import { createHmac, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import {
  DIRECTORY_RECORD_TTL_MS, DIRECTORY_REFRESH_MS, directoryDeviceId, directoryReadTokenHash,
  directoryRecordMessage, directoryIdentityMessage, normalizeDirectoryRoute,
  type RemoteDirectoryRoute, type SignedDirectoryRecord,
} from '@pidesktop/shared/remoteDirectory';

export interface DirectoryPublisherConfig {
  readonly url: string;
  readonly signingKey: string;
  readonly environmentId: string;
  readonly registrationToken?: string;
  readonly origin: string | null;
}

export interface DirectoryPublisherStatus {
  readonly status: 'off' | 'publishing' | 'online' | 'error';
  readonly error: string | null;
  readonly expiresAt: number | null;
}

export function directoryRoute(url: string, signingKey: string): RemoteDirectoryRoute {
  const bytes = Buffer.from(signingKey, 'base64');
  const key = createPrivateKey({ key: bytes, format: 'der', type: 'pkcs8' });
  const { x } = createPublicKey(key).export({ format: 'jwk' });
  if (key.asymmetricKeyType !== 'ed25519' || !x) throw new Error('Invalid directory identity');
  return normalizeDirectoryRoute({ url, publicKey: Buffer.from(x, 'base64url').toString('hex'),
    readToken: createHmac('sha256', bytes).update('pidesktop-directory-read-v1').digest('hex') });
}

export function createDirectoryIdentityProof(config: Pick<DirectoryPublisherConfig, 'signingKey' | 'environmentId'>,
  origin: string, nonce: string) {
  const key = createPrivateKey({ key: Buffer.from(config.signingKey, 'base64'), format: 'der', type: 'pkcs8' });
  const { x } = createPublicKey(key).export({ format: 'jwk' });
  if (!x) throw new Error('Invalid directory identity');
  const proof = { version: 1 as const, deviceId: directoryDeviceId(Buffer.from(x, 'base64url').toString('hex')),
    environmentId: config.environmentId, origin, nonce, issuedAt: Date.now() };
  return { ...proof, signature: sign(null, directoryIdentityMessage(proof), key).toString('hex') };
}

/** Publishes only a short signed address lease, never a chat/session credential. */
export class DirectoryPublisher {
  private config: DirectoryPublisherConfig | null = null;
  private state: DirectoryPublisherStatus = { status: 'off', error: null, expiresAt: null };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private request: AbortController | undefined;
  private generation = 0;
  private revision = 0;
  private failures = 0;
  private readonly onChange: () => void;
  private readonly fetcher: typeof fetch;
  private readonly renewalMs: number;

  constructor(onChange: () => void, fetcher: typeof fetch = globalThis.fetch, renewalMs = DIRECTORY_REFRESH_MS) {
    this.onChange = onChange;
    this.fetcher = fetcher;
    this.renewalMs = renewalMs;
  }

  getStatus(): DirectoryPublisherStatus { return this.state; }

  setConfig(config: DirectoryPublisherConfig): void {
    if (JSON.stringify(this.config) === JSON.stringify(config)) return;
    const previous = this.config;
    this.cancel();
    this.config = config;
    this.failures = 0;
    // Retire an old directory when the configured destination/identity changes.
    if (previous && (previous.url !== config.url || previous.signingKey !== config.signingKey)) {
      void this.send(previous, null).catch(() => {});
    }
    void this.publish(this.generation);
  }

  async stop(): Promise<void> {
    const previous = this.config;
    this.cancel();
    this.config = null;
    this.update({ status: 'off', error: null, expiresAt: null });
    if (previous) await this.send(previous, null).catch(() => {});
  }

  private cancel(): void {
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.request?.abort();
    this.request = undefined;
  }

  private update(status: DirectoryPublisherStatus): void {
    this.state = status;
    this.onChange();
  }

  private async send(config: DirectoryPublisherConfig, origin: string | null, controller = new AbortController()): Promise<SignedDirectoryRecord> {
    const route = directoryRoute(config.url, config.signingKey);
    const now = Date.now();
    this.revision = Math.max(now, this.revision + 1);
    const record = { version: 1 as const, deviceId: directoryDeviceId(route.publicKey),
      publicKey: route.publicKey, environmentId: config.environmentId, origin,
      issuedAt: now, expiresAt: now + DIRECTORY_RECORD_TTL_MS, revision: this.revision,
      readTokenHash: directoryReadTokenHash(route.readToken) };
    const key = createPrivateKey({ key: Buffer.from(config.signingKey, 'base64'), format: 'der', type: 'pkcs8' });
    const signed = { ...record, signature: sign(null, directoryRecordMessage(record), key).toString('hex') };
    const timeout = setTimeout(() => controller.abort(), 3_000);
    try {
      const response = await this.fetcher(`${route.url}/v1/devices/${record.deviceId}`, {
        method: 'PUT', redirect: 'error', signal: controller.signal,
        headers: { 'content-type': 'application/json',
          ...(config.registrationToken ? { authorization: `Bearer ${config.registrationToken}` } : {}) },
        body: JSON.stringify(signed),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error(`Directory publish failed (${response.status})`);
      return signed;
    } finally { clearTimeout(timeout); }
  }

  private async publish(generation: number): Promise<void> {
    const config = this.config;
    if (!config || generation !== this.generation) return;
    this.update({ ...this.state, status: 'publishing', error: null });
    const controller = new AbortController();
    this.request = controller;
    let retryMs = this.renewalMs;
    try {
      const record = await this.send(config, config.origin, controller);
      if (generation !== this.generation) return;
      this.failures = 0;
      this.update({ status: 'online', error: null, expiresAt: record.expiresAt });
    } catch {
      if (generation !== this.generation) return;
      retryMs = Math.min(60_000, 15_000 * 2 ** Math.min(this.failures++, 2));
      // Fetch errors may include an address or header; expose a fixed message only.
      this.update({ status: 'error', error: '地址同步失败，稍后自动重试 / Address sync failed; retrying', expiresAt: this.state.expiresAt });
    } finally {
      if (generation === this.generation && this.config) {
        this.request = undefined;
        this.timer = setTimeout(() => void this.publish(generation), retryMs);
        this.timer.unref?.();
      }
    }
  }
}
