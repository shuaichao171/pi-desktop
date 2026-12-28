import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
export type ProcessRunner = (file: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string | Buffer; timeout?: number; maxBytes?: number }) => Promise<{ stdout: string; stderr: string }>;
export const runFeatureProcess: ProcessRunner = (file, args, options = {}) => new Promise((resolve, reject) => {
  const child = spawn(file, args, { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const stdout: Buffer[] = [], stderr: Buffer[] = []; let size = 0, failed = false;
  const timer = setTimeout(() => { failed = true; child.kill(); reject(new Error(`${file} timed out`)); }, options.timeout ?? 30_000);
  const collect = (target: Buffer[]) => (data: Buffer) => { size += data.length; if (size > (options.maxBytes ?? 32 * 1024 * 1024)) { failed = true; child.kill(); reject(new Error(`${file} output exceeds limit`)); } else target.push(data); };
  child.stdout.on('data', collect(stdout)); child.stderr.on('data', collect(stderr));
  child.once('error', error => { clearTimeout(timer); failed = true; reject(error); });
  child.once('close', code => { clearTimeout(timer); if (failed) return; const out = Buffer.concat(stdout).toString('utf8'), err = Buffer.concat(stderr).toString('utf8'); if (code === 0) resolve({ stdout: out, stderr: err }); else reject(new Error(`${file} exited ${code}: ${err.trim() || out.trim()}`)); });
  child.stdin.on('error', () => {}); child.stdin.end(options.input);
});
function trimIncompleteUtf8Tail(buffer: Buffer): Buffer {
  if (buffer.length === 0) return buffer;
  const last = buffer[buffer.length - 1]!;
  if (last < 0x80) return buffer;
  let leadIndex = buffer.length - 1;
  const minIndex = Math.max(0, buffer.length - 4);
  while (leadIndex > minIndex && (buffer[leadIndex]! & 0xc0) === 0x80) leadIndex--;
  const lead = buffer[leadIndex]!;
  let expected = 1;
  if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return buffer;
  return buffer.length - leadIndex < expected ? buffer.subarray(0, leadIndex) : buffer;
}
/** Streams up to `maxBytes` of stdout and stops the child cleanly once truncated, avoiding OOM/limit failures on huge diffs. */
export const runFeatureProcessTruncated = (
  file: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string | Buffer; timeout?: number; maxBytes: number },
): Promise<{ stdout: string; truncated: boolean }> => new Promise((resolve, reject) => {
  const child = spawn(file, args, { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  let outBytes = 0, errBytes = 0, truncated = false, settled = false;
  const finish = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); fn(); };
  const timer = setTimeout(() => finish(() => { child.stdout.destroy(); child.stderr.destroy(); child.kill(); reject(new Error(`${file} timed out`)); }), options.timeout ?? 30_000);
  child.stdout.on('error', () => {}); child.stderr.on('error', () => {});
  child.stdout.on('data', (data: Buffer) => {
    if (truncated || settled) return;
    if (outBytes + data.length > options.maxBytes) {
      const remaining = options.maxBytes - outBytes;
      if (remaining > 0) stdout.push(data.subarray(0, remaining));
      outBytes = options.maxBytes;
      truncated = true;
      child.stdout.destroy();
      child.kill();
    } else {
      outBytes += data.length;
      stdout.push(data);
    }
  });
  child.stderr.on('data', (data: Buffer) => {
    if (errBytes >= 1024 * 1024) return;
    const slice = data.subarray(0, 1024 * 1024 - errBytes);
    errBytes += slice.length;
    stderr.push(slice);
  });
  child.once('error', error => finish(() => reject(error)));
  child.once('close', code => finish(() => {
    const rawOut = Buffer.concat(stdout);
    const out = (truncated ? trimIncompleteUtf8Tail(rawOut) : rawOut).toString('utf8');
    if (truncated || code === 0) resolve({ stdout: out, truncated });
    else {
      const err = Buffer.concat(stderr).toString('utf8');
      reject(new Error(`${file} exited ${code}: ${err.trim() || out.trim()}`));
    }
  }));
  child.stdin.on('error', () => {}); child.stdin.end(options.input);
});
/** Hashes stdout incrementally in O(1) memory with no size cap (for worktree fingerprints over large tracked files). */
export const hashFeatureProcessStdout = (
  file: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string | Buffer; timeout?: number } = {},
): Promise<string> => new Promise((resolve, reject) => {
  const child = spawn(file, args, { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const hash = createHash('sha256');
  const stderr: Buffer[] = [];
  let errBytes = 0, settled = false;
  const finish = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); fn(); };
  const timer = setTimeout(() => finish(() => { child.stdout.destroy(); child.stderr.destroy(); child.kill(); reject(new Error(`${file} timed out`)); }), options.timeout ?? 30_000);
  child.stdout.on('error', () => {}); child.stderr.on('error', () => {});
  child.stdout.on('data', (data: Buffer) => { hash.update(data); });
  child.stderr.on('data', (data: Buffer) => {
    if (errBytes >= 1024 * 1024) return;
    const slice = data.subarray(0, 1024 * 1024 - errBytes);
    errBytes += slice.length;
    stderr.push(slice);
  });
  child.once('error', error => finish(() => reject(error)));
  child.once('close', code => finish(() => {
    if (code === 0) resolve(hash.digest('hex'));
    else reject(new Error(`${file} exited ${code}: ${Buffer.concat(stderr).toString('utf8').trim()}`));
  }));
  child.stdin.on('error', () => {}); child.stdin.end(options.input);
});
/** Keeps the system config: Git for Windows stores core.autocrlf and the credential helper there. */
export function safeGitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra, GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1' };
  for (const key of Object.keys(env)) if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_COUNT|CONFIG_KEY_|CONFIG_VALUE_)/.test(key) && !(key in extra)) delete env[key];
  return env;
}
