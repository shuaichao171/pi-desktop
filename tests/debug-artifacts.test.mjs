import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { finishDebugStaging } from '../scripts/debug-artifacts.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-debug-artifacts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const staging = join(root, 'staging');
  const output = join(root, 'output');
  mkdirSync(join(staging, 'win-unpacked'), { recursive: true });
  mkdirSync(output);
  writeFileSync(join(staging, 'win-unpacked', 'Pi Desktop Debug.exe'), 'new build');
  writeFileSync(join(staging, 'builder-debug.yml'), 'build metadata');
  return { staging, output };
}

test('a locked previous unpacked build retains the new staged build and reports its actual location', async (t) => {
  const paths = fixture(t);
  mkdirSync(join(paths.output, 'win-unpacked'));
  writeFileSync(join(paths.output, 'win-unpacked', 'Pi Desktop Debug.exe'), 'old locked build');
  const warnings = [];
  const result = await finishDebugStaging({ ...paths, warn: (message) => warnings.push(message),
    removeWithRetry: async () => { assert.fail('retained staging must never be recursively removed'); } });
  assert.equal(result.retainedStaging, true);
  assert.equal(result.unpackedPath, join(paths.staging, 'win-unpacked'));
  assert.equal(readFileSync(join(result.unpackedPath, 'Pi Desktop Debug.exe'), 'utf8'), 'new build');
  assert.equal(readFileSync(join(paths.output, 'win-unpacked', 'Pi Desktop Debug.exe'), 'utf8'), 'old locked build');
  assert.ok(warnings[0].includes(join(paths.staging, 'win-unpacked')));
});

test('a successfully placed unpacked build survives cleanup of temporary metadata', async (t) => {
  const paths = fixture(t);
  const result = await finishDebugStaging({ ...paths,
    removeWithRetry: async (directory) => { assert.equal(directory, paths.staging); rmSync(directory, { recursive: true }); return true; },
    warn: (message) => assert.fail(message) });
  assert.equal(result.retainedStaging, false);
  assert.equal(result.unpackedPath, join(paths.output, 'win-unpacked'));
  assert.equal(readFileSync(join(result.unpackedPath, 'Pi Desktop Debug.exe'), 'utf8'), 'new build');
  assert.equal(existsSync(paths.staging), false);
});
