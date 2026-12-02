import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { parseOfficePreview } from '../packages/ui/src/officePreviewParser.ts';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const { zipSync, strToU8 } = require('fflate');
const zip = files => zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])));
const presentationNamespaces = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const packageNamespace = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';
const slide = text => `<p:sld ${presentationNamespaces} xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><a:t>${text}</a:t></p:cSld></p:sld>`;

test('PowerPoint preview follows presentation order and excludes unreferenced slide parts', () => {
  const bytes = zip({
    'ppt/presentation.xml': `<p:presentation ${presentationNamespaces}><p:sldIdLst><p:sldId id="300" r:id="second"/><p:sldId id="256" r:id="first"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships ${packageNamespace}><Relationship Id="first" Target="slides/slide1.xml"/><Relationship Id="second" Target="/ppt/slides/slide3.xml"/></Relationships>`,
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
      'ppt/presentation.xml': `<p:presentation ${presentationNamespaces}><p:sldIdLst><p:sldId id="256" r:id="slide"/></p:sldIdLst></p:presentation>`,
      'ppt/_rels/presentation.xml.rels': `<Relationships ${packageNamespace}>${relationship}</Relationships>`,
      'ppt/slides/slide1.xml': slide('Unreferenced'),
    });
    assert.throws(() => parseOfficePreview(bytes, 'pptx'), /slide reference/);
  }
});
