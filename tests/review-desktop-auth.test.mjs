import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('a failed background authentication-state write is reported without an unhandled rejection', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-review-auth-'));
  try {
    // A regular file used as a parent deterministically rejects all writes,
    // including under privileged test runners, without changing permissions.
    const blocked = join(directory, 'not-a-directory');
    writeFileSync(blocked, 'fixture');
    const moduleUrl = new URL('../packages/desktop/src/main/remote/authStore.ts', import.meta.url).href;
    const script = `
      import assert from 'node:assert/strict';
      import { RemoteAuthStore } from ${JSON.stringify(moduleUrl)};
      let reports = 0;
      console.error = () => { reports++; };
      const store = new RemoteAuthStore(${JSON.stringify(join(blocked, 'auth.json'))});
      // Wait before attaching flush's rejection handler: the constructor's
      // fire-and-forget write must already have its own rejection observer.
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(reports, 1);
      await assert.rejects(store.flush());
      assert.equal(store.listSessions().length, 0);
    `;
    const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
