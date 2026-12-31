import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cancelDataSearch, getProjectSearchRules, piSessionDirectory, readSessionPreview, rebuildSearchIndex, searchProjectFiles, searchSessions, searchSessionsPage, searchWorkspaceFiles, setProjectSearchRules } from '../packages/desktop/src/main/indexedSearch.ts';
import { readSessionForIndex } from '../packages/desktop/src/main/searchService.ts';
import { readSearchIndex } from '../packages/desktop/src/main/searchIndexFile.ts';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pi-indexed-search-')), sessionsRoot = join(root, 'sessions'), cwd = join(root, 'project');
  await mkdir(cwd); await mkdir(sessionsRoot);
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = piSessionDirectory(sessionsRoot, cwd); await mkdir(directory);
  return { root, cwd, sessionsRoot, directory };
}
function message(id, parentId, text) { return { type: 'message', id, parentId, timestamp: '2026-09-26T12:00:00.000Z', message: { role: 'user', content: text } }; }
async function session(f, id, entries) {
  const path = join(f.directory, `${id}.jsonl`);
  await writeFile(path, [{ type: 'session', version: 3, id, cwd: f.cwd, timestamp: '2026-09-26T12:00:00.000Z' }, ...entries].map(JSON.stringify).join('\n') + '\n');
  return path;
}
test('session index paginates past 80 and warm queries never reread unchanged JSONL; edits/deletes rebuild incrementally', async t => {
  const f = await fixture(t), paths = [];
  for (let index = 0; index < 160; index++) paths.push(await session(f, `session-${String(index).padStart(3, '0')}`, [message('m', null, `needle ${index} ${'history '.repeat(1000)}`)]));
  const original = await readFile(paths[0], 'utf8');
  const cold = await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'needle', limit: 80 });
  assert.equal(cold.sessions.length, 80); assert.equal(cold.total, 160); assert.ok(cold.nextCursor); assert.equal(cold.diagnostics.filesRead, 160);
  const second = await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'needle', limit: 80, cursor: cold.nextCursor });
  assert.equal(new Set([...cold.sessions, ...second.sessions].map(item => item.resultId)).size, 160); assert.equal(second.nextCursor, undefined);
  await assert.rejects(searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'different', cursor: cold.nextCursor }), /过期/);
  const warm = await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'history' });
  assert.equal(warm.diagnostics.filesRead, 0); assert.equal(warm.diagnostics.bytesRead, 0);
  t.diagnostic(`Measured 160 sessions / ${cold.diagnostics.bytesRead} JSONL bytes: cold ${cold.diagnostics.elapsedMs} ms (${cold.diagnostics.filesRead} reads), warm ${warm.diagnostics.elapsedMs} ms (${warm.diagnostics.filesRead} reads).`);
  await writeFile(paths[0], original.replace('needle 0', 'edited keyword')); await rm(paths[1]);
  const edited = await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'edited keyword' });
  assert.equal(edited.sessions.length, 1); assert.equal(edited.diagnostics.filesRead, 1); assert.equal(edited.diagnostics.indexed, 159);
  await writeFile(join(f.sessionsRoot, '.desktop-search-v1.json'), '{broken');
  await rebuildSearchIndex(f.sessionsRoot, [f.cwd]);
  assert.equal(await readFile(paths[0], 'utf8'), original.replace('needle 0', 'edited keyword'));
  assert.equal((await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'edited' })).sessions.length, 1);
});

test('a hover before the first search still populates the on-disk index, and rebuilding an empty workspace clears it', async t => {
  const f = await fixture(t);
  const path = await session(f, 'hover', [message('q', null, 'previewed')]);
  assert.deepEqual(await readSessionPreview(f.sessionsRoot, f.cwd, path), { lastUser: 'previewed' });
  const search = read => read(f.sessionsRoot, [f.cwd], { query: 'previewed' });
  assert.equal((await search(searchSessionsPage)).diagnostics.filesRead, 0);
  const restarted = await import('../packages/desktop/src/main/indexedSearch.ts?after-hover');
  const result = await search(restarted.searchSessionsPage);
  assert.equal(result.total, 1);
  assert.equal(result.diagnostics.filesRead, 0);
  await rm(path);
  assert.equal((await restarted.rebuildSearchIndex(f.sessionsRoot, [f.cwd])).indexed, 0);
  const index = JSON.parse(await readFile(join(f.sessionsRoot, '.desktop-search-v1.json'), 'utf8'));
  assert.deepEqual(index.entries, []);
});

