import { execFile } from 'node:child_process';
import type { Writable } from 'node:stream';
import type { IPty } from 'node-pty';

// The Electron executable runs this entry as Node. The shell and its children
// must retain normal application-launch semantics.
delete process.env.ELECTRON_RUN_AS_NODE;
if (!process.send || process.platform !== 'win32') throw new Error('Missing Windows terminal parent');

let pty: IPty | undefined;
let finishing = false;
function disconnected(): void {
  if (finishing) return;
  finishing = true;
  // Do not run node-pty's asynchronous console enumerator on an old shell PID.
  const agent = (pty as { _agent?: { exitCode?: number } } | undefined)?._agent;
  if (!pty || typeof agent?.exitCode === 'number') process.exit(1);
  execFile('taskkill.exe', ['/PID', String(pty.pid), '/T', '/F'], { windowsHide: true, timeout: 8000 }, () => process.exit(1));
}
process.once('disconnect', disconnected);
process.stdout.on('error', disconnected);
process.stdin.on('error', disconnected);
process.on('error', disconnected);

async function run(): Promise<void> {
  const { spawn } = await import('node-pty');
  const [cols, rows, cwd, shell, ...args] = process.argv.slice(2);
  const terminal = pty = spawn(shell, args, {
    name: 'xterm-256color', cwd, cols: Number(cols), rows: Number(rows),
    env: { ...process.env, TERM: 'xterm-256color' }, useConpty: true,
  });
  const agent = (terminal as unknown as { _agent?: {
    inSocket?: Writable;
    outSocket?: NodeJS.ReadableStream;
    _conoutSocketWorker?: { _worker?: NodeJS.EventEmitter };
  } })._agent;
  // Pipe errors are possible during shell exit and cannot be allowed to crash
  // the application. The host owns the native worker until process teardown.
  agent?.inSocket?.on('error', disconnected);
  agent?.outSocket?.on('error', disconnected);
  agent?._conoutSocketWorker?._worker?.on('error', disconnected);
  // node-pty queues calls in JS until its first output. Keep early input on
  // the bounded pipe and retain only the most recent initial resize.
  let ready = false;
  let size: { cols: number; rows: number } | undefined;
  process.stdin.pause();
  terminal.onData(data => {
    if (!ready && !finishing) {
      ready = true;
      if (size) terminal.resize(size.cols, size.rows);
      process.stdin.resume();
    }
    if (!finishing && !process.stdout.write(data)) terminal.pause();
  });
  process.stdout.on('drain', () => { if (!finishing) terminal.resume(); });
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (data: string) => {
    if (finishing) return;
    terminal.write(data);
    if (agent?.inSocket?.writableNeedDrain) {
      process.stdin.pause();
      agent.inSocket.once('drain', () => process.stdin.resume());
    }
  });
  process.on('message', ({ cols, rows }: { cols: number; rows: number }) => {
    if (!ready) size = { cols, rows };
    else if (!finishing) terminal.resize(cols, rows);
  });
  terminal.onExit(({ exitCode }) => {
    if (finishing) return;
    finishing = true;
    process.stdout.end(() => process.exit(exitCode ?? 1));
  });
  process.send!({ ready: true });
}

void run().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : '无法启动终端';
  if (!process.connected) return disconnected();
  process.send!({ error: message }, disconnected);
});
