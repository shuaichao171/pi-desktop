import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolImageCache, ToolImageCacheBusyError } from '../packages/ui/src/toolImageCache.ts';

const image = (data = 'AAAA') => ({ kind: 'image', mimeType: 'image/png', name: 'thumbnail.png', data });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('thumbnail cache survives row remounts, deduplicates reads and evicts least recently used entries', async () => {
  const cache = new ToolImageCache(2, 1000);
  let reads = 0;
  const read = async () => { reads++; return image(); };
  const first = cache.load('tool:0', read);
  assert.equal(cache.load('tool:0', read), first);
  await first;
  await cache.load('tool:1', read);
  await cache.load('tool:0', read); // row remount touches the existing thumbnail
  assert.equal(reads, 2);
  await cache.load('tool:2', read);
  await cache.load('tool:0', read);
  assert.equal(reads, 3);
  await cache.load('tool:1', read);
  assert.equal(reads, 4, 'oldest unused thumbnail was evicted');
});

test('thumbnail cache bounds retained bytes and rejects an original-sized response', async () => {
  const cache = new ToolImageCache(64, 16);
  let reads = 0;
  const read = async () => { reads++; return image('12345'); };
  await cache.load('a', read);
  await cache.load('b', read);
  await cache.load('a', read);
  assert.equal(reads, 3, 'UTF-16 byte budget evicts even below the entry limit');
  await assert.rejects(cache.load('original', async () => image('a'.repeat(128 * 1024 + 1))), /Invalid thumbnail/);
  assert.deepEqual(await cache.load('original', async () => image()), image(), 'invalid payload does not poison retries');
});

test('thumbnail loads limit concurrency and discard old-session pending and queued requests', async () => {
  const cache = new ToolImageCache();
  const slow = deferred();
  let reads = 0;
  const read = async () => { reads++; await slow.promise; return image(); };
  const requests = [cache.load('a', read), cache.load('b', read), cache.load('c', read)];
  const outcomes = Promise.allSettled(requests);
  await Promise.resolve();
  assert.equal(reads, 2);
  cache.dispose();
  slow.resolve();
  assert.ok((await outcomes).every(result => result.status === 'rejected'));
  assert.equal(reads, 2, 'queued old-session work never reaches the bridge');
  await assert.rejects(cache.load('a', read), /session changed/);
  assert.deepEqual(await new ToolImageCache().load('a', async () => image('BBBB')), image('BBBB'));
});

test('failed thumbnail requests are retryable and explicit invalidation repairs decode failures', async () => {
  const cache = new ToolImageCache();
  await assert.rejects(cache.load('a', async () => { throw new Error('offline'); }), /offline/);
  await cache.load('a', async () => image());
  cache.delete('a');
  assert.deepEqual(await cache.load('a', async () => image('BBBB')), image('BBBB'));
});

test('queue saturation is retryable without retaining more reads or misreporting a decode failure', async () => {
  const cache = new ToolImageCache();
  const slow = deferred();
  const requests = Array.from({ length: 128 }, (_, index) => cache.load(String(index), async () => { await slow.promise; return image(); }));
  let reads = 0;
  const read = async () => { reads++; return image(); };
  await assert.rejects(cache.load('next', read), ToolImageCacheBusyError);
  assert.equal(reads, 0);
  slow.resolve();
  await Promise.all(requests);
  await cache.load('next', read);
  assert.equal(reads, 1);
});
