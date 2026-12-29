import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function entry(): string {
  if (!process.versions.electron) return join(dirname(fileURLToPath(import.meta.url)), 'windowsTerminalHost.ts');
  const { app } = createRequire(import.meta.url)('electron') as typeof import('electron');
  return join(app.getAppPath(), 'out', 'main', 'windowsTerminalHost.mjs').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
}

/**
 * ConPTY and its output worker can retain native handles even after both
 * sockets and the shell have closed. One process owns exactly one console.
 * Keep the bulk data on bounded pipes so a slow renderer can apply pressure
 * all the way back to the shell. IPC carries only startup and resize messages.
 */
export function spawn(shell: string, args: string[], options: { cwd: string; cols: number; rows: number }) {
  const child = fork(entry(), [String(options.cols), String(options.rows), options.cwd, shell, ...args], {
    execArgv: [], windowsHide: true, stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  const input = child.stdin, output = child.stdout;
  if (!input || !output) {
    // Resource exhaustion can produce a ChildProcess with no pipes, followed
    // by an asynchronous spawn error. Surface one failure to the caller.
    child.once('error', () => {});
    if (child.pid) child.kill();
    throw new Error('终端进程管道创建失败');
  }
  output.setEncoding('utf8');
  let exited = false;
  let onExit: (event: { exitCode: number }) => void;
  let fail: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    fail = reject;
    const timer = setTimeout(() => reject(new Error('终端进程启动超时')), 15_000);
    child.once('message', (message: { ready?: boolean; error?: string }) => {
      clearTimeout(timer);
      if (message?.ready) resolve();
      else reject(new Error(message?.error || '终端启动失败'));
    });
    child.once('close', () => {
      clearTimeout(timer);
      reject(new Error('终端进程在启动时退出'));
    });
  });
  child.once('exit', () => { exited = true; });
  const closed = new Promise<void>(resolve => {
    // close follows the last stdout bytes, whereas exit can precede them.
    child.once('close', code => {
      exited = true;
      resolve();
      onExit?.({ exitCode: code ?? 1 });
    });
  });
  const broken = (error: Error) => {
    fail(error);
    if (child.connected) child.disconnect();
  };
  child.on('error', broken);
  input.on('error', broken);
  output.on('error', broken);
  return {
    pid: child.pid!, ready, closed,
    get exited() { return exited; },
    onExit(listener: typeof onExit) { onExit = listener; },
    onData(listener: (data: string) => void) { output.on('data', listener); },
    pause() { output.pause(); },
    resume() { output.resume(); },
    write(data: string) {
      if (!input.writable) throw new Error('终端已关闭');
      if (input.writableLength >= 1024 * 1024) throw new Error('终端输入队列已满，请稍后重试');
      input.write(data);
    },
    resize(cols: number, rows: number) {
      if (child.connected) child.send({ cols, rows });
    },
    kill() { if (!exited) child.kill(); },
  };
}
