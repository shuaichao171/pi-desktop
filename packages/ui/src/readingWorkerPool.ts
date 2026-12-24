import type { ReadingAnalysis, ReadingInput } from './readingWorkerTypes';
import { createWorkerTaskPool } from './workerTaskPool.ts';

const empty: ReadingAnalysis = { html: [], words: {} };
const pool = createWorkerTaskPool<ReadingInput, ReadingAnalysis>({
  create: () => new Worker(new URL('./reading.worker.ts', import.meta.url), { type: 'module' }),
  timeoutMs: 10_000,
  fallback: () => empty,
});

/** Share the same cancellation and idle-timeout rules as diff parsing and highlighting. */
export function requestReadingAnalysis(input: ReadingInput, done: (value: ReadingAnalysis) => void): () => void {
  if (typeof Worker === 'undefined') { done(empty); return () => {}; }
  return pool.request(input, done);
}