test('clipping a long message does not keep deleted sessions in a fully enumerated index', async t => {
  const f = await fixture(t);
  const gone = await session(f, 'deleted', [message('q', null, 'old content')]);
  const kept = await session(f, 'kept', [message('long', null, 'x'.repeat(520_000))]);
  const search = () => searchSessionsPage(f.sessionsRoot, [f.cwd], { query: '' });
  assert.equal((await search()).truncated, true);
  await rm(gone);
  assert.equal((await search()).total, 1);
  const index = JSON.parse(await readFile(join(f.sessionsRoot, '.desktop-search-v1.json'), 'utf8'));
  assert.deepEqual(index.entries.map(([path]) => path), [kept]);
});

test('upgrading the search budget refreshes only previously clipped histories', async t => {
  const f = await fixture(t);
  await session(f, 'unclipped', [message('first', null, 'short')]);
  await session(f, 'clipped', [message('first', null, 'x'.repeat(520_000))]);
  const request = { query: '' };
  await searchSessionsPage(f.sessionsRoot, [f.cwd], request);
  const path = join(f.sessionsRoot, '.desktop-search-v1.json');
  const old = JSON.parse(await readFile(path, 'utf8'));
  old.version = 1;
  for (const [file, entry] of old.entries) entry.parsed = await readSessionForIndex(file, f.cwd, () => false);
  delete old.keepsRecentText;
  await writeFile(path, JSON.stringify(old));
  const restarted = await import('../packages/desktop/src/main/indexedSearch.ts?old-budget');
  const cold = await restarted.searchSessionsPage(f.sessionsRoot, [f.cwd], request);
  assert.equal(cold.total, 2);
  assert.equal(cold.diagnostics.filesRead, 1);
  const warm = await import('../packages/desktop/src/main/indexedSearch.ts?recent-budget');
  assert.equal((await warm.searchSessionsPage(f.sessionsRoot, [f.cwd], request)).diagnostics.filesRead, 0);
});

test('streaming index recovery rereads only broken rows and writes a complete reusable index', async t => {
  const f = await fixture(t);
  const request = { query: 'needle' };
  for (let i = 0; i < 12; i++) {
    await session(f, 'large-' + i, [message('m', null, 'needle ' + '会话'.repeat(50_000))]);
  }
  assert.equal((await searchSessionsPage(f.sessionsRoot, [f.cwd], request)).total, 12);
  const file = join(f.sessionsRoot, '.desktop-search-v1.json');
  const text = await readFile(file, 'utf8');
  assert.ok(Buffer.byteLength(text) > 2 * 1024 * 1024);
  const lines = text.split('\n');
  lines[3] = '["incomplete",';
  const invalid = JSON.parse(lines[5].slice(0, -1));
  invalid[1].parsed.summary.name = { length: 'bad' };
  lines[5] = JSON.stringify(invalid) + ',';
  await writeFile(file, lines.slice(0, -1).join('\n'));
  const restarted = await import('../packages/desktop/src/main/indexedSearch.ts?recovery');
  const recovered = await restarted.searchSessionsPage(f.sessionsRoot, [f.cwd], request);
  assert.equal(recovered.total, 12);
  assert.equal(recovered.diagnostics.filesRead, 2);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).entries.length, 12);
  const clean = await import('../packages/desktop/src/main/indexedSearch.ts?recovered');
  assert.equal((await clean.searchSessionsPage(f.sessionsRoot, [f.cwd], request)).diagnostics.filesRead, 0);
});

test('compact v2 index reads span UTF-8 boundaries, nested arrays and entries larger than a batch', async t => {
  const f = await fixture(t), file = join(f.root, 'compact.json');
  const rows = [100_000, 800_000, 16, 500_000, 7, 11].map((length, i) => [
    join(f.cwd, '中文 ' + i + '.jsonl'),
    { fingerprint: 'stamp-' + i, parsed: { nodes: [
      ['first', { parentId: null, message: { text: '中🙂'.repeat(length) } }],
      ['last', { parentId: 'first', message: { text: 'literal ],[" and ,{"fingerprint": with \\ and \n' } }],
    ] } },
  ]);
  const compact = JSON.stringify({ version: 2, keepsRecentText: true, entries: rows });
  const bytes = Buffer.byteLength(compact);
  await writeFile(file, compact);
  const results = [];
  const dirty = await readSearchIndex(file, bytes, (entry, recent) => {
    assert.equal(recent, true);
    results.push(entry);
    return results.length !== 3;
  });
  assert.equal(dirty, true, 'a rejected pair still marks the cache dirty');
  assert.deepEqual(results, rows);
  await assert.rejects(readSearchIndex(file, bytes - 1, () => true), /oversized/);
  await writeFile(file, compact.slice(0, -2));
  await assert.rejects(readSearchIndex(file, bytes, () => true), SyntaxError);
});

