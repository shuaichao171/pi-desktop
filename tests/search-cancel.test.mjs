import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

globalThis.__searchFileSystem = fs;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'node:fs/promises' && ['/searchService.ts', '/indexedSearch.ts', '/workspaceFileRead.ts'].some(path => context.parentURL?.endsWith(path))) {
      const code = `
        const fs = globalThis.__searchFileSystem;
        export async function stat(path) {
          const details = await fs.stat(path);
          const probe = globalThis.__projectSearchProbe;
          if (probe && path === probe.root && probe.remaining > 0) {
            if (--probe.remaining === 0) probe.ready.resolve();
            await probe.ready.promise;
          }
          return details;
        }
        export async function open(path, ...args) {
          const probe = globalThis.__projectSearchProbe;
          if (probe) probe.reads++;
          if (path === globalThis.__sharedSearchRead?.path) {
            globalThis.__sharedSearchRead.started.resolve();
            await globalThis.__sharedSearchRead.resume.promise;
          }
          if (probe?.openFile) return probe.openFile(path, ...args);
          return fs.open(path, ...args);
        }
        export async function lstat(path) {
          if (path === globalThis.__failSearchEntry) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          const details = await fs.lstat(path);
          const probe = globalThis.__projectSearchProbe;
          if (path === probe?.coarseDirectory) details.mtimeMs = details.ctimeMs = probe.stamp;
          if (probe?.onValidated && path === probe.root) setImmediate(probe.onValidated);
          const read = globalThis.__sharedSearchRead;
          if (path === read?.path && ++read.checks === 2) setImmediate(() => read.joined.resolve());
          return details;
        }
        export async function opendir(path) {
          if (path === globalThis.__failSearchDirectory) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          const probe = globalThis.__projectSearchProbe;
          if (probe) {
            probe.opens++;
            probe.onOpen?.();
            if (probe.entries) return probe.entries;
            if (probe.pause && probe.opens === 1) {
              const entries = await fs.readdir(path, { withFileTypes: true });
              probe.started.resolve();
              await probe.pause.promise;
              return entries;
            }
          }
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

test('filtering a warm listing yields to cancellation even when no file passes the include rules', async t => {
  const { searchProjectFiles, getProjectSearchRules, cancelDataSearch } = await import('../packages/desktop/src/main/indexedSearch.ts');
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'pi-filter-cancel-')));
  await fs.utimes(root, 1700000000, 1700000000); // Exercise a stable, fully cached listing.
  const entries = Array.from({ length: 1_024 }, (_, i) => ({
    name: 'source-' + i + '.txt', isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false,
  }));
  const probe = globalThis.__projectSearchProbe = { root, entries, opens: 0 };
  t.after(async () => {
    delete globalThis.__projectSearchProbe;
    await fs.rmdir(root);
  });
  const rules = { ...getProjectSearchRules(root), include: ['**/missing-*.txt'] };
  const warm = await searchProjectFiles(root, { query: '', rules });
  assert.equal(warm.skipReasons.ignored, entries.length);
  const requestId = crypto.randomUUID();
  probe.onValidated = () => cancelDataSearch(requestId);
  const page = await searchProjectFiles(root, { query: '', rules, requestId });
  assert.equal(page.cancelled, true);
  assert.equal(probe.opens, 1);
});

test('a cancellation burst cannot revive an in-flight file or session search', async t => {
  const { searchProjectFiles, searchSessionsPage, cancelDataSearch } = await import('../packages/desktop/src/main/indexedSearch.ts');
  const root = await fs.mkdtemp(join(tmpdir(), 'pi-cancel-burst-'));
  t.after(() => fs.rm(root, { recursive: true }));
  const requestId = crypto.randomUUID();
  const sessions = searchSessionsPage(root, [root], { requestId, query: '' });
  const files = searchProjectFiles(root, { requestId, query: '' });
  cancelDataSearch(requestId);
  for (let i = 0; i < 1_100; i++) cancelDataSearch('burst-' + i);
  assert.deepEqual((await Promise.all([sessions, files])).map(result => result.cancelled), [true, true]);
});

test('a refresh does not join or get overwritten by an older walk with the same directory timestamp', async t => {
  const { searchProjectFiles } = await import('../packages/desktop/src/main/indexedSearch.ts');
  const root = await fs.mkdtemp(join(tmpdir(), 'pi-refresh-race-'));
  const probe = globalThis.__projectSearchProbe = { opens: 0, started: Promise.withResolvers(), pause: Promise.withResolvers() };
  t.after(async () => {
    probe.pause.resolve();
    delete globalThis.__projectSearchProbe;
    await fs.rm(root, { recursive: true });
  });
  const query = (refresh = false) => searchProjectFiles(root, { requestId: crypto.randomUUID(), query: 'text', refresh });
  await fs.writeFile(join(root, 'text-1'), '');
  await fs.utimes(root, 1700000000, 1700000000);
  const old = query();
  await probe.started.promise;
  await fs.writeFile(join(root, 'text-2'), '');
  await fs.utimes(root, 1700000000, 1700000000);
  const fresh = await query(true);
  assert.equal(fresh.total, 2);
  probe.pause.resolve();
  assert.equal((await old).total, 1);
  assert.equal((await query()).total, 2);
  assert.equal(probe.opens, 2);
});

test('same-tick renames are visible to path and content searches even on a later cache hit', async t => {
  const { searchProjectFiles } = await import('../packages/desktop/src/main/indexedSearch.ts');
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'pi-coarse-rename-')));
  const src = join(root, 'src');
  const stamp = Date.now();
  let now = stamp;
  t.mock.method(Date, 'now', () => now);
  const probe = globalThis.__projectSearchProbe = { opens: 0, coarseDirectory: src, stamp };
  t.after(async () => {
    delete globalThis.__projectSearchProbe;
    await fs.rm(root, { recursive: true });
  });
  await fs.mkdir(src);
  await fs.writeFile(join(src, 'before.txt'), 'needle');
  await fs.utimes(root, 1700000000, 1700000000);
  const paths = async (query, mode = 'path') => {
    const result = await searchProjectFiles(root, { query, mode });
    assert.equal(result.skipReasons.unreadable, 0);
    return result.files.map(file => file.path);
  };
  assert.deepEqual(await paths('before'), ['src/before.txt']);
  await fs.rename(join(src, 'before.txt'), join(src, 'middle.txt'));
  assert.deepEqual(await paths('middle'), ['src/middle.txt']);
  assert.deepEqual(await paths('needle', 'content'), ['src/middle.txt']);
  await fs.rename(join(src, 'middle.txt'), join(src, 'after.txt'));
  now += 5000; // No searches until well after both renames.
  assert.deepEqual(await paths('needle', 'content'), ['src/after.txt']);
  const opens = probe.opens;
  assert.deepEqual(await paths('after'), ['src/after.txt']);
  assert.deepEqual(await paths('before'), []);
  assert.equal(probe.opens, opens, 'stable listings no longer need directory reads');
});

test('concurrent project queries share directory and file reads while matching and cancelling independently', async t => {
  const { searchProjectFiles, cancelDataSearch } = await import('../packages/desktop/src/main/indexedSearch.ts');
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'pi-shared-project-')));
  t.after(async () => {
    delete globalThis.__projectSearchProbe;
    await fs.rm(root, { recursive: true });
  });
  await fs.mkdir(join(root, 'src'));
  const files = Array.from({ length: 32 }, (_, i) => join(root, 'src', 'f-' + i + '.txt'));
  await Promise.all(files.map((path, i) => fs.writeFile(path, i % 2 ? 'odd needle' : 'even needle')));
  const ids = Array.from({ length: 8 }, () => crypto.randomUUID());
  const probe = globalThis.__projectSearchProbe = {
    root, remaining: ids.length, ready: Promise.withResolvers(), reads: 0, opens: 0,
    onOpen: () => cancelDataSearch(ids[0]),
  };
  const pages = await Promise.all(ids.map((requestId, i) => searchProjectFiles(root, {
    requestId, query: i % 2 ? 'needle' : 'odd', mode: 'content', limit: 10,
  })));
  assert.equal(pages[0].cancelled, true);
  assert.equal(pages[0].total, 0);
  for (let i = 1; i < ids.length; i++) {
    assert.equal(pages[i].total, i % 2 ? 32 : 16);
    assert.equal(pages[i].files.length, 10);
    assert.ok(pages[i].nextCursor);
  }
  assert.equal(probe.opens, 2, 'the root and src directories were each listed once');
  assert.equal(probe.reads, files.length);
  assert.equal(pages.reduce((n, page) => n + page.diagnostics.filesRead, 0), files.length);
  // No settled read is reused: an in-place edit does not update the parent mtime.
  await fs.writeFile(files[0], 'changed');
  const edited = await searchProjectFiles(root, { query: 'changed', mode: 'content' });
  assert.equal(edited.total, 1);
  assert.equal(edited.diagnostics.filesRead, files.length);
});

test('content reads overlap in bounded batches and retain filename order even with a slow first file', async t => {
  const { searchProjectFiles, getProjectSearchRules } = await import('../packages/desktop/src/main/indexedSearch.ts');
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'pi-content-batches-')));
  t.after(async () => {
    delete globalThis.__projectSearchProbe;
    await fs.rm(root, { recursive: true });
  });
  const sizes = new Map();
  const MiB = 1024 * 1024;
  for (let i = 0; i < 48; i++) {
    const path = join(root, String(i).padStart(2, '0') + '.txt');
    const size = i < 32 ? 128 : i === 40 ? 3 * MiB : 512 * 1024;
    sizes.set(path, size);
    await fs.writeFile(path, 'needle'.padEnd(size, 'x'));
  }
  let active = 0, peak = 0, bytes = 0, high = 0;
  const probe = globalThis.__projectSearchProbe = {
    opens: 0, reads: 0,
    async openFile(path, ...args) {
      const size = sizes.get(path);
      peak = Math.max(peak, ++active);
      high = Math.max(high, bytes += size);
      if (probe.reads === 1) await new Promise(resolve => setTimeout(resolve, 20));
      const file = await fs.open(path, ...args);
      const close = file.close.bind(file);
      file.close = async () => {
        try { await close(); } finally { active--; bytes -= size; }
      };
      return file;
    },
  };
  const rules = { ...getProjectSearchRules(root), maxFileBytes: 4 * MiB };
  const page = await searchProjectFiles(root, { query: 'needle', mode: 'content', rules });
  assert.deepEqual(page.files.map(file => join(root, file.path)), [...sizes.keys()]);
  assert.equal(probe.reads, 48);
  assert.equal(active, 0);
  assert.equal(bytes, 0);
  assert.ok(peak > 1 && peak <= 16, 'small files overlap within the descriptor budget');
  assert.equal(high, 3 * MiB, 'a file over the 2 MiB batch allowance is read alone');
});

test('project listings retire cold workspaces but keep recently used listings and saved search rules', async t => {
  const { searchProjectFiles, getProjectSearchRules, setProjectSearchRules } = await import('../packages/desktop/src/main/indexedSearch.ts');
  const base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'pi-listings-')));
  const probe = globalThis.__projectSearchProbe = { opens: 0 };
  t.after(async () => {
    delete globalThis.__projectSearchProbe;
    await fs.rm(base, { recursive: true });
  });
  const roots = Array.from({ length: 48 }, (_, index) => join(base, 'project-' + index));
  await Promise.all(roots.map(root => fs.mkdir(root)));
  await Promise.all(roots.map(root => fs.utimes(root, 1700000000, 1700000000)));
  const scan = root => searchProjectFiles(root, { query: 'not-there' });
  setProjectSearchRules(roots[1], { ...getProjectSearchRules(roots[1]), include: ['**/*.md'] });
  for (const root of roots) {
    await scan(root);
    await scan(roots[0]);
  }
  assert.equal(probe.opens, roots.length, 'the first project is frequently touched');
  await scan(roots[1]);
  assert.equal(probe.opens, roots.length + 1, 'a cold listing is rebuilt on demand');
  assert.deepEqual(getProjectSearchRules(roots[1]).include, ['**/*.md']);
});

test('a cancelled file search returns while another reader is still waiting for the directory', async t => {
  const { searchProjectFiles, cancelDataSearch } = await import('../packages/desktop/src/main/indexedSearch.ts');
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'pi-walk-cancel-')));
  const probe = globalThis.__projectSearchProbe = {
    root, remaining: 2, ready: Promise.withResolvers(), opens: 0,
    started: Promise.withResolvers(), pause: Promise.withResolvers(),
  };
  t.after(async () => {
    probe.pause.resolve();
    delete globalThis.__projectSearchProbe;
    await fs.rm(root, { recursive: true });
  });
  await fs.writeFile(join(root, 'match.txt'), 'match');
  const requestId = crypto.randomUUID();
  const first = searchProjectFiles(root, { requestId, query: 'match' });
  const second = searchProjectFiles(root, { requestId: crypto.randomUUID(), query: 'match' });
  await probe.started.promise;
  cancelDataSearch(requestId);
  const early = await Promise.race([first, new Promise(resolve => setImmediate(resolve))]);
  probe.pause.resolve();
  const [cancelled, live] = await Promise.all([first, second]);
  assert.equal(early?.cancelled, true, 'cancel must not wait for the filesystem');
  assert.equal(cancelled.total, 0);
  assert.equal(live.total, 1);
  assert.equal(probe.opens, 1);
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
  const early = await Promise.race([first, new Promise(resolve => setImmediate(resolve))]);
  read.resume.resolve();
  const [cancelled, live] = await Promise.all([first, second]);
  assert.equal(early?.cancelled, true, 'the other dialog may still be waiting for a large transcript');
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
