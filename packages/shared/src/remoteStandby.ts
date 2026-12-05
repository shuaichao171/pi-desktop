/** A separately authenticated socket, prepared before replacing the live route. */
import type { RemoteWsServerMessage } from './remoteAccess.ts';
import type { RemoteClientTransport, SavedRemoteRoute, WebSocketLike } from './remoteClient.ts';

export type RemoteHello = Extract<RemoteWsServerMessage, { type: 'hello' }>;
const CONTROL_TIMEOUT_MS = 8_000;
const MAX_BUFFERED_EVENTS = 500;

export class RemoteStandbyConnection {
  readonly route: SavedRemoteRoute;
  readonly transport: RemoteClientTransport;
  socket: WebSocketLike | null = null;
  closed = false;
  lastActivityAt = Date.now();
  private readonly environmentId: string;
  private readonly sessionId: string;
  private readonly disposeTransport: boolean;
  private readonly onMessage: (message: RemoteWsServerMessage) => void;
  private readonly onClose: (code: number, reason?: string) => void;
  private sequence = 0;
  private buffering = false;
  private authenticated = false;
  private mode: 'active' | 'standby' | 'opening' = 'opening';
  private standbyTransition: Promise<void> | null = null;
  private activationTransition: Promise<RemoteHello> | null = null;
  private buffered: RemoteWsServerMessage[] = [];
  private control: {
    id?: string; mode: 'active' | 'standby';
    resolve: (hello?: RemoteHello) => void; reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private ping: {
    timestamp: number; resolve: (rtt: number) => void; reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  constructor(options: {
    route: SavedRemoteRoute; transport: RemoteClientTransport; environmentId: string; sessionId: string;
    disposeTransport: boolean;
    onMessage: (message: RemoteWsServerMessage) => void;
    onClose: (code: number, reason?: string) => void;
  }) {
    this.route = options.route;
    this.transport = options.transport;
    this.environmentId = options.environmentId;
    this.sessionId = options.sessionId;
    this.disposeTransport = options.disposeTransport;
    this.onMessage = options.onMessage;
    this.onClose = options.onClose;
  }

  get canActivate(): boolean {
    return this.authenticated && !this.closed && this.socket?.readyState === 1 &&
      (this.mode === 'standby' || this.standbyTransition !== null);
  }

  attach(socket: WebSocketLike, authenticated = false): void {
    this.socket = socket;
    this.authenticated = authenticated;
    socket.onmessage = (event) => {
      if (this.closed) return;
      let message: RemoteWsServerMessage;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (!message || typeof message !== 'object') return;
      this.lastActivityAt = Date.now();
      if (message.type === 'standby' || message.type === 'hello') {
        if (message.environmentId !== this.environmentId || message.sessionId !== this.sessionId ||
            (message.type === 'hello' && message.descriptor?.environmentId !== this.environmentId)) {
          this.fail(1008, 'Handoff identity mismatch');
          return;
        }
        const control = this.control;
        const id = message.type === 'hello' ? message.handoffId : message.id;
        if (control && control.id === id &&
            ((control.mode === 'active' && message.type === 'hello') ||
             (control.mode === 'standby' && message.type === 'standby'))) {
          clearTimeout(control.timer);
          this.control = null;
          this.authenticated = true;
          this.mode = message.type === 'hello' ? 'active' : 'standby';
          control.resolve(message.type === 'hello' ? message : undefined);
        }
        return;
      }
      if (message.type === 'pong' && this.ping?.timestamp === message.ts) {
        const ping = this.ping;
        this.ping = null;
        clearTimeout(ping.timer);
        ping.resolve(Math.max(0, Date.now() - ping.timestamp));
      }
      if (this.buffering && message.type === 'event') {
        if (this.buffered.length >= MAX_BUFFERED_EVENTS) {
          this.fail(1008, 'Handoff event buffer exceeded');
          return;
        }
        this.buffered.push(message);
        return;
      }
      this.onMessage(message);
    };
    socket.onclose = (event) => this.fail(event.code ?? 1006, event.reason);
    socket.onerror = () => this.fail(1006, 'Handoff connection error');
  }

  waitForStandby(): Promise<void> {
    return this.waitForControl('standby').then(() => {});
  }

  private waitForControl(mode: 'active' | 'standby', id?: string): Promise<RemoteHello | undefined> {
    if (this.closed || this.control) return Promise.reject(new Error('Handoff is unavailable'));
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const expired = () => {
        const pending = this.control;
        if (!pending || pending.id !== id) return;
        if (mode === 'active') {
          const progress = this.socket?.lastReceiveProgressAt;
          if (typeof progress === 'number' && Number.isFinite(progress) && progress <= Date.now()) {
            const remaining = Math.min(progress + 10_000, started + 120_000) - Date.now();
            if (remaining > 0) { pending.timer = setTimeout(expired, remaining); return; }
          }
        }
        this.control = null;
        reject(new Error('Handoff acknowledgement timed out'));
      };
      const timer = setTimeout(expired, mode === 'active' ? 10_000 : CONTROL_TIMEOUT_MS);
      this.control = { id, mode, resolve, reject, timer };
    });
  }

