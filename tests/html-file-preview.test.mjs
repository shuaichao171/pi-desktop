import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const ts = require('typescript');
const source = ts.transpileModule(readFileSync(new URL('../packages/ui/src/components/HtmlFilePreview.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;

function mount() {
  const hooks = [];
  let cursor = 0;
  const exports = {};
  vm.runInNewContext(source, {
    exports,
    require(specifier) {
      if (specifier === 'react') return {
        useRef(initial) { return hooks[cursor++] ?? (hooks[cursor - 1] = { current: initial }); },
      };
      if (specifier === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }) };
      throw new Error(`Unexpected import: ${specifier}`);
    },
  });
  return props => { cursor = 0; return exports.HtmlFilePreview(props); };
}

test('HTML previews run only scripts inside a separate opaque document', () => {
  const element = mount()({ html: '<h1>Preview</h1>', title: 'HTML: example.html' });
  assert.equal(element.type, 'iframe');
  assert.equal(element.props.title, 'HTML: example.html');
  assert.equal(element.props.sandbox, 'allow-scripts', 'Do not grant same-origin, top-navigation, popup, download, or form privileges');
  assert.equal(element.props.referrerPolicy, 'no-referrer');
  assert.equal(element.props.srcDoc, undefined);
  for (const base of ['file:///app/out/renderer/index.html', 'http://localhost:5173/index.html']) {
    const target = new URL(element.props.src, base);
    assert.equal(target.href, new URL('./html-preview.html', base).href, 'Both dev and packaged apps load the dedicated CSP document');
  }
});

test('HTML is sent unchanged once, including across document.write loads and frame navigation', () => {
  const render = mount();
  const html = '<!doctype html>\n<html lang="zh-CN"><body>鹈鹕 &amp; 🌊<script>const quote = "<tag>";</script></body></html>';
  const messages = [];
  const frame = { contentWindow: { postMessage: (...args) => messages.push(structuredClone(args)) } };
  let element = render({ html, title: 'Preview' });
  element.props.onLoad({ currentTarget: frame });
  element.props.onLoad({ currentTarget: frame });
  element = render({ html, title: 'Renamed preview' });
  element.props.onLoad({ currentTarget: frame });
  const externalMessages = [];
  frame.contentWindow = { postMessage: (...args) => externalMessages.push(args) };
  element.props.onLoad({ currentTarget: frame });
  assert.deepEqual(messages, [[{ type: 'pi-desktop:html-preview', html }, '*']]);
  assert.deepEqual(externalMessages, [], 'Never resend local HTML after the child navigates to another page');
});

test('closing and reopening or retrying a preview permits a fresh initialization', () => {
  const messages = [];
  for (const html of ['<p>First read</p>', '<p>Retried read</p>']) {
    const frame = { contentWindow: { postMessage: message => messages.push(structuredClone(message)) } };
    const element = mount()({ html, title: 'Preview' });
    element.props.onLoad({ currentTarget: frame });
    element.props.onLoad({ currentTarget: frame });
  }
  assert.deepEqual(messages.map(message => message.html), ['<p>First read</p>', '<p>Retried read</p>']);
});

test('the preview shell accepts a single valid parent message and ignores other senders', () => {
  const html = readFileSync(new URL('../packages/desktop/src/renderer/html-preview.html', import.meta.url), 'utf8');
  const bootstrap = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(bootstrap);
  const listeners = new Set(), writes = [], parent = {};
  const window = {
    parent,
    addEventListener(type, listener) { assert.equal(type, 'message'); listeners.add(listener); },
    removeEventListener(type, listener) { assert.equal(type, 'message'); listeners.delete(listener); },
  };
  vm.runInNewContext(bootstrap, {
    window,
    document: { open: () => writes.push('open'), write: text => writes.push(text), close: () => writes.push('close') },
  });
  const dispatch = (source, data) => { for (const listener of listeners) listener({ source, data }); };
  dispatch({}, { type: 'pi-desktop:html-preview', html: 'Wrong sender' });
  dispatch(parent, { type: 'other-message', html: 'Wrong type' });
  dispatch(parent, { type: 'pi-desktop:html-preview', html: {} });
  assert.deepEqual(writes, []);
  assert.equal(listeners.size, 1, 'Invalid messages must not consume initialization');
  const content = '<!doctype html><script>requestAnimationFrame(() => {});</script>';
  dispatch(parent, { type: 'pi-desktop:html-preview', html: content });
  dispatch(parent, { type: 'pi-desktop:html-preview', html: 'Duplicate' });
  assert.deepEqual(writes, ['open', content, 'close']);
  assert.equal(listeners.size, 0);
});
