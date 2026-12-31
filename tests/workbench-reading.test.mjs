import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readingRows, literalMatches, groupGitEntries, isWorkbenchOverlay, clampWorkbenchWidth, defaultImageWorkbenchWidth, appendCommandOutput, commandOutput } from '../packages/ui/src/workbenchReading.ts';
import { resolveWorkbenchLayout } from '../packages/ui/src/workbenchLayout.ts';

const desktop = {
  active: true, occupiedWidth: 324, sidebarWidth: 274, sidebarMinimum: 232,
  preferredWidth: 420, autoWorkbench: true, imageWidth: null, imagePreview: false, expanded: false,
};

test('automatic pane sizing gives space back to chat, shrinking the workbench first', () => {
  for (const [viewport, sidebar, chat, workbench] of [
    [1440, 274, 696, 420], [1280, 274, 560, 396], [1204, 274, 560, 320],
    [1180, 250, 560, 320], [1160, 232, 558, 320], [1101, 232, 499, 320],
  ]) {
    const layout = resolveWorkbenchLayout(viewport, desktop);
    assert.equal(layout.overlay, false);
    assert.equal(layout.occupiedWidth, 50 + sidebar);
    assert.deepEqual([layout.sidebarWidth, viewport - layout.occupiedWidth - layout.width, layout.width], [sidebar, chat, workbench]);
    assert.equal(layout.maximumWidth, clampWorkbenchWidth(viewport, viewport, layout.occupiedWidth));
  }
});

test('manual sizes, overlays, image previews and inactive tools keep independent widths', () => {
  const layout = (changes, viewport = 1160) => resolveWorkbenchLayout(viewport, { ...desktop, ...changes });
  assert.equal(layout({ sidebarMinimum: 274 }).sidebarWidth, 274);
  assert.equal(layout({ autoWorkbench: false }).width, 420);
  assert.equal(layout({ autoWorkbench: false, preferredWidth: 490 }).width, 490);
  assert.equal(layout({ imagePreview: true, imageWidth: 500 }).width, 500);
  assert.equal(layout({ expanded: true }).width, 558);
  assert.equal(layout({ active: false }).sidebarWidth, 274);
  assert.equal(layout({ active: false }).width, 420);
  assert.equal(layout({ occupiedWidth: 50, sidebarMinimum: 274 }).width, 420);
  for (const viewport of [680, 1000, 1100]) {
    const overlay = layout({}, viewport);
    assert.equal(overlay.overlay, true);
    assert.deepEqual([overlay.sidebarWidth, overlay.width], [274, 420]);
  }
  const fixed = layout({ sidebarWidth: 548, sidebarMinimum: 548, occupiedWidth: 598 });
  assert.equal(fixed.overlay, true);
  assert.equal(fixed.sidebarWidth, 548);
});

test('mixed patch sections, renames and truncation notices preserve correct old/new line numbers', () => {
  const text = '已暂存 / Staged\ndiff --git a/旧名 b/新名\nrename from 旧名\nrename to 新名\n--- a/旧名\n+++ b/新名\n@@ -3,2 +3,2 @@\n 相同\n-旧值\n+新值\n未暂存 / Unstaged\n@@ -7,0 +8,1 @@\n+追加\n… 仅显示前 1 MB 的差异 / Diff preview limited to the first 1 MB.\n';
  const rows = readingRows(text, true);
  assert.deepEqual(rows.filter(row => row.kind === 'context').map(row => [row.oldLine,row.newLine]), [[3,3]]);
  assert.deepEqual(rows.filter(row => row.kind === 'removed').map(row => [row.oldLine,row.newLine]), [[4,undefined]]);
  assert.deepEqual(rows.filter(row => row.kind === 'added').map(row => [row.oldLine,row.newLine]), [[undefined,4],[undefined,8]]);
  assert.equal(rows.find(row => row.text.includes('Diff preview')).kind, 'meta');
  for(const row of rows) assert.equal(text.slice(row.offset, row.offset + row.text.length),row.text);
});

test('literal lookup counts each occurrence and handles regex symbols, Unicode and CRLF offsets', () => {
  const text = '中文 [a].\r\n[a]. 中文';
  assert.deepEqual(literalMatches(text, '[a].').map(match => text.slice(match.start,match.end)), ['[a].','[a].']);
  assert.equal(literalMatches(text, '中文').length, 2);
  assert.deepEqual(literalMatches(text, ''), []);
});

test('Git XY groups allow mixed changes to act on each source independently', () => {
  const entries = ['M ',' M','MM','??'].map((status,index)=>({path:String(index),status}));
  assert.deepEqual(groupGitEntries(entries).staged.map(entry=>entry.path), ['0','2']);
  assert.deepEqual(groupGitEntries(entries).unstaged.map(entry=>entry.path), ['1','2','3']);
  assert.equal(clampWorkbenchWidth(800, 680),656);
  assert.equal(clampWorkbenchWidth(420, 1280),420);
  assert.equal(clampWorkbenchWidth(100, 1440),320);
  assert.equal(clampWorkbenchWidth(1000, 1000),800);
});

