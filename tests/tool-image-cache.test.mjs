import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolImageCache, ToolImageCacheBusyError, ToolImageCacheCancelledError } from '../packages/ui/src/toolImageCache.ts';

const image = (data = 'AAAA') => ({ kind: 'image', mimeType: 'image/png', name: 'thumbnail.png', data });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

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
  await assert.rejects(requests[2], ToolImageCacheCancelledError, 'queued work is dropped at once');
  assert.equal(cache.cancel('c'), false, 'cancel after dispose is a no-op');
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

test('rows that scroll away drop queued thumbnail reads while started reads finish and stay cached', async () => {
  const cache = new ToolImageCache();
  const slow = deferred();
  let reads = 0;
  const read = async () => { reads++; await slow.promise; return image(); };
  const [a, b, c] = ['a', 'b', 'c'].map(key => cache.load(key, read));
  const dropped = assert.rejects(c, ToolImageCacheCancelledError);
  await Promise.resolve();
  assert.equal(reads, 2);
  assert.equal(cache.cancel('c'), true, 'queued read is dropped before it reaches the bridge');
  assert.equal(cache.cancel('c'), false, 'cancelling twice is a no-op');
  assert.equal(cache.cancel('a'), false, 'a started read keeps its slot');
  assert.equal(cache.cancel('missing'), false);
  await dropped;
  slow.resolve();
  assert.deepEqual(await Promise.all([a, b]), [image(), image()]);
  assert.equal(reads, 2, 'the dropped read never ran');
  assert.deepEqual(await cache.load('c', read), image());
  assert.equal(reads, 3, 'the row coming back reads again');
});

test('a cancelled waiter never hands its unused slot to the next queued read', async () => {
  const cache = new ToolImageCache();
  let reads = 0;
  const gates = new Map();
  const read = key => async () => { reads++; await gates.get(key).promise; return image(); };
  for (const key of ['a', 'b', 'c', 'd', 'e']) gates.set(key, deferred());
  const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(key => cache.load(key, read(key)));
  const dropped = assert.rejects(c, ToolImageCacheCancelledError);
  await flush();
  assert.equal(reads, 2, 'both slots are busy');
  assert.equal(cache.cancel('c'), true);
  await flush();
  assert.equal(reads, 2, 'dropping c must not start d while a and b still hold both slots');
  gates.get('a').resolve();
  await a;
  await flush();
  assert.equal(reads, 3, 'the first finished read starts the next surviving waiter');
  gates.get('b').resolve();
  await b;
  await flush();
  assert.equal(reads, 4, 'the second finished read starts the last waiter');
  gates.get('d').resolve();
  gates.get('e').resolve();
  await Promise.all([dropped, d, e]);
  assert.equal(reads, 4);
});

test('a remounted row can requeue a cancelled key at once without the dropped job unlinking it', async () => {
  const cache = new ToolImageCache();
  const slow = deferred();
  const read = async () => { await slow.promise; return image(); };
  const started = Promise.all(['a', 'b'].map(key => cache.load(key, read)));
  const dropped = assert.rejects(cache.load('c', read), ToolImageCacheCancelledError);
  assert.equal(cache.cancel('c'), true);
  let reads = 0;
  const again = cache.load('c', async () => { reads++; return image('BBBB'); });
  await flush();
  assert.equal(cache.load('c', async () => image('CCCC')), again, 'the replacement request still deduplicates once the dropped job has settled');
  slow.resolve();
  await started;
  assert.equal(reads, 1, 'the replacement read runs once a slot frees up');
  assert.deepEqual(await again, image('BBBB'));
  assert.deepEqual(await cache.load('c', async () => image('DDDD')), image('BBBB'), 'and its thumbnail is cached');
  assert.equal(reads, 1);
  await dropped;
});
