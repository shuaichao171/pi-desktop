import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const ts = require('typescript');
const source = ts.transpileModule(readFileSync(new URL('../packages/ui/src/components/MessageItem.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const flush = () => new Promise(resolve => setImmediate(resolve));
function elements(node) {
  if (!node || typeof node !== 'object') return [];
  return [node, ...[node.props?.children].flat(Infinity).flatMap(elements)];
}
function mount() {
  const hooks = [], calls = [];
  let cursor = 0, userMessage, resolvePreview, editResult = { cancelled: false };
  const preview = new Promise(resolve => { resolvePreview = resolve; });
  const slot = () => hooks[cursor++] ?? (hooks[cursor - 1] = {});
  const state = { bridge: { getEditRewindPreview: () => preview }, editMessage: async (...args) => { calls.push(args); return editResult; } };
  const jsx = (type, props) => ({ type, props });
  vm.runInNewContext(source, {
    exports: {},
    require(specifier) {
      if (specifier === 'react') return {
        memo(component) { if (component.name === 'UserMessageItem') userMessage = component; return component; },
        useState(initial) { const item = slot(); if (!('value' in item)) item.value = initial; return [item.value, value => { item.value = value; }]; },
        useRef(initial) { const item = slot(); if (!('current' in item)) item.current = initial; return item; },
        useContext() { return ''; }, useEffect() {}, useLayoutEffect() {},
      };
      if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (specifier === '@pidesktop/shared') return { agentCapabilities: () => ({ session: { editUserMessage: true } }) };
      if (specifier === '../store') return { useChatStore: Object.assign(select => select(state), { getState: () => state }) };
      if (specifier === '../i18n') return { useT: () => ({ t: key => key }) };
      if (specifier === '../conversationCopy') return { useConversationCopy: () => key => key };
      return new Proxy({}, { get: (_target, property) => String(property) });
    },
  });
  const render = () => {
    cursor = 0;
    return elements(userMessage({ message: { id: 'user-1', role: 'user', text: 'edit me' }, highlighted: false }));
  };
  const find = (type, predicate = () => true) => render().find(node => node.type === type && predicate(node.props));
  find('button', props => props['aria-label'] === 'message.edit').props.onClick();
  return {
    calls, resolvePreview,
    setEditResult(result) { editResult = result; },
    changeDraft(text) { find('textarea').props.onChange({ target: { value: text } }); },
    textarea: () => find('textarea'),
    chooseRewind() { const radios = render().filter(node => node.type === 'input' && node.props.type === 'radio'); radios[1].props.onChange(); },
    submitButton: () => find('button', props => props.className === 'pd-message-edit-submit'),
    enter() { find('textarea').props.onKeyDown({ key: 'Enter', shiftKey: false, nativeEvent: {}, preventDefault() {} }); },
  };
}

test('message editing waits for a rewind preview and keyboard submission preserves rewind mode', async () => {
  const app = mount();
  app.chooseRewind();
  assert.equal(app.submitButton().props.disabled, true);
  app.enter(); await flush();
  assert.equal(app.calls.length, 0, 'Enter must not silently submit keep mode while rewind is loading');
  app.resolvePreview({ files: [{ path: 'file.txt', status: 'ready' }] });
  await flush();
  assert.equal(app.submitButton().props.disabled, false);
  app.enter(); await flush();
  assert.deepEqual(app.calls, [['user-1', 'edit me', undefined, 'rewind']]);
});

test('Enter cannot bypass a conflicting rewind preview', async () => {
  const app = mount();
  app.chooseRewind();
  app.resolvePreview({ files: [{ path: 'file.txt', status: 'conflict' }] });
  await flush();
  assert.equal(app.submitButton().props.disabled, true);
  app.enter(); await flush();
  assert.equal(app.calls.length, 0, 'a blocked rewind must not be converted into a keep-mode edit');
});

test('a cancelled edit retains its draft and file mode until a successful retry', async () => {
  const app = mount();
  app.changeDraft('unsent correction');
  app.chooseRewind();
  app.resolvePreview({ files: [{ path: 'file.txt', status: 'ready' }] });
  await flush();
  app.setEditResult({ cancelled: true });
  app.enter(); await flush();
  assert.equal(app.textarea().props.value, 'unsent correction');
  assert.equal(app.textarea().props.disabled, false);
  assert.equal(app.submitButton().props.disabled, false);
  app.setEditResult({ cancelled: false });
  app.enter(); await flush();
  assert.deepEqual(app.calls, [
    ['user-1', 'unsent correction', undefined, 'rewind'],
    ['user-1', 'unsent correction', undefined, 'rewind'],
  ]);
  assert.equal(app.textarea(), undefined, 'a successful resend closes the editor');
});
