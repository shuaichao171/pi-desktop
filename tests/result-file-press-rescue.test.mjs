import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { resultFileCandidates } from '../packages/ui/src/resultFileCandidates.ts';
import { parseResultFileReference as realParseResultFileReference } from '../packages/ui/src/resultFileReferences.ts';
import { resultFileSessionSnapshot, sameResultFileSession } from '../packages/ui/src/resultFileContext.ts';

/**
 * The press rescue (resultFilePressRescue.ts) must produce the same
 * candidates-enriched target as ResultFileLink's normal click path. Both read
 * the chat store snapshot, so the contract under test is: openFromPress
 * attaches resultFileCandidates(reference.path, messages, activities) to the
 * opened target. The DOM-dependent module is exercised through a stubbed
 * window/store harness mirroring app-shell-storage.test.mjs.
 */

async function loadRescue({ storeState, opened }) {
  // TypeScript-strip via the repo's own typescript dependency (see app-shell-storage.test.mjs).
  const { createRequire } = await import('node:module');
  const typescript = createRequire(new URL('../packages/desktop/package.json', import.meta.url))('typescript');
  const source = typescript.transpileModule(
    readFileSync(new URL('../packages/ui/src/resultFilePressRescue.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 } },
  ).outputText
    .replace(/"use strict";/, '')
    .replace(/Object\.defineProperty\(exports, "__esModule", \{ value: true \}\);/, '')
    .replace(/const \w+_1 = require\([^)]*\);/g, '')
    .replace(/\w+_1\./g, '')
    .replace(/exports\.installResultFilePressRescue = installResultFilePressRescue;/, '');
  const sandbox = {
    console,
    window: { addEventListener(_type, handler) { sandbox.__handlers.push([_type, handler]); } },
    document: undefined,
    resultFileCandidates,
    resultFileSessionSnapshot,
    sameResultFileSession,
    Element: class Element {},
    parseResultFileReference: realParseResultFileReference,
    useChatStore: { getState: () => storeState },
    useResultFilePreviewStore: { getState: () => ({ open: (target) => opened.push(target) }) },
    __handlers: [],
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  sandbox.installResultFilePressRescue();
  return sandbox;
}

const pointer = (type, opts) => ({ type, button: 0, pointerId: opts?.pointerId ?? 1, clientX: opts?.x ?? 10, clientY: opts?.y ?? 10, target: opts?.target ?? null });

function resultLink(sandbox, href) {
  const link = new sandbox.Element();
  link.closest = () => link;
  link.getAttribute = () => href;
  link.isConnected = true;
  return link;
}

test('a live link waits for its click handler, including when the pointer slips off its edge', async () => {
  const opened = [];
  const storeState = { bridge: {}, cwd: '/work', messages: [], activities: [] };
  const sandbox = await loadRescue({ storeState, opened });
  const { pointerdown, pointerup } = Object.fromEntries(sandbox.__handlers);
  const link = resultLink(sandbox, 'report.md');
  pointerdown(pointer('pointerdown', { target: link }));
  pointerup(pointer('pointerup', { target: link }));
  assert.equal(opened.length, 0, 'pointerup must not duplicate the normal click');
  pointerdown(pointer('pointerdown', { target: link }));
  pointerup(pointer('pointerup', { target: new sandbox.Element(), x: 12 }));
  assert.equal(opened.length, 0, 'release on nearby text is not a click');
});

test('only the original pointer can rescue a link and presses during navigation stay disabled', async () => {
  const opened = [];
  const storeState = { bridge: {}, cwd: '/work', navigationPending: true, messages: [], activities: [] };
  const sandbox = await loadRescue({ storeState, opened });
  const { pointerdown, pointerup } = Object.fromEntries(sandbox.__handlers);
  const disabled = resultLink(sandbox, 'old.md');
  pointerdown(pointer('pointerdown', { target: disabled }));
  disabled.isConnected = false;
  storeState.navigationPending = false;
  pointerup(pointer('pointerup'));
  assert.equal(opened.length, 0);
  const link = resultLink(sandbox, 'report.md');
  pointerdown(pointer('pointerdown', { target: link }));
  link.isConnected = false;
  pointerdown({ ...pointer('pointerdown', { pointerId: 2 }), isPrimary: false });
  pointerup(pointer('pointerup', { pointerId: 2 }));
  assert.equal(opened.length, 0);
  pointerup(pointer('pointerup'));
  assert.deepEqual(opened.map(target => target.path), ['report.md']);
});

test('press rescue attaches conversation-mentioned candidates like the normal click path', async () => {
  const opened = [];
  const storeState = {
    bridge: {},
    cwd: 'C:\\Users\\Administrator\\PiDesktopWorkspace',
    navigationPending: false,
    messages: [{ id: '1', order: 1, role: 'assistant', text: '都在 `D:\\steam\\steamapps\\common\\Don\'t Starve Together\\data\\anim\\` 下面', status: 'done' }],
    activities: [],
  };
  const sandbox = await loadRescue({ storeState, opened });
  const down = sandbox.__handlers.find(([type]) => type === 'pointerdown')[1];
  const up = sandbox.__handlers.find(([type]) => type === 'pointerup')[1];
  const link = resultLink(sandbox, 'axe.zip');
  down(pointer('pointerdown', { target: link }));
  link.isConnected = false;
  up(pointer('pointerup'));
  assert.equal(opened.length, 1);
  assert.equal(opened[0].cwd, storeState.cwd);
  assert.deepEqual(opened[0].candidates, ["D:\\steam\\steamapps\\common\\Don't Starve Together\\data\\anim\\axe.zip"]);
  // Contract parity with ResultFileLink.withFallback:
  assert.deepEqual(opened[0].candidates, resultFileCandidates('axe.zip', storeState.messages, storeState.activities));
});

test('press rescue sends no candidates when the conversation mentions none', async () => {
  const opened = [];
  const storeState = {
    bridge: {}, cwd: 'C:\\ws', navigationPending: false,
    messages: [{ id: '1', order: 1, role: 'assistant', text: '没有任何路径', status: 'done' }],
    activities: [],
  };
  const sandbox = await loadRescue({ storeState, opened });
  const down = sandbox.__handlers.find(([type]) => type === 'pointerdown')[1];
  const up = sandbox.__handlers.find(([type]) => type === 'pointerup')[1];
  const link = resultLink(sandbox, 'axe.zip');
  down(pointer('pointerdown', { target: link }));
  link.isConnected = false;
  up(pointer('pointerup'));
  assert.equal(opened.length, 1);
  assert.equal('candidates' in opened[0], false);
});

test('press rescue cancels a click across navigation but accepts first-session persistence', async () => {
  const opened = [];
  const storeState = { bridge: {}, cwd: '/work', sessionId: 'one', sessionPath: null, navigationRequestId: 0, navigationPending: false, messages: [], activities: [] };
  const sandbox = await loadRescue({ storeState, opened });
  const down = sandbox.__handlers.find(([type]) => type === 'pointerdown')[1];
  const up = sandbox.__handlers.find(([type]) => type === 'pointerup')[1];
  const link = resultLink(sandbox, 'report.html');
  down(pointer('pointerdown', { target: link }));
  storeState.navigationRequestId++;
  link.isConnected = false;
  up(pointer('pointerup'));
  assert.equal(opened.length, 0);
  const next = resultLink(sandbox, 'report.html');
  down(pointer('pointerdown', { target: next }));
  storeState.sessionPath = '/sessions/one.jsonl';
  next.isConnected = false;
  up(pointer('pointerup'));
  assert.equal(opened.length, 1);
});
