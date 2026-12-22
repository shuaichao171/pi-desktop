import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';

const root = new URL('../packages/ui/src/', import.meta.url);

// `.a:has(.b) > :not(.c)` names no class, id or tag for the elements it styles, so
// Chromium recalculates the style of the whole page whenever any element is added.
// In a long session that made every keystroke miss a frame.
const unboundedHas = /:has\([^{}]*\)\s*[\s>~+]\s*(?:\*|:not\()/;

test('no :has() rule targets unnamed elements', async () => {
  assert.match('.a:has(.b) > :not(.c)', unboundedHas);
  assert.match('.a:has(.b) *', unboundedHas);
  assert.doesNotMatch('.a:has(.b) > .c:not(.d)', unboundedHas);
  const files = (await readdir(root, { recursive: true })).filter(file => file.endsWith('.css'));
  assert(files.length > 10);
  const found = [];
  for (const file of files) {
    const css = (await readFile(new URL(file.replaceAll('\\', '/'), root), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, prelude] of css.matchAll(/([^{};]+)\{/g)) if (unboundedHas.test(prelude)) found.push(`${file}: ${prelude.trim()}`);
  }
  assert.deepEqual(found, []);
});
