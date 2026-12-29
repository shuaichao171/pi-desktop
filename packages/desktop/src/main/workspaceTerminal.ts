import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import type { IPty } from 'node-pty';
import type { WorkspaceTerminalEvent, WorkspaceTerminalSnapshot } from '@pidesktop/shared/workbenchFeatures';
import { workspaceKey } from './workspaceKey.ts';
type TerminalPty = Pick<IPty, 'pid' | 'resize' | 'pause' | 'resume' | 'kill'> & {
  ready?: Promise<void>; closed?: Promise<void>; readonly exited?: boolean;
  write(data: string): void;
  onData(listener: (data: string) => void): void;
  onExit(listener: (event: { exitCode: number }) => void): void;
};
type Terminal = { pty: TerminalPty; snapshot: WorkspaceTerminalSnapshot; pending: Map<number, number>; pendingBytes: number; paused: boolean; buffer: string; released?: boolean; stopping?: Promise<void>; timer?: ReturnType<typeof setTimeout> };
const SCROLLBACK = 256 * 1024;
const OUTPUT_CHUNK = 64 * 1024;
const MAX_PENDING_EVENTS = 1024;
export class WorkspaceTerminalService {
  private terminal: Terminal | null = null;
  private opening: { cwd: string } | null = null;
  private disposed = false;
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
  private readSnapshot(terminal: Terminal): WorkspaceTerminalSnapshot {
    // Publish buffered output and its cursor together before copying the snapshot.
    this.flush(terminal);
    return structuredClone(terminal.snapshot);
  }
  async get(cwd: string): Promise<WorkspaceTerminalSnapshot | null> {
    if (cwd !== this.currentCwd()) throw new Error('工作区已切换');
    if (this.opening) return null;
    const terminal = this.terminalFor(cwd);
    return terminal && !terminal.stopping ? this.readSnapshot(terminal) : null;
  }
  async open(request: { cwd: string; cols: number; rows: number }): Promise<WorkspaceTerminalSnapshot> {
    this.dimensions(request.cols, request.rows);
    if (this.disposed) throw new Error('终端服务已关闭');
    if (request.cwd !== this.currentCwd() || this.opening) throw new Error('工作区已切换或终端正在启动');
    if (this.terminal?.stopping) throw new Error('终端正在关闭，请稍后再试');
    if (this.terminal?.snapshot.running) {
      if (!this.terminalFor(request.cwd)) throw new Error(`已有终端位于 ${this.terminal.snapshot.cwd}，请返回该项目关闭后再启动另一个终端`);
      return this.readSnapshot(this.terminal);
    }
    const opening = this.opening = { cwd: request.cwd };
    try {
      const cwd = await realpath(request.cwd); if (!(await stat(cwd)).isDirectory()) throw new Error('工作区不是目录');
      const pty = process.platform === 'win32' ? await import('./windowsTerminalProcess.ts') : await import('node-pty');
      if (this.disposed) throw new Error('终端服务已关闭');
      // A removed project may already have been reopened at the same path.
      if (opening !== this.opening || request.cwd !== this.currentCwd()) throw new Error('工作区已切换');
      const shell = process.platform === 'win32' ? 'powershell.exe' : process.env.SHELL || '/bin/bash';
      const processPty: TerminalPty = pty.spawn(shell, process.platform === 'win32' ? ['-NoLogo', '-NoProfile'] : [], {
        name: 'xterm-256color', cwd, cols: request.cols, rows: request.rows, env: { ...process.env, TERM: 'xterm-256color' },
      });
      const terminal: Terminal = { pty: processPty, snapshot: { id: randomUUID(), cwd: request.cwd, shell, running: true, output: '', sequence: 0, truncated: false }, pending: new Map(), pendingBytes: 0, paused: false, buffer: '' };
      this.terminal = terminal;
      let started = !processPty.ready;
      processPty.onData(data => {
        if (terminal.released || terminal.stopping) return;
        terminal.buffer += data;
        this.applyBackpressure(terminal);
        if (started && !terminal.timer) terminal.timer = setTimeout(() => this.flush(terminal), 16);
      });
      processPty.onExit(({ exitCode }) => {
        if (terminal.released || terminal.stopping) return;
        if (started) this.flush(terminal);
        terminal.snapshot.running = false;
        terminal.snapshot.exitCode = exitCode;
        terminal.released = true;
        terminal.pending.clear();
        terminal.pendingBytes = 0;
        if (started) this.emit({ id: terminal.snapshot.id, cwd: terminal.snapshot.cwd, sequence: ++terminal.snapshot.sequence, type: 'exit', exitCode });
      });
      try {
        await processPty.ready;
        if (this.disposed) throw new Error('终端服务已关闭');
        if (this.opening !== opening || request.cwd !== this.currentCwd()) throw new Error('工作区已切换');
        started = true;
        return this.readSnapshot(terminal);
      } catch (error) {
        await this.stop(terminal);
        throw error;
      }
    } finally {
      if (this.opening === opening) this.opening = null;
    }
  }
  private applyBackpressure(terminal: Terminal) {
    // Even a one-character event needs its own sequence and acknowledgement.
    if (!terminal.paused && (terminal.pending.size >= MAX_PENDING_EVENTS || terminal.buffer.length + terminal.pendingBytes > SCROLLBACK)) {
      terminal.paused = true;
      terminal.pty.pause();
    }
  }
  private flush(terminal: Terminal) {
    if (terminal.timer) clearTimeout(terminal.timer); terminal.timer = undefined;
    if (!terminal.buffer) return;
    // Trim once per batch, not once per pipe chunk. Retain only the latest
    // scrollback even when a fast command emits many small chunks.
    terminal.snapshot.output += terminal.buffer;
    if (terminal.snapshot.output.length > SCROLLBACK) {
      terminal.snapshot.output = terminal.snapshot.output.slice(-SCROLLBACK).replace(/^[\uDC00-\uDFFF]/, '');
      terminal.snapshot.truncated = true;
    }
    while (terminal.buffer.length) {
      let end = Math.min(terminal.buffer.length, OUTPUT_CHUNK);
      if (end < terminal.buffer.length && /[\uD800-\uDBFF]/.test(terminal.buffer[end - 1]!)) end--;
      const data = terminal.buffer.slice(0, end);
      terminal.buffer = terminal.buffer.slice(end);
      const sequence = ++terminal.snapshot.sequence;
      terminal.pending.set(sequence, data.length);
      terminal.pendingBytes += data.length;
      this.applyBackpressure(terminal);
      this.emit({ id: terminal.snapshot.id, cwd: terminal.snapshot.cwd, sequence, type: 'data', data });
    }
  }
  private owned(id: string) { if (typeof id !== 'string' || !this.terminal || this.terminal.snapshot.id !== id || this.terminal.snapshot.cwd !== this.currentCwd()) throw new Error('终端不属于当前工作区'); return this.terminal; }
  write(request: { id: string; data: string }) { const terminal = this.owned(request.id); if (!terminal.snapshot.running || typeof request.data !== 'string' || request.data.length > 64 * 1024) throw new Error('终端输入无效'); terminal.pty.write(request.data); }
  resize(request: { id: string; cols: number; rows: number }) { this.dimensions(request.cols, request.rows); const terminal = this.owned(request.id); if (terminal.snapshot.running) terminal.pty.resize(request.cols, request.rows); }
  acknowledge(request: { id: string; sequence: number }) {
    const terminal = this.owned(request.id);
    if (!Number.isSafeInteger(request.sequence) || request.sequence < 0 || request.sequence > terminal.snapshot.sequence) throw new Error('终端回执无效');
    for (const [sequence, size] of terminal.pending) {
      if (sequence > request.sequence) break;
      terminal.pending.delete(sequence);
      terminal.pendingBytes -= size;
    }
    if (terminal.paused && terminal.pending.size < MAX_PENDING_EVENTS / 2 && terminal.pendingBytes + terminal.buffer.length < OUTPUT_CHUNK && terminal.snapshot.running) {
      terminal.paused = false;
      terminal.pty.resume();
    }
  }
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
    const key = workspaceKey(cwd);
    const cancelled = this.opening !== null && workspaceKey(this.opening.cwd) === key;
    if (cancelled) this.opening = null;
    const terminal = this.terminal;
    if (!terminal || workspaceKey(terminal.snapshot.cwd) !== key) return cancelled;
    await this.stop(terminal);
    return true;
  }
  private stop(terminal: Terminal): Promise<void> {
    return terminal.stopping ??= this.stopPty(terminal);
  }
  private async stopPty(terminal: Terminal) {
    if (terminal.timer) clearTimeout(terminal.timer);
    terminal.released = true;
    if (terminal.snapshot.running) {
      terminal.snapshot.running = false;
      const pty = terminal.pty;
      if (process.platform === 'win32') {
        // Kill the owned helper tree together. Its PID remains valid while
        // the console is flushing the shell's final bytes.
        if (terminal.paused) pty.resume();
        if (!pty.exited && pty.pid) {
          const stopped = await new Promise<boolean>(resolve => execFile('taskkill.exe', ['/PID', String(pty.pid), '/T', '/F'], { windowsHide: true, timeout: 8000 }, error => resolve(!error)));
          if (!stopped && !pty.exited) pty.kill();
        }
        await pty.closed;
      } else {
        try { process.kill(-pty.pid, 'SIGTERM'); } catch {}
        try { pty.kill(); } catch {}
      }
    }
    if (this.terminal === terminal) this.terminal = null;
  }
  async dispose() { this.disposed = true; if (this.terminal) await this.stop(this.terminal); }
}
