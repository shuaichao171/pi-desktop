import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import type { IPty } from 'node-pty';
import type { WorkspaceTerminalEvent, WorkspaceTerminalSnapshot } from '@pidesktop/shared/workbenchFeatures';
import { workspaceKey } from './workspaceKey.ts';
type Terminal = { pty: IPty; snapshot: WorkspaceTerminalSnapshot; pending: Map<number, number>; pendingBytes: number; paused: boolean; buffer: string; released?: boolean; timer?: ReturnType<typeof setTimeout> };
type PtyAgentSocket = { on?(event: 'error', listener: (error: Error) => void): unknown; destroy?(): void };
// node-pty exposes no handle-only cleanup API for an already exited ConPTY.
type PtyAgent = {
  inSocket?: PtyAgentSocket; outSocket?: PtyAgentSocket;
  _useConpty?: boolean; _useConptyDll?: boolean; exitCode?: number; pty?: number;
  _ptyNative?: { kill(id: number, useConptyDll: boolean): void };
  _conoutSocketWorker?: { dispose?(): void; _worker?: { on?(event: 'error', listener: (error: Error) => void): unknown; unref?(): void } };
};
function ptyAgent(pty: IPty): PtyAgent | undefined {
  return (pty as unknown as { _agent?: PtyAgent })._agent;
}
function agentSockets(pty: IPty): PtyAgentSocket[] {
  const agent = ptyAgent(pty);
  const sockets = agent ? [agent.inSocket, agent.outSocket] : [];
  return sockets.filter((socket): socket is PtyAgentSocket => Boolean(socket));
}
export class WorkspaceTerminalService {
  private terminal: Terminal | null = null; private opening = false; private disposed = false;
  private currentCwd: () => string; private emit: (event: WorkspaceTerminalEvent) => void;
  constructor(currentCwd: () => string, emit: (event: WorkspaceTerminalEvent) => void) { this.currentCwd = currentCwd; this.emit = emit; }
  private dimensions(cols: number, rows: number) { if (!Number.isInteger(cols) || cols < 10 || cols > 500 || !Number.isInteger(rows) || rows < 2 || rows > 300) throw new Error('终端尺寸无效'); }
  private terminalFor(cwd: string) {
    const terminal = this.terminal;
    if (!terminal || workspaceKey(terminal.snapshot.cwd) !== workspaceKey(cwd)) return null;
    // The renderer subscribes by the active spelling, including trailing separators.
    terminal.snapshot.cwd = cwd;
    return terminal;
  }
  async get(cwd: string): Promise<WorkspaceTerminalSnapshot | null> {
    if (cwd !== this.currentCwd()) throw new Error('工作区已切换');
    const terminal = this.terminalFor(cwd);
    if (!terminal) return null;
    this.flush(terminal);
    return structuredClone(terminal.snapshot);
  }
  async open(request: { cwd: string; cols: number; rows: number }): Promise<WorkspaceTerminalSnapshot> {
    this.dimensions(request.cols, request.rows);
    if (this.disposed) throw new Error('终端服务已关闭');
    if (request.cwd !== this.currentCwd() || this.opening) throw new Error('工作区已切换或终端正在启动');
    if (this.terminal?.snapshot.running) {
      if (!this.terminalFor(request.cwd)) throw new Error(`已有终端位于 ${this.terminal.snapshot.cwd}，请返回该项目关闭后再启动另一个终端`);
      return structuredClone(this.terminal.snapshot);
    }
    this.opening = true;
    try {
      const cwd = await realpath(request.cwd); if (!(await stat(cwd)).isDirectory()) throw new Error('工作区不是目录');
      const pty = await import('node-pty');
      if (this.disposed) throw new Error('终端服务已关闭');
      if (request.cwd !== this.currentCwd()) throw new Error('工作区已切换');
      const shell = process.platform === 'win32' ? 'powershell.exe' : process.env.SHELL || '/bin/bash';
      const processPty = pty.spawn(shell, process.platform === 'win32' ? ['-NoLogo', '-NoProfile'] : [], { name: 'xterm-256color', cwd, cols: request.cols, rows: request.rows, env: { ...process.env, TERM: 'xterm-256color' }, useConpty: process.platform === 'win32' });
      const terminal: Terminal = { pty: processPty, snapshot: { id: randomUUID(), cwd: request.cwd, shell, running: true, output: '', sequence: 0, truncated: false }, pending: new Map(), pendingBytes: 0, paused: false, buffer: '' };
      this.terminal = terminal;
      // node-pty leaves its ConPTY pipes without 'error' listeners: a queued
      // write that fails after the shell tree dies surfaces as an
      // uncaughtException (write EPIPE) in the host long after dispose(),
      // crashing test runs. Swallow pipe errors for the socket's lifetime.
      for (const socket of agentSockets(processPty)) try { socket.on?.('error', () => {}); } catch {}
      // The conout worker pipes ConPTY output into the out socket without any
      // error handler; once teardown destroys that socket its write fails
      // (EPIPE / "ended by the other party"), the worker throws, and the Worker
      // re-emits 'error' on this thread with no listener — an uncaughtException
      // that failed Windows CI. The worker is disposable at that point.
      try { ptyAgent(processPty)?._conoutSocketWorker?._worker?.on?.('error', () => {}); } catch {}
      processPty.onData(data => {
        terminal.snapshot.output += data; if (terminal.snapshot.output.length > 256 * 1024) { terminal.snapshot.output = terminal.snapshot.output.slice(-256 * 1024); terminal.snapshot.truncated = true; }
        terminal.buffer += data;
        if (terminal.buffer.length + terminal.pendingBytes > 256 * 1024 && !terminal.paused) { terminal.paused = true; processPty.pause(); }
        if (!terminal.timer) terminal.timer = setTimeout(() => this.flush(terminal), 16);
      });
      processPty.onExit(({ exitCode }) => { this.flush(terminal); terminal.snapshot.running = false; terminal.snapshot.exitCode = exitCode; this.release(terminal); terminal.snapshot.sequence++; this.emit({ id: terminal.snapshot.id, cwd: terminal.snapshot.cwd, sequence: terminal.snapshot.sequence, type: 'exit', exitCode }); });
      return structuredClone(terminal.snapshot);
    } finally { this.opening = false; }
  }
  private flush(terminal: Terminal) {
    if (terminal.timer) clearTimeout(terminal.timer); terminal.timer = undefined;
    while (terminal.buffer.length) { const data = terminal.buffer.slice(0, 64 * 1024); terminal.buffer = terminal.buffer.slice(data.length); const sequence = ++terminal.snapshot.sequence; terminal.pending.set(sequence, data.length); terminal.pendingBytes += data.length; this.emit({ id: terminal.snapshot.id, cwd: terminal.snapshot.cwd, sequence, type: 'data', data }); }
  }
  private owned(id: string) { if (typeof id !== 'string' || !this.terminal || this.terminal.snapshot.id !== id || this.terminal.snapshot.cwd !== this.currentCwd()) throw new Error('终端不属于当前工作区'); return this.terminal; }
  write(request: { id: string; data: string }) { const terminal = this.owned(request.id); if (!terminal.snapshot.running || typeof request.data !== 'string' || request.data.length > 64 * 1024) throw new Error('终端输入无效'); terminal.pty.write(request.data); }
  resize(request: { id: string; cols: number; rows: number }) { this.dimensions(request.cols, request.rows); const terminal = this.owned(request.id); if (terminal.snapshot.running) terminal.pty.resize(request.cols, request.rows); }
  acknowledge(request: { id: string; sequence: number }) { const terminal = this.owned(request.id); if (!Number.isSafeInteger(request.sequence) || request.sequence < 0 || request.sequence > terminal.snapshot.sequence) throw new Error('终端回执无效'); for (const [sequence, size] of terminal.pending) if (sequence <= request.sequence) { terminal.pending.delete(sequence); terminal.pendingBytes -= size; } if (terminal.paused && terminal.pendingBytes + terminal.buffer.length < 64 * 1024 && terminal.snapshot.running) { terminal.paused = false; terminal.pty.resume(); } }
  async close(id: string) { const terminal = this.owned(id); await this.stop(terminal); }
  /**
   * Releases a terminal belonging to a workspace that is going away.
   *
   * close() only accepts the terminal of the *current* workspace, so removing a
   * project while another one is active used to leave its shell running with an id
   * the renderer could never present again: the workspace came back without its
   * terminal pane and the orphaned pty blocked every later open() with
   * "已有终端位于 <removed path>" until the app restarted.
   */
  async closeForWorkspace(cwd: string): Promise<boolean> {
    const terminal = this.terminal;
    if (!terminal || workspaceKey(terminal.snapshot.cwd) !== workspaceKey(cwd)) return false;
    await this.stop(terminal);
    return true;
  }
  private release(terminal: Terminal, treeStopped = false) {
    if (terminal.released) return;
    terminal.released = true;
    const agent = ptyAgent(terminal.pty);
    // On system ConPTY, node-pty 1.1's kill() forks a console enumerator.
    // After exit that helper fails and retries killing the old PID five
    // seconds later, when it may belong to another process. Release only
    // the pseudoconsole handle and its worker once exit is confirmed.
    if (agent?._useConpty === true && agent._useConptyDll === false && (treeStopped || typeof agent.exitCode === 'number')
      && typeof agent.pty === 'number' && typeof agent._ptyNative?.kill === 'function'
      && typeof agent._conoutSocketWorker?.dispose === 'function') {
      try { agent._ptyNative.kill(agent.pty, false); } catch {}
      try { agent._conoutSocketWorker.dispose(); } catch {}
    } else {
      try { terminal.pty.kill(); } catch {}
    }
    // The non-DLL ConPTY kill path only marks the agent sockets unreadable and
    // its conout worker thread can stay blocked on the console pipe after the
    // shell tree died; both keep a short-lived host process's event loop alive
    // forever (test runners hang on exit). Destroy the pipes and unref the
    // blocked worker so the host may exit.
    for (const socket of agentSockets(terminal.pty)) try { socket.destroy?.(); } catch {}
    try { agent?._conoutSocketWorker?._worker?.unref?.(); } catch {}
  }
  private async stop(terminal: Terminal) {
    let treeStopped = false;
    if (terminal.snapshot.running) {
      if (process.platform === 'win32') {
        treeStopped = typeof ptyAgent(terminal.pty)?.exitCode === 'number'
          || await new Promise<boolean>(resolve => execFile('taskkill.exe', ['/PID', String(terminal.pty.pid), '/T', '/F'], { windowsHide: true, timeout: 8000 }, error => resolve(!error)));
      } else { try { process.kill(-terminal.pty.pid, 'SIGTERM'); } catch {} }
    }
    this.release(terminal, treeStopped);
    if (terminal.timer) clearTimeout(terminal.timer); terminal.snapshot.running = false;
    if (this.terminal === terminal) this.terminal = null;
  }
  async dispose() { this.disposed = true; if (this.terminal) await this.stop(this.terminal); }
}
