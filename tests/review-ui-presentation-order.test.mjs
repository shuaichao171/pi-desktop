import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { parseOfficePreview } from '../packages/ui/src/officePreviewParser.ts';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const { zipSync, strToU8 } = require('fflate');
const zip = files => zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])));
const slide = text => `<p:sld><p:cSld><a:t>${text}</a:t></p:cSld></p:sld>`;

test('PowerPoint preview follows presentation order and excludes unreferenced slide parts', () => {
  const bytes = zip({
    'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId id="300" r:id="second"/><p:sldId id="256" r:id="first"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="first" Target="slides/slide1.xml"/><Relationship Id="second" Target="/ppt/slides/slide3.xml"/></Relationships>',
    'ppt/slides/slide1.xml': slide('Closing'),
    'ppt/slides/slide2.xml': slide('Deleted slide'),
    'ppt/slides/slide3.xml': slide('Opening'),
  });
  assert.deepEqual(parseOfficePreview(bytes, 'pptx').slides, [
    { index: 1, texts: ['Opening'] },
    { index: 2, texts: ['Closing'] },
  ]);
});

test('PowerPoint preview rejects unresolved or external slide references instead of showing unrelated parts', () => {
  for (const relationship of ['', '<Relationship Id="slide" Target="slides/slide1.xml" TargetMode="External"/>']) {
    const bytes = zip({
      'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="slide"/></p:sldIdLst></p:presentation>',
      'ppt/_rels/presentation.xml.rels': `<Relationships>${relationship}</Relationships>`,
      'ppt/slides/slide1.xml': slide('Unreferenced'),
    });
    assert.throws(() => parseOfficePreview(bytes, 'pptx'), /slide reference/);
  }
});
