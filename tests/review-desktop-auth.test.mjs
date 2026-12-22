import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('a failed background authentication-state write is reported without an unhandled rejection', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-review-auth-'));
  try {
    const authPath = join(directory, 'auth.json');
    const moduleUrl = new URL('../packages/desktop/src/main/remote/authStore.ts', import.meta.url).href;
    const script = `
      import assert from 'node:assert/strict';
      import { mkdirSync } from 'node:fs';
      import { RemoteAuthStore } from ${JSON.stringify(moduleUrl)};
      let reports = 0;
      console.error = () => { reports++; };
      const store = new RemoteAuthStore(${JSON.stringify(authPath)});
      // The file is missing at read time, then blocked before the async write.
      // This exercises write failure without confusing it with read failure.
      mkdirSync(${JSON.stringify(authPath)});
      // Wait before attaching flush's rejection handler: the constructor's
      // fire-and-forget write must already have its own rejection observer.
      // Wait for the report itself: a busy machine can take long to fail the write.
      for (const deadline = Date.now() + 10_000; reports === 0 && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(reports, 1);
      await assert.rejects(store.flush());
      assert.equal(store.listSessions().length, 0);
    `;
    const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
