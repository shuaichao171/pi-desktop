import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import * as references from '../packages/ui/src/resultFileReferences.ts';

const ts = createRequire(new URL('../packages/ui/package.json', import.meta.url))('typescript');
const compile = (name, expose = '') => ts.transpileModule(
  readFileSync(new URL('../packages/ui/src/components/' + name + '.tsx', import.meta.url), 'utf8') + expose,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } },
).outputText.replaceAll('import.meta.url', JSON.stringify(import.meta.url));
const markdown = compile('MarkdownImage', '\nexport { MarkdownImageContent };');
const office = compile('OfficeFilePreview');

/** Mount only the effect that starts the preview, with a fresh state per image or document. */
function previewHost(source, { bridge, Worker } = {}) {
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  let current;
  const react = {
    createContext: initial => ({ initial }),
    useContext: context => current.cache ?? context.initial,
    useState(initial) {
      const owner = current, index = owner.state.length;
      owner.state.push(initial);
      return [initial, next => { owner.state[index] = next; }];
    },
    useRef: value => ({ current: value }),
    useEffect: effect => current.effects.push(effect),
  };
  vm.runInNewContext(source, {
    exports, Worker, URL, setTimeout, clearTimeout, atob,
    require(name) {
      if (name === 'react') return react;
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (name === '../i18n') return { useT: () => ({ locale: 'en', t: key => key }) };
      if (name === '../store') return { useChatStore: select => select({ bridge }) };
      if (name === '../resultFileReferences') return references;
      return {};
    },
  });
  return (cache) => {
    const mount = current = { cache, state: [], effects: [] };
    if (source === markdown) exports.MarkdownImageContent({ src: '/work/chart.png', cwd: '/work' });
    else exports.default({ bytesBase64: 'AA==', format: 'docx' });
    const stop = mount.effects[0]();
    return { state: mount.state, stop };
  };
}

test('a refreshed Markdown document reads the new image once, even for many repeated references', async () => {
  let reads = 0;
  const mount = previewHost(markdown, { bridge: { async previewResultFile() {
    return { kind: 'image', dataUrl: 'data:image/png;base64,' + (++reads === 1 ? 'AA==' : 'AQ==') };
  } } });
  const first = new WeakMap();
  const images = Array.from({ length: 32 }, () => mount(first));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(images.every(image => image.state[0].data === 'AA=='));
  for (const image of images) image.stop();
  assert.equal(reads, 1);
  const refreshed = new WeakMap();
  const next = mount(refreshed);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(next.state[0].data, 'AQ==');
  mount(refreshed).stop();
  assert.equal(reads, 2);
});

test('a refreshed Markdown document does not attach to a pending read from the old preview', async () => {
  const reads = [];
  const mount = previewHost(markdown, { bridge: { previewResultFile: () => new Promise(resolve => reads.push(resolve)) } });
  const previous = mount(new WeakMap());
  previous.stop();
  const next = mount(new WeakMap());
  assert.equal(reads.length, 2);
  reads[1]({ kind: 'image', dataUrl: 'data:image/png;base64,AQ==' });
  reads[0]({ kind: 'image', dataUrl: 'data:image/png;base64,AA==' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(next.state[0].data, 'AQ==');
  assert.equal(previous.state[0], undefined);
});

for (const reason of ['timeout', 'messageerror', 'error', 'malformed response', 'cancellation', 'success']) {
  test('Office preview settles once after ' + reason + ' and ignores queued worker callbacks', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let worker;
    class Worker {
      constructor() { worker = this; this.terminated = 0; }
      postMessage() {}
      terminate() { this.terminated++; }
    }
    const { state, stop } = previewHost(office, { Worker })();
    const preview = { format: 'docx', blocks: [], truncated: false };
    const reply = worker.onmessage, fail = worker.onerror;
    if (reason === 'timeout') t.mock.timers.tick(15_001);
    else if (reason === 'malformed response') reply({ data: {} });
    else if (reason === 'cancellation') stop();
    else if (reason === 'success') reply({ data: { preview } });
    else worker['on' + reason]?.();
    assert.equal(worker.terminated, 1);
    const expectedError = reason === 'timeout' ? 'officePreview.timeout'
      : reason === 'success' || reason === 'cancellation' ? null : 'officePreview.processFailed';
    assert.equal(state[1], expectedError);
    if (reason === 'success') fail();
    else reply({ data: { preview } });
    assert.equal(state[0], reason === 'success' ? preview : null);
    assert.equal(state[1], expectedError);
    stop();
    t.mock.timers.tick(15_001);
    assert.equal(worker.terminated, 1);
  });
}