test('a compact v2 index from before chunked writes restores all hits without reading source files', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 12; i++) {
    await session(f, 'legacy-' + i, [
      { type: 'session_info', id: 'title', parentId: null, name: '项目 ' + i },
      message('a', 'title', 'first ' + i), message('b', 'a', 'needle ' + '资料'.repeat(45_000)),
    ]);
  }
  const request = { query: 'needle', limit: 20 };
  const cold = await searchSessionsPage(f.sessionsRoot, [f.cwd], request);
  const file = join(f.sessionsRoot, '.desktop-search-v1.json');
  const compact = JSON.stringify(JSON.parse(await readFile(file, 'utf8')));
  assert.ok(Buffer.byteLength(compact) > 2 * 1024 * 1024);
  await writeFile(file, compact);
  const restarted = await import('../packages/desktop/src/main/indexedSearch.ts?compact-v2');
  const restored = await restarted.searchSessionsPage(f.sessionsRoot, [f.cwd], request);
  assert.equal(restored.diagnostics.filesRead, 0);
  assert.equal(restored.total, 12);
  assert.deepEqual(restored.sessions, cold.sessions);
});

test('the disk index stores each long body once and restores both branches without reopening transcripts', async t => {
  const f = await fixture(t);
  const path = await session(f, 'compact', [
    message('q', null, 'opening question'),
    message('other', 'q', 'earlier ' + 'a'.repeat(180_000)),
    message('active', 'q', 'current ' + 'b'.repeat(180_000)),
  ]);
  const original = await readFile(path, 'utf8');
  await session(f, 'unchanged', [message('q', null, 'another session')]);
  await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'earlier', otherBranches: true });
  const file = join(f.sessionsRoot, '.desktop-search-v1.json');
  const serialized = await readFile(file, 'utf8');
  assert.ok(serialized.length < original.length * 1.1, 'the branch lists must not duplicate node text');
  const restarted = await import('../packages/desktop/src/main/indexedSearch.ts?compact');
  const read = (query, heads = {}) => restarted.searchSessionsPage(f.sessionsRoot, [f.cwd], { query, otherBranches: true }, {}, heads);
  for (const [query, heads, id, other] of [
    ['current', {}, 'active', false], ['earlier', {}, 'other', true],
    ['current', { [path]: 'other' }, 'active', true], ['earlier', { [path]: 'other' }, 'other', false],
  ]) {
    const result = await read(query, heads);
    assert.equal(result.diagnostics.filesRead, 0);
    assert.equal(result.total, 1);
    assert.equal(result.sessions[0].branchLeafId, id);
    assert.equal(result.sessions[0].messageId, id);
    assert.equal(Boolean(result.sessions[0].otherBranch), other);
  }
  assert.match((await restarted.readSessionPreview(f.sessionsRoot, f.cwd, path, 'other')).lastUser, /^earlier/);
  const corrupt = JSON.parse(serialized);
  corrupt.entries.find(([key]) => key === path)[1].parsed.nodes[1][1].message.role = 'invalid';
  await writeFile(file, JSON.stringify(corrupt));
  const recovered = await import('../packages/desktop/src/main/indexedSearch.ts?invalid-node');
  const result = await recovered.searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'current' });
  assert.equal(result.diagnostics.filesRead, 1, 'only the damaged tree is re-read');
  assert.equal(result.diagnostics.indexed, 2);
  assert.equal(result.total, 1);
  assert.equal(await readFile(path, 'utf8'), original);
});