test('command buffer accurately reports omission and keeps stderr and completion separate', () => {
  let result = appendCommandOutput([], {id:'run',type:'stdout',data:'start\n'});
  result = appendCommandOutput(result.events, {id:'run',type:'stderr',data:'failure\n'}, result.length);
  assert.deepEqual(commandOutput(result.events), {text:'start\nfailure\n',errorRanges:[{start:6,end:14}]});
  result = appendCommandOutput(result.events, {id:'run',type:'stdout',data:'x'.repeat(130000)},result.length);
  assert.equal(result.omitted,true); assert.equal(result.length,120000);
  result = appendCommandOutput(result.events,{id:'run',type:'exit',code:1},result.length);
  assert.equal(result.events.at(-1).type,'exit');
  assert.equal(commandOutput(result.events).text.length,120000);
});

test('the command tail discards only the excess and starts on a full character', () => {
  const append = (prev, type, data) => appendCommandOutput(prev.events, { id: 'run', type, data }, prev.length);
  const first = append({ events: [], length: 0 }, 'stdout', 'a'.repeat(120000));
  const next = append(first, 'stderr', 'err');
  assert.equal(next.omitted, true);
  assert.equal(next.length, 120000);
  assert.equal(first.events[0].data.length, 120000);
  assert.deepEqual(commandOutput(next.events).errorRanges, [{ start: 119997, end: 120000 }]);
  const emoji = append({ events: [], length: 0 }, 'stdout', '🙂' + 'x'.repeat(119999));
  assert.equal(emoji.length, 119999);
  assert.ok(commandOutput(emoji.events).text.isWellFormed());
});

test('desktop workbench sizing reserves chat space beside the actual visible sidebar', () => {
  const chrome = 48 + 548;
  assert.equal(clampWorkbenchWidth(800, 1280, chrome), 364);
  assert.equal(clampWorkbenchWidth(800, 1280, chrome + 2), 362, 'frameless window borders also consume width');
  assert.equal(clampWorkbenchWidth(Math.round(1280 * 0.56), 1280, chrome), 364);
  assert.equal(clampWorkbenchWidth(800, 1280, 48), 800, 'hiding the sidebar releases its width');
  assert.equal(clampWorkbenchWidth(800, 1440, chrome), 524);
  for (const viewport of [1236, 1280, 1440, 1920]) {
    const width = clampWorkbenchWidth(800, viewport, chrome);
    assert.ok(width >= 320 && width <= 800);
    assert.equal(isWorkbenchOverlay(viewport, chrome), false);
    assert.ok(viewport - chrome - width >= 320, 'docked panels always leave at least 320px for chat');
  }
  assert.equal(clampWorkbenchWidth(800, 680, chrome), 656, 'overlay width ignores the underlying sidebar');
});

test('workbench overlay follows available space on both sides of the viewport breakpoint', () => {
  const wideChrome = 48 + 2 + 548;
  const defaultChrome = 48 + 2 + 274;
  for (const viewport of [1099, 1100, 1101]) {
    assert.equal(isWorkbenchOverlay(viewport, wideChrome), true, `wide sidebar at ${viewport}px requires an overlay`);
    assert.equal(clampWorkbenchWidth(800, viewport, wideChrome), 800, 'overlay does not reserve space for the sidebar');
    assert.equal(isWorkbenchOverlay(viewport, defaultChrome), viewport <= 1100, 'normal sidebar retains the existing breakpoint');
  }
  for (const viewport of [1237, 1238, 1239]) {
    const overlay = isWorkbenchOverlay(viewport, wideChrome);
    assert.equal(overlay, viewport < 1238);
    const width = clampWorkbenchWidth(800, viewport, wideChrome);
    assert.equal(width, overlay ? 800 : viewport - wideChrome - 320);
    if (!overlay) assert.ok(viewport - wideChrome - width >= 320);
  }
  assert.equal(isWorkbenchOverlay(1101, 48 + 2), false, 'collapsing the sidebar restores docked mode');
  assert.equal(clampWorkbenchWidth(800, 1101, 48 + 2), 621);
});

test('image previews open wider than utility tabs and adapt to the available workspace', () => {
  const chrome = 48 + 2 + 274;
  assert.ok(defaultImageWorkbenchWidth(1440, chrome) > 600);
  assert.ok(defaultImageWorkbenchWidth(1920, chrome) > 800, 'large displays are not held to the utility-tab width limit');
  assert.equal(defaultImageWorkbenchWidth(680, chrome), 656, 'narrow overlay previews use the available width');
  assert.equal(defaultImageWorkbenchWidth(420, 50), 396);
  for (const viewport of [1280, 1440, 1920, 2560]) {
    const width = defaultImageWorkbenchWidth(viewport, chrome);
    assert.ok(width > 420 && viewport - chrome - width >= 320, 'the conversation remains usable beside the image');
  }
  assert.equal(clampWorkbenchWidth(1200, 1920, chrome, 1920), 1200);
  assert.equal(clampWorkbenchWidth(1200, 1920, chrome), 800, 'other tabs retain their existing bounds');
});
