import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';

/** Place the unpacked debug build without discarding it when the previous build is locked. */
export async function finishDebugStaging({ staging, output, removeWithRetry, warn = console.warn }) {
  const stagedUnpacked = join(staging, 'win-unpacked');
  const outputUnpacked = join(output, 'win-unpacked');
  let unpackedPath = null;
  if (existsSync(stagedUnpacked)) {
    if (existsSync(outputUnpacked)) {
      warn(`release-debug/win-unpacked 未能替换（旧目录被占用），本次免解压产物保留在 ${stagedUnpacked}。`);
      return { retainedStaging: true, unpackedPath: stagedUnpacked };
    }
    renameSync(stagedUnpacked, outputUnpacked);
    unpackedPath = outputUnpacked;
  }
  if (!(await removeWithRetry(staging, { attempts: 2 }))) {
    warn(`警告：无法移除暂存目录 ${staging}（可能被编辑器或代理占用）。可稍后手动删除。`);
  }
  return { retainedStaging: false, unpackedPath };
}
