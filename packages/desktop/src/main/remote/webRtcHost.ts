import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as electron from 'electron';
import type { UiRemoteAccessState } from '@pidesktop/shared/remoteAccess';
import type { WebRtcHostConfig } from '@pidesktop/shared/remoteWebRtc';
import { recordDiagnostic } from '../diagnostics.ts';

type Status = NonNullable<UiRemoteAccessState['webRtc']>;

export class WebRtcHost {
  private view: Electron.WebContentsView | undefined;
  private config: WebRtcHostConfig | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private restart: ReturnType<typeof setTimeout> | undefined;
  private status: Status = { status: 'off', error: null };
  private readonly onChange: () => void;

  constructor(onChange: () => void) {
    this.onChange = onChange;
  }

  getStatus(): Status { return this.status; }

  setConfig(config: WebRtcHostConfig): void {
    if (this.config && JSON.stringify(this.config) === JSON.stringify(config)) return;
    this.stop();
    this.config = config;
    void this.start(config);
  }

  stop(): void {
    this.config = undefined;
    clearInterval(this.timer);
    clearTimeout(this.restart);
    const view = this.view;
    this.view = undefined;
    if (view && !view.webContents.isDestroyed()) view.webContents.close();
    this.setStatus({ status: 'off', error: null });
  }

  private setStatus(next: Status): void {
    if (this.status.status === next.status && this.status.error === next.error) return;
    this.status = next;
    this.onChange();
  }

  private async start(config: WebRtcHostConfig): Promise<void> {
    if (this.config !== config || this.view) return;
    let view: Electron.WebContentsView | undefined;
    const retry = (error: string, delay: number) => {
      if (this.config !== config || this.view !== view) return;
      clearInterval(this.timer);
      clearTimeout(this.restart);
      this.view = undefined;
      if (view && !view.webContents.isDestroyed()) view.webContents.close();
      this.restart = setTimeout(() => void this.start(config), delay);
      this.setStatus({ status: 'error', error });
    };
    try {
      const isolatedSession = electron.session.fromPartition('pidesktop-webrtc');
      const allowedPermission = (permission: string) =>
        permission === 'local-network-access' || permission === 'loopback-network';
      isolatedSession.setPermissionCheckHandler((_contents, permission) => allowedPermission(permission));
      isolatedSession.setPermissionRequestHandler((_contents, permission, callback) => callback(allowedPermission(permission)));
      view = new electron.WebContentsView({
        webPreferences: { session: isolatedSession, sandbox: true, backgroundThrottling: false, nodeIntegration: false },
      });
      this.view = view;
      const contents = view.webContents;
      contents.on('console-message', (event) => {
        const match = /^PiWebRtcFailure:(send-stalled|send-buffer-timeout|session-startup-timeout|data-channel-failed|send-queue-limit|receive-frame-limit|transport-failed)$/.exec(event.message);
        if (match) recordDiagnostic({ stage: 'host', action: 'webrtc.transport', outcome: 'failure', code: match[1] });
      });
      const recover = () => retry('WebRTC host process stopped', 3_000);
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', (event) => event.preventDefault());
      contents.on('render-process-gone', recover);
      this.setStatus({ status: 'connecting', error: null });
      const devUrl = !electron.app.isPackaged && process.env.ELECTRON_RENDERER_URL;
      if (devUrl) {
        const url = new URL('webrtc.html', devUrl);
        if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
          throw new Error('The WebRTC development renderer must be on loopback');
        }
        await contents.loadURL(url.href);
      } else {
        const page = join(electron.app.getAppPath(), 'out', 'renderer', 'webrtc.html');
        await contents.loadURL(pathToFileURL(page).href);
      }
      if (this.view !== view) return;
      await contents.executeJavaScript(`globalThis.startPiWebRtcHost(${JSON.stringify(config)})`);
      if (this.view !== view) return;
      let checking = false;
      this.timer = setInterval(() => {
        if (checking || this.view !== view) return;
        checking = true;
        void contents.executeJavaScript('globalThis.piWebRtcHostStatus')
          .then((status: Status) => { if (this.view === view) this.setStatus(status); })
          .catch(recover)
          .finally(() => { checking = false; });
      }, 500);
    } catch {
      retry('Unable to start the WebRTC host', 5_000);
    }
  }
}