test('a later empty message does not hide the last visible answer in a cached sidebar preview', async t => {
  const f = await fixture(t);
  const reply = (id, parentId, content) => ({ ...message(id, parentId, ''), message: { role: 'assistant', content } });
  const path = await session(f, 'tools', [message('q', null, 'question'), reply('a', 'q', 'visible answer'),
    reply('call', 'a', [{ type: 'toolCall', name: 'read' }]), message('image', 'call', '   ')]);
  assert.deepEqual(await readSessionPreview(f.sessionsRoot, f.cwd, path), { lastUser: 'question', lastAssistant: 'visible answer' });
});

test('long histories keep their opening question and latest turns searchable within the index budget', async t => {
  const f = await fixture(t);
  const rows = [message('q', null, 'opening question')];
  for (let i = 0; i < 10; i++) rows.push(message(String(i), rows.at(-1).id, 'x'.repeat(500_000)));
  rows.push(message('recent', '9', 'newest question'));
  const path = await session(f, 'long', rows);
  const result = await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'newest' });
  assert.equal(result.sessions[0]?.messageId, 'recent');
  assert.equal(result.sessions[0].firstMessage, 'opening question');
  assert.equal(result.truncated, true);
  assert.deepEqual(await readSessionPreview(f.sessionsRoot, f.cwd, path), { lastUser: 'newest question' });
  const index = JSON.parse(await readFile(join(f.sessionsRoot, '.desktop-search-v1.json'), 'utf8'));
  const texts = index.entries[0][1].parsed.nodes.flatMap(([, node]) => node.message ? [node.message] : []);
  assert.ok(texts.reduce((n, item) => n + item.text.length, 0) <= 4 * 1024 * 1024);
});

test('scope and current in-memory branches are honored before pagination; other branches have explicit identities', async t => {
  const f = await fixture(t), path = await session(f, 'branches', [message('root', null, 'question'), message('old', 'root', 'old branch keyword'), message('live', 'root', 'live branch keyword')]);
  const metadata = { [path]: { archived: true, pinned: true } };
  assert.equal((await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'old' })).sessions.length, 0);
  const alternate = await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'keyword', otherBranches: true }, metadata);
  assert.equal(alternate.sessions.length, 2); assert.equal(alternate.sessions[0].otherBranch, undefined); assert.equal(alternate.sessions[1].otherBranch, true); assert.equal(alternate.sessions[1].branchLeafId, 'old');
  const switched = await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'old' }, metadata, { [path]: 'old' });
  assert.equal(switched.sessions[0].messageId, 'old'); assert.equal(switched.diagnostics.filesRead, 0);
  assert.equal((await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: '', archived: 'exclude' }, metadata)).total, 0);
  assert.equal((await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: '', archived: 'only', workspace: f.cwd }, metadata)).total, 1);
  assert.equal((await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: '', after: '2027-01-01' })).total, 0);
  cancelDataSearch('cancel-before-start');
  const cancelled = await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: '', requestId: 'cancel-before-start' });
  assert.equal(cancelled.cancelled, true); assert.deepEqual(cancelled.sessions, []);
});

test('a stale branch selection falls back to the latest chain but an explicit root has no current messages', async t => {
  const f = await fixture(t);
  const path = await session(f, 'stale', [message('q', null, 'opening'), message('alternate', 'q', 'alternative'), message('answer', 'q', 'latest')]);
  const search = (query, leaf, otherBranches = false) => searchSessionsPage(f.sessionsRoot, [f.cwd], { query, otherBranches }, {}, { [path]: leaf });
  const result = await search('latest', 'removed');
  assert.equal(result.sessions[0]?.branchLeafId, 'answer');
  assert.equal((await search('latest', null)).total, 0);
  assert.equal((await search('alternative', 'alternate')).sessions[0]?.otherBranch, undefined);
  assert.equal((await search('latest', 'alternate', true)).sessions[0]?.otherBranch, true);
  assert.equal((await search('latest', 'removed')).diagnostics.filesRead, 0);
});

test('a cancelled request arriving late cannot retire the newer search or return a cached page', async t => {
  const f = await fixture(t);
  for (const id of ['one', 'two']) {
    await session(f, id, [message(id, null, 'needle')]);
    await writeFile(join(f.cwd, id + '.txt'), 'needle');
  }
  for (const search of [
    request => searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'needle', limit: 1, ...request }),
    request => searchProjectFiles(f.cwd, { query: 'needle', mode: 'content', limit: 1, ...request }),
  ]) {
    const old = crypto.randomUUID();
    cancelDataSearch(old);
    const current = search({ requestId: crypto.randomUUID() });
    const stale = await search({ requestId: old });
    assert.equal(stale.cancelled, true);
    const first = await current;
    assert.equal(first.total, 2);
    const stalePage = await search({ requestId: old, cursor: first.nextCursor });
    assert.equal(stalePage.cancelled, true);
    assert.equal(stalePage.total, 0);
  }
});

