import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

globalThis.__searchFileSystem = fs;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'node:fs/promises' && ['/searchService.ts', '/indexedSearch.ts'].some(path => context.parentURL?.endsWith(path))) {
      const code = `
        const fs = globalThis.__searchFileSystem;
        export const { stat, readFile } = fs;
        export async function open(path, ...args) {
          if (path === globalThis.__sharedSearchRead?.path) {
            globalThis.__sharedSearchRead.started.resolve();
            await globalThis.__sharedSearchRead.resume.promise;
          }
          return fs.open(path, ...args);
        }
        export async function lstat(path) {
          if (path === globalThis.__failSearchEntry) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          const details = await fs.lstat(path);
          const read = globalThis.__sharedSearchRead;
          if (path === read?.path && ++read.checks === 2) setImmediate(() => read.joined.resolve());
          return details;
        }
        export async function opendir(path) {
          if (path === globalThis.__failSearchDirectory) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          return fs.opendir(path);
        }
        export async function realpath(path) {
          if (globalThis.__delaySearchPath) {
            const gate = globalThis.__delaySearchPath;
            globalThis.__delaySearchPath = null;
            await gate;
          }
          return fs.realpath(path);
        }
      `;
      return { url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

test('a cancelled dialog stops before matching a shared read that another dialog still needs', async t => {
  const { searchSessionsPage, piSessionDirectory, cancelDataSearch } = await import('../packages/desktop/src/main/indexedSearch.ts');
  const root = await fs.mkdtemp(join(tmpdir(), 'pi-search-read-'));
  const cwd = join(root, 'project'), directory = piSessionDirectory(root, cwd);
  const path = join(directory, 'shared.jsonl');
  const read = globalThis.__sharedSearchRead = {
    path, checks: 0, started: Promise.withResolvers(), joined: Promise.withResolvers(), resume: Promise.withResolvers(),
  };
  t.after(async () => {
    read.resume.resolve();
    delete globalThis.__sharedSearchRead;
    await fs.rm(root, { recursive: true });
  });
  await fs.mkdir(directory);
  await fs.writeFile(path, [
    { type: 'session', id: 'shared', version: 3, cwd },
    { type: 'message', id: 'q', message: { role: 'user', content: 'needle' } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const search = requestId => searchSessionsPage(root, [cwd], { query: 'needle', requestId });
  const id = crypto.randomUUID(), first = search(id);
  await read.started.promise;
  const second = search(crypto.randomUUID());
  await read.joined.promise;
  cancelDataSearch(id);
  read.resume.resolve();
  const [cancelled, live] = await Promise.all([first, second]);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.diagnostics.indexed, 0);
  assert.equal(live.total, 1);
  assert.equal(live.diagnostics.filesRead, 0);
});

test('a delayed old file search cannot cancel a later search after root resolution', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'pi-search-cancel-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(join(root, 'latest.txt'), '');
  const { searchWorkspaceFiles } = await import('../packages/desktop/src/main/searchService.ts');
  let releaseOld;
  globalThis.__delaySearchPath = new Promise((resolve) => { releaseOld = resolve; });
  const old = searchWorkspaceFiles(root, 'old');
  let releaseLatest;
  globalThis.__delaySearchPath = new Promise((resolve) => { releaseLatest = resolve; });
  const latest = searchWorkspaceFiles(root, 'latest');
  releaseOld();
  const oldResult = await old;
  assert.deepEqual(oldResult.files, []);
  assert.equal(oldResult.truncated, true);
  releaseLatest();
  const result = await latest;
  assert.equal(result.truncated, false);
  assert.equal(result.files[0].name, 'latest.txt');
});

test('unreadable files and directories are skipped without reporting a budget limit', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'pi-search-permissions-'));
  t.after(async () => {
    globalThis.__failSearchDirectory = undefined;
    globalThis.__failSearchEntry = undefined;
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(join(root, 'blocked'));
  await fs.writeFile(join(root, 'blocked', 'nested.txt'), '');
  await fs.writeFile(join(root, 'readable.txt'), '');
  await fs.writeFile(join(root, 'blocked.txt'), '');
  const resolvedRoot = await fs.realpath(root);
  globalThis.__failSearchDirectory = join(resolvedRoot, 'blocked');
  globalThis.__failSearchEntry = join(resolvedRoot, 'blocked.txt');
  const { searchWorkspaceFiles } = await import('../packages/desktop/src/main/searchService.ts');
  const result = await searchWorkspaceFiles(root, 'txt');
  assert.equal(result.truncated, false);
  assert.equal(result.skipped, 2);
  assert.deepEqual(result.files.map((entry) => entry.name), ['readable.txt']);

  // Access can recover without anything in the directory being modified.
  globalThis.__failSearchDirectory = undefined;
  globalThis.__failSearchEntry = undefined;
  const recovered = await searchWorkspaceFiles(root, 'txt');
  assert.deepEqual(recovered.files.map(entry => entry.name).sort(), ['blocked.txt', 'nested.txt', 'readable.txt']);
  assert.equal(recovered.skipped, undefined);
});