  activate(): Promise<RemoteHello> {
    if (this.activationTransition) return this.activationTransition;
    const transition = this.sendActivation();
    this.activationTransition = transition;
    const finish = () => { if (this.activationTransition === transition) this.activationTransition = null; };
    void transition.then(finish, finish);
    return transition;
  }

  private async sendActivation(): Promise<RemoteHello> {
    if (this.standbyTransition) await this.standbyTransition;
    if (!this.canActivate || this.control) throw new Error('Handoff is not ready');
    this.buffering = true;
    this.buffered = [];
    const id = `handoff-${++this.sequence}`;
    const result = this.waitForControl('active', id);
    try { this.socket?.send(JSON.stringify({ type: 'delivery', id, mode: 'active' })); }
    catch { this.fail(1006, 'Handoff activation failed'); }
    const hello = await result;
    if (!hello) throw new Error('Handoff snapshot missing');
    return hello;
  }

  standby(): Promise<void> {
    if (this.standbyTransition) return this.standbyTransition;
    const transition = this.sendStandby();
    this.standbyTransition = transition;
    const finish = () => { if (this.standbyTransition === transition) this.standbyTransition = null; };
    void transition.then(finish, finish);
    return transition;
  }

  private async sendStandby(): Promise<void> {
    if (this.closed || !this.socket || this.socket.readyState !== 1 || this.control) throw new Error('Handoff is not ready');
    this.buffering = false;
    this.buffered = [];
    const id = `handoff-${++this.sequence}`;
    const result = this.waitForControl('standby', id);
    try { this.socket?.send(JSON.stringify({ type: 'delivery', id, mode: 'standby' })); }
    catch { this.fail(1006, 'Handoff standby failed'); }
    await result;
  }

  commit(snapshotSequence: number): void {
    this.buffering = false;
    const queued = this.buffered;
    this.buffered = [];
    for (const message of queued) {
      if (message.type === 'event' && message.channel === 'agent-event' &&
          message.payload.sequence <= snapshotSequence) continue;
      this.onMessage(message);
    }
  }

  probe(): Promise<number> {
    if (this.closed || !this.socket || this.ping) return Promise.reject(new Error('Handoff probe unavailable'));
    return new Promise((resolve, reject) => {
      const timestamp = Date.now();
      const timer = setTimeout(() => {
        this.ping = null;
        reject(new Error('Handoff probe timed out'));
      }, 4_000);
      this.ping = { timestamp, resolve, reject, timer };
      try { this.socket!.send(JSON.stringify({ type: 'ping', ts: timestamp })); }
      catch { this.fail(1006, 'Handoff probe failed'); }
    });
  }

  private fail(code: number, reason?: string): void {
    if (this.closed) return;
    this.close();
    this.onClose(code, reason);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of [this.control, this.ping]) {
      if (!pending) continue;
      clearTimeout(pending.timer);
      pending.reject(new Error('Handoff connection closed'));
    }
    this.control = null;
    this.ping = null;
    this.buffered = [];
    const socket = this.socket;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try { socket.close(1000, 'Handoff closed'); } catch { /* Already closed. */ }
    }
    if (this.disposeTransport) this.transport.dispose?.();
  }
}