test('independent search dialogs and file pickers do not cancel one another', async t => {
  const f = await fixture(t);
  await session(f, 'one', [message('m', null, 'needle')]);
  await writeFile(join(f.cwd, 'pick.txt'), 'needle');
  const files = () => searchProjectFiles(f.cwd, { query: 'needle', mode: 'content', requestId: crypto.randomUUID() });
  const picker = () => searchWorkspaceFiles(f.cwd, 'pick');
  for (const pair of [[files, picker], [picker, files], [files, files]]) {
    const results = await Promise.all(pair.map(start => start()));
    for (const result of results) assert.deepEqual(result.files.map(file => file.name), ['pick.txt']);
  }
  const sessions = requestId => searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'needle', requestId });
  const cancelledId = crypto.randomUUID();
  const first = sessions(crypto.randomUUID()), cancelled = sessions(cancelledId), second = sessions(crypto.randomUUID());
  cancelDataSearch(cancelledId);
  assert.equal((await cancelled).cancelled, true);
  for (const result of await Promise.all([first, second])) assert.equal(result.total, 1);
});

test('single-page lookups do not evict another search dialog’s pagination snapshot', async t => {
  const f = await fixture(t);
  for (const id of ['one', 'two']) await session(f, id, [message('m', null, 'needle')]);
  const search = cursor => searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'needle', limit: 1, cursor });
  const first = await search();
  assert.ok(first.nextCursor);
  for (let index = 0; index < 22; index++) await searchWorkspaceFiles(f.cwd, 'query-' + index);
  const second = await search(first.nextCursor);
  assert.deepEqual([first.sessions[0].id, second.sessions[0].id].sort(), ['one', 'two']);
});

test('an idle search releases its pagination results on the expiry timer without another query', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  await writeFile(join(f.cwd, 'two.txt'), 'needle\nneedle');
  const request = { query: 'needle', mode: 'content', requestId: crypto.randomUUID(), limit: 1 };
  const page = await searchProjectFiles(f.cwd, request);
  assert.ok(page.nextCursor);
  t.mock.timers.tick(299_999);
  assert.equal((await searchProjectFiles(f.cwd, { ...request, cursor: page.nextCursor })).files[0].line, 2);
  // Timeouts advance independently of Date.now, so a lazy expiry check is insufficient.
  t.mock.timers.tick(2);
  await assert.rejects(searchProjectFiles(f.cwd, { ...request, cursor: page.nextCursor }), /过期/);
});

test('cancelled searches and non-paging file pickers release their results without evicting an open dialog', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 82; i++) await writeFile(join(f.cwd, 'entry-' + i + '.txt'), 'text');
  const open = { query: 'entry-', limit: 2, requestId: crypto.randomUUID() };
  const first = await searchProjectFiles(f.cwd, open);
  for (let i = 0; i < 24; i++) {
    const requestId = crypto.randomUUID();
    const discarded = await searchProjectFiles(f.cwd, { ...open, requestId });
    cancelDataSearch(requestId);
    assert.ok(discarded.nextCursor);
  }
  const second = await searchProjectFiles(f.cwd, { ...open, cursor: first.nextCursor });
  assert.equal(second.total, 82);
  for (let i = 0; i < 24; i++) {
    const picker = await searchWorkspaceFiles(f.cwd, 'entry-');
    assert.equal(picker.files.length, 80);
    assert.equal(picker.truncated, true);
  }
  const third = await searchProjectFiles(f.cwd, { ...open, cursor: second.nextCursor });
  assert.equal(new Set([...first.files, ...second.files, ...third.files].map(file => file.path)).size, 6);
  cancelDataSearch(open.requestId);
  await assert.rejects(searchProjectFiles(f.cwd, { query: open.query, cursor: third.nextCursor }), /过期/);
});

