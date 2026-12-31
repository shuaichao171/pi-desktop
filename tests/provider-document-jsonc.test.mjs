import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeProviderDatabase, parseProviderDocumentData as parse } from '../packages/shared/src/providerBackup.ts';

test('JSONC skips only comments outside escaped strings, including CR-only line endings', () => {
  const expected = { providers: { fixture: {
    name: '中😀"///*value*/\\',
    baseUrl: 'https://example.invalid/v1',
    models: [{ id: 'a\\\\"/*id*/' }],
  } } };
  for (const newline of ['\r\n', '\n', '\r']) {
    const raw = '\uFEFF// "comment" /*' + newline + '{/**//**/"providers": /* // */'
      + JSON.stringify(expected.providers) + '//end' + newline + '} // tail';
    assert.deepEqual(parse(raw), expected);
    assert.deepEqual(describeProviderDatabase(raw, null), { providers: 1, models: 1, credentials: 0 });
  }
  assert.deepEqual(parse(JSON.stringify(expected)), expected);
});

test('comment removal cannot join two tokens into one or accept an unfinished block', () => {
  for (const raw of ['1/* split */2', 't/**/rue', '"left"// comment\n"right"', '1/*/, "other":2']) {
    assert.throws(() => parse('{"providers": {}, "value":' + raw + '}'));
  }
  assert.throws(() => parse('{"providers": {}}/* unfinished'));
});

test('dense comments retain token boundaries across many blocks', () => {
  const values = Array.from({ length: 8192 }, (_, index) => index);
  const raw = '{"providers": {}, "values": [' + values.join(',/**/ \t// more\n/*x*/') + ']}';
  assert.deepEqual(parse(raw).values, values);
  assert.throws(() => parse(raw.replace('8191', '8/* split */191')));
});

test('the provider document length limit also covers skipped comments', () => {
  const raw = '{"providers": {}}';
  const atLimit = '/*' + 'x'.repeat(8_000_000 - raw.length - 4) + '*/' + raw;
  assert.deepEqual(parse(atLimit), { providers: {} });
  assert.throws(() => parse(atLimit + ' '), /Too large/);
});
