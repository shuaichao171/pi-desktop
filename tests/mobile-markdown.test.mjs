import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CODE_COLLAPSE_CHARS, DEFAULT_CODE_COLLAPSE_LINES, parseMarkdown, summarizeCodeBlock } from '../apps/mobile/src/components/parseMarkdown.ts';

test('code blocks retain fence-like text until a matching standalone closing fence', () => {
  for (const marker of ['`', '~']) {
    const fence = marker.repeat(4);
    const body = [fence + 'js', 'hello', marker.repeat(3), '    ' + fence, marker === '~' ? '````' : '~~~~'];
    const code = { kind: 'code', lang: 'md', text: body.join('\n') };
    const streaming = [fence + 'md', ...body].join('\n');
    assert.deepEqual(parseMarkdown(streaming), [code]);
    assert.deepEqual(parseMarkdown(streaming + '\n  ' + fence + marker + ' \t\nafter'), [code, { kind: 'para', text: 'after' }]);
  }
  assert.deepEqual(parseMarkdown('```inline```\nnext'), [{ kind: 'para', text: '```inline```\nnext' }]);
});

test('only whitespace-separated closing hashes are removed from a heading', () => {
  for (const [source, text] of [['# C#', 'C#'], ['# C# ###  ', 'C#'], ['# ##', ''], ['# #tag', '#tag']]) {
    assert.deepEqual(parseMarkdown(source), [{ kind: 'heading', level: 1, text }]);
  }
  assert.deepEqual(parseMarkdown('#tag'), [{ kind: 'para', text: '#tag' }]);
});

test('code block summaries fold long or dense blocks by default with a bounded preview', () => {
  const short = summarizeCodeBlock('const x = 1;\nconsole.log(x);\n');
  assert.deepEqual(short, { lineCount: 2, defaultCollapsed: false, preview: 'const x = 1;' });

  const longLines = Array.from({ length: DEFAULT_CODE_COLLAPSE_LINES + 2 }, (_, i) => `const v${i} = ${i};`).join('\n');
  const foldedLines = summarizeCodeBlock(`\n  \n${longLines}`);
  assert.equal(foldedLines.lineCount, DEFAULT_CODE_COLLAPSE_LINES + 4);
  assert.equal(foldedLines.defaultCollapsed, true);
  assert.equal(foldedLines.preview, 'const v0 = 0;');

  const minified = `const data = "${'a'.repeat(DEFAULT_CODE_COLLAPSE_CHARS + 100)}";`;
  const foldedMinified = summarizeCodeBlock(minified);
  assert.equal(foldedMinified.lineCount, 1);
  assert.equal(foldedMinified.defaultCollapsed, true);
  assert.ok((foldedMinified.preview?.length ?? 0) <= 101);
  assert.ok(foldedMinified.preview?.endsWith('…'));
});