test('running automation sessions are excluded before reads, totals and paging; changes invalidate an old cursor', async t => {
  const f = await fixture(t), paths = [];
  for (let index = 0; index < 4; index++) paths.push(await session(f, `run-${index}`, [message('m', null, 'needle')]));
  const first = await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'needle', limit: 1 }, {}, {}, [paths[0]]);
  assert.equal(first.total, 3); assert.equal(first.sessions.length, 1); assert.equal(first.diagnostics.filesRead, 3);
  assert.notEqual(first.sessions[0].path, paths[0]); assert.ok(first.nextCursor);
  const next = await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'needle', limit: 1, cursor: first.nextCursor }, {}, {}, [paths[0]]);
  assert.equal(next.total, 3); assert.notEqual(next.sessions[0].path, paths[0]);
  await assert.rejects(searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'needle', cursor: first.nextCursor }, {}, {}, [paths[0], paths[1]]), /过期/);
});

test('project content search returns exact literal positions, explains skips, refreshes renames and shares rules with paths', async t => {
  const f = await fixture(t); await mkdir(join(f.cwd, 'src')); await mkdir(join(f.cwd, 'node_modules'));
  await writeFile(join(f.cwd, 'src', 'innocent.txt'), 'first\n中文 Needle [a.*]\nlast needle');
  await writeFile(join(f.cwd, 'binary.dat'), Buffer.from([0, 1, 2, 3]));
  await writeFile(join(f.cwd, 'large.txt'), 'x'.repeat(3000)); await writeFile(join(f.cwd, 'node_modules', 'hidden.txt'), 'needle');
  const rules = { ...getProjectSearchRules(f.cwd), maxFileBytes: 1024 };
  setProjectSearchRules(f.cwd, rules);
  const result = await searchProjectFiles(f.cwd, { query: 'Needle [a.*]', mode: 'content', caseSensitive: true });
  assert.equal(result.files.length, 1); assert.equal(result.files[0].path, 'src/innocent.txt'); assert.equal(result.files[0].line, 2); assert.equal(result.files[0].column, 4);
  assert.equal(result.skipReasons.binary, 1); assert.equal(result.skipReasons.large, 1); assert.ok(result.skipReasons.ignored);
  assert.equal((await searchProjectFiles(f.cwd, { query: 'needle [a.*]', mode: 'content', caseSensitive: true })).total, 0);
  await rename(join(f.cwd, 'src', 'innocent.txt'), join(f.cwd, 'src', 'renamed.txt'));
  assert.equal((await searchProjectFiles(f.cwd, { query: 'needle', mode: 'content' })).files[0].path, 'src/renamed.txt');
  const path = await searchProjectFiles(f.cwd, { query: 'renamed' }); assert.equal(path.total, 1); assert.equal(path.diagnostics.filesRead, 0);
  setProjectSearchRules(f.cwd, { ...rules, include: ['src/**'], exclude: ['**/renamed.txt'] });
  assert.equal((await searchProjectFiles(f.cwd, { query: 'needle', mode: 'content', refresh: true })).total, 0);
  assert.equal((await searchProjectFiles(f.cwd, { query: 'renamed' })).total, 0);
});

test('file search locates literal matches in the original text across Unicode and mixed line endings', async t => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, 'source.txt'), 'İ😀 Needle [x.]\rsecond needle [x.]\r\nthird\nς');
  const search = (query, caseSensitive = false) => searchProjectFiles(f.cwd, { query, mode: 'content', caseSensitive });
  const locations = result => result.files.map(({ line, column }) => [line, column]);
  assert.deepEqual(locations(await search('needle [x.]')), [[1, 5], [2, 8]]);
  assert.deepEqual(locations(await search('needle [x.]', true)), [[2, 8]]);
  assert.deepEqual(locations(await search('Σ')), [[4, 1]]);
  assert.equal((await search('needle [xX]')).total, 0);
});

test('snippet boundaries leave emoji intact in file and conversation search without moving the hit', async t => {
  const f = await fixture(t);
  const text = '🙂' + 'a'.repeat(64) + 'needle' + 'b'.repeat(220) + '🙂';
  const content = text.slice(0, 72 + 154) + '🙂';
  const transcript = text.slice(0, 220) + '🙂';
  await writeFile(join(f.cwd, 'source.txt'), content);
  await session(f, 'unicode', [message('question', null, transcript)]);
  const page = await searchProjectFiles(f.cwd, { query: 'needle', mode: 'content' });
  assert.equal(page.files[0].column, 67);
  const history = await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'needle' });
  for (const item of [page.files[0], history.sessions[0]]) {
    assert.ok(item.snippet.isWellFormed());
    assert.match(item.snippet, /a{64}needleb{140}/);
  }
});

test('literal glob prefixes and suffixes preserve optional globstar directories and case folding', async t => {
  const f = await fixture(t);
  await mkdir(join(f.cwd, 'Src'));
  for (const path of ['Notes.MD', 'Src/notes.MD', 'Src/data.ts', 'other.txt']) await writeFile(join(f.cwd, path), '');
  const matching = async (...include) => {
    const rules = { ...getProjectSearchRules(f.cwd), include };
    const page = await searchProjectFiles(f.cwd, { query: '', rules });
    return page.files.map(item => item.path).sort();
  };
  assert.deepEqual(await matching('**/notes.md'), ['Notes.MD', 'Src/notes.MD']);
  assert.deepEqual(await matching('src/**/data.ts'), ['Src/data.ts']);
  assert.deepEqual(await matching('SRC/n?tes.md', 'other.txt'), ['Src/notes.MD', 'other.txt']);
  assert.deepEqual(await matching('src/*.ts'), ['Src/data.ts']);
});

test('overlapping first searches share one index load instead of parsing every session again', async t => {
  const f = await fixture(t);
  // Large enough that the persisted index is still being read when the second search starts.
  for (let index = 0; index < 30; index++) await session(f, `s-${index}`, [message('m', null, `needle ${index} ${'history '.repeat(40_000)}`)]);
  await searchSessionsPage(f.sessionsRoot, [f.cwd], { query: 'needle' });
  // A fresh module instance stands for an app restart with a persisted index.
  const restarted = await import('../packages/desktop/src/main/indexedSearch.ts?restarted');
  const [, latest] = await Promise.all(['need', 'needle'].map(query => restarted.searchSessionsPage(f.sessionsRoot, [f.cwd], { query })));
  assert.equal(latest.total, 30);
  assert.equal(latest.diagnostics.filesRead, 0);
});

test('index maintenance and anonymous searches never supersede one another in either order', async t => {
  const f = await fixture(t);
  await session(f, 'one', [message('m', null, 'needle')]);
  const rebuild = () => rebuildSearchIndex(f.sessionsRoot, [f.cwd]);
  const lookup = () => searchSessions(f.sessionsRoot, [f.cwd], 'needle');
  const [firstBuild, firstSearch] = await Promise.all([rebuild(), lookup()]);
  assert.equal(firstBuild.indexed, 1);
  assert.equal(firstSearch.sessions.length, 1);
  const [secondSearch, secondBuild] = await Promise.all([lookup(), rebuild()]);
  assert.equal(secondBuild.indexed, 1);
  assert.equal(secondSearch.sessions.length, 1);
});

test('concurrent cold searches parse each unchanged session only once across dialogs', async t => {
  const f = await fixture(t);
  const count = 32;
  for (let i = 0; i < count; i++) await session(f, 'item-' + i, [message('m', null, 'needle ' + 'history '.repeat(2048))]);
  const search = query => searchSessionsPage(f.sessionsRoot, [f.cwd], { query, requestId: crypto.randomUUID() });
  const cold = await Promise.all(Array.from({ length: 8 }, (_, i) => search(i % 2 ? 'history' : 'needle')));
  for (const page of cold) assert.equal(page.total, count);
  assert.equal(cold.reduce((sum, page) => sum + page.diagnostics.filesRead, 0), count);
  assert.equal((await search('needle')).diagnostics.filesRead, 0);
  await session(f, 'item-0', [message('m', null, 'changed')]);
  const edited = await Promise.all([search('changed'), search('needle')]);
  assert.deepEqual(edited.map(page => page.total), [1, count - 1]);
  assert.equal(edited[0].diagnostics.filesRead + edited[1].diagnostics.filesRead, 1);
});

test('dense alternate branches and retained cursors are bounded while the recently paged dialog stays usable', async t => {
  const f = await fixture(t);
  const chain = Array.from({ length: 20_010 }, (_, i) => message('q' + i, i === 0 ? null : 'q' + (i - 1), 'needle'));
  await session(f, 'branches', [...chain, message('current', null, 'needle now')]);
  await session(f, 'more', [message('also', null, 'needle here')]);
  const page = (requestId, cursor) => searchSessionsPage(f.sessionsRoot, [f.cwd], {
    query: 'needle', otherBranches: true, limit: 10, requestId, cursor,
  });
  const ids = Array.from({ length: 5 }, () => crypto.randomUUID());
  try {
    const first = await page(ids[0]), second = await page(ids[1]);
    assert.equal(first.total, 20_000);
    assert.equal(first.truncated, true);
    assert.deepEqual(first.sessions.slice(0, 2).map(hit => hit.messageId).sort(), ['also', 'current']);
    await page(ids[2]);
    await page(ids[3]);
    const more = await page(ids[0], first.nextCursor);
    await page(ids[4]);
    await assert.rejects(page(ids[1], second.nextCursor), /过期/);
    assert.equal((await page(ids[0], more.nextCursor)).sessions.length, 10);
  } finally { ids.forEach(cancelDataSearch); }
});

test('dense multiline files keep one result per matching line and stable positions across pages', async t => {
  const f = await fixture(t);
  const prefix = '\r\n\n\r'.repeat(100_000);
  await writeFile(join(f.cwd, 'large.txt'), prefix + '😀 needle needle\r\n' + 'needle\n'.repeat(20_100));
  const search = (query, cursor) => searchProjectFiles(f.cwd, { query, mode: 'content', limit: 2, cursor });
  const first = await search('needle');
  assert.equal(first.total, 20_000);
  assert.equal(first.truncated, true);
  assert.deepEqual(first.files.map(({ line, column }) => [line, column]), [[300_001, 4], [300_002, 1]]);
  assert.equal(first.files[0].snippet, '😀 needle needle');
  const second = await search('needle', first.nextCursor);
  assert.deepEqual(second.files.map(file => file.line), [300_003, 300_004]);
  assert.equal((await search('needle\nneedle')).total, 0);
});

test('a search that runs out of time returns the matches found so far, while a cancelled one returns none', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 200; index++) await writeFile(join(f.cwd, `file-${String(index).padStart(3, '0')}.txt`), 'needle');
  // The simulated deadline must expire during content reads, after directory validation.
  await utimes(f.cwd, 1700000000, 1700000000);
  assert.equal((await searchProjectFiles(f.cwd, { query: 'file' })).total, 200);
  const now = Date.now; let calls = 0;
  t.mock.method(Date, 'now', () => now() + (++calls > 5 ? 9000 : 0));
  const partial = await searchProjectFiles(f.cwd, { query: 'needle', mode: 'content' });
  assert.equal(partial.cancelled, undefined); assert.equal(partial.truncated, true);
  assert.ok(partial.total > 0 && partial.total < 200);
  t.mock.restoreAll();
  cancelDataSearch('cancel-files');
  const cancelled = await searchProjectFiles(f.cwd, { query: 'file', requestId: 'cancel-files' });
  assert.equal(cancelled.cancelled, true); assert.deepEqual(cancelled.files, []);
});

test('running out of time while listing the project still returns the matches listed so far', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 200; index++) await writeFile(join(f.cwd, `file-${String(index).padStart(3, '0')}.txt`), 'needle');
  for (const request of [{ query: 'file' }, { query: 'needle', mode: 'content' }]) {
    const now = Date.now; let calls = 0;
    t.mock.method(Date, 'now', () => now() + (++calls > 50 ? 9000 : 0));
    const partial = await searchProjectFiles(f.cwd, { ...request, refresh: true });
    t.mock.restoreAll();
    assert.equal(partial.truncated, true);
    assert.ok(partial.total > 0 && partial.total < 200, `${partial.total} matches`);
  }
});

test('running out of time while checking a known listing for changes searches that listing', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 20; index++) { await mkdir(join(f.cwd, `dir-${index}`)); await writeFile(join(f.cwd, `dir-${index}`, 'file.txt'), 'needle'); }
  assert.equal((await searchProjectFiles(f.cwd, { query: 'file' })).total, 20);
  await rm(join(f.cwd, 'dir-3', 'file.txt'));
  const now = Date.now; let calls = 0;
  t.mock.method(Date, 'now', () => now() + (++calls > 3 ? 9000 : 0));
  const partial = await searchProjectFiles(f.cwd, { query: 'file' });
  t.mock.restoreAll();
  assert.equal(partial.truncated, true);
  assert.equal(partial.total, 19, 'the deleted file is not reported');
  const complete = await searchProjectFiles(f.cwd, { query: 'file' });
  assert.equal(complete.truncated, false); assert.equal(complete.total, 19);
});
