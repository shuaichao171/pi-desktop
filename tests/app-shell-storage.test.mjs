import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import * as themeColors from '../packages/ui/src/themeColors.ts';
import * as workbenchReading from '../packages/ui/src/workbenchReading.ts';
import * as shortcutBindings from '../packages/ui/src/shortcuts/bindings.ts';
import * as taskNotificationSound from '../packages/ui/src/taskNotificationSound.ts';

const desktopRequire = createRequire(new URL('../packages/desktop/package.json', import.meta.url));
const typescript = desktopRequire('typescript');
const source = typescript.transpileModule(readFileSync(new URL('../packages/ui/src/components/AppShell.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: typescript.ModuleKind.CommonJS, jsx: typescript.JsxEmit.ReactJSX, target: typescript.ScriptTarget.ES2022 },
}).outputText;

function mountShell(storage, chatState = { appInfo: { platform: 'win32' } }, navigation = {}) {
  const effects = [];
  const keydowns = [];
  const state = [];
  const styles = new Map();
  const document = { documentElement: { dataset: {}, style: {
    setProperty: (key, value) => styles.set(key, value), removeProperty: (key) => styles.delete(key),
  } }, querySelector: () => null, hasFocus: () => false };
  const context = {
    exports: {}, document, URLSearchParams, navigator: { userAgent: 'Windows' }, localStorage: storage,
    window: { location: { search: '' }, localStorage: storage, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener(type, listener) { if (type === 'keydown') keydowns.push(listener); }, removeEventListener() {} },
    require: (specifier) => {
      if (specifier === 'react') return {
        useEffect: (callback) => effects.push(callback), useLayoutEffect: (callback) => effects.push(callback),
        useRef: (value) => ({ current: value }), useMemo: (factory) => factory(),
        useState: (initial) => {
          const value = typeof initial === 'function' ? initial() : initial;
          state.push(value);
          return [value, () => {}];
        },
      };
      if (specifier === 'react/jsx-runtime') return { jsx() {}, jsxs() {} };
      if (specifier === '../store') return { useChatStore: Object.assign((select) => select(chatState), { getState: () => chatState }) };
      if (specifier === '../i18n') return { useT: () => ({ t: (value) => value }) };
      if (specifier === './splitPaneRegions') return { useSplitPaneRegions: () => ({ paneIds: [], hostRef: { current: null } }), SPLIT_PANE_OPENED_EVENT: 'pi-split-pane-opened' };
      if (specifier === './useSideChats') return { useSideChats: () => ({ sideChats: [], sideChatRequest: null, openSideChat() {} }) };
      if (specifier === '../useInterruptedRunResume') return { useInterruptedRunResume: () => {} };
      if (specifier === '../useSessionNavigation') return { useSessionNavigation: () => navigation };
      if (specifier === '../sidebarSections') return { useSidebarSectionVisible: () => true };
      if (specifier === './useSidebarPeek') return { useSidebarPeek: () => ({ peekView: null, closePeek() {}, onRailActivate() {}, surfaceFor: () => ({ active: false }) }) };
      if (specifier === '../workbenchReading') return workbenchReading;
      if (specifier === '../shortcuts/bindings') return {
        ...shortcutBindings,
        bindingKeysFor: id => shortcutBindings.bindingKeysFor(id, JSON.parse(storage.getItem(shortcutBindings.SHORTCUT_STORAGE_KEY) ?? '{}')),
      };
      if (specifier === '../taskNotificationSound') return taskNotificationSound;
      if (specifier === './ExtensionDialogHost') return { ExtensionDialogHost: 'ExtensionDialogHost', useExtensionRequestPending: () => false, useAnyExtensionRequestPending: () => false };
      if (specifier === '../resultFilePressRescue') return { installResultFilePressRescue: () => {} };
      if (specifier === '../inputModality') return { installInputModality: () => {} };
      if (specifier === './lazySurfaces') return { preloadLazySurfaces: () => () => {} };
      // The real module runs outside this VM realm. Inject its supported storage
      // dependency so it observes this mount's browser storage, including errors.
      if (specifier === '../themeColors') return {
        ...themeColors,
        readColorPreferences: () => themeColors.readColorPreferences(context.window.localStorage),
        writeColorPreferences: (prefs) => themeColors.writeColorPreferences(prefs, context.window.localStorage),
      };
      return {};
    },
  };
  vm.runInNewContext(source, context);
  context.exports.AppShell();
  const cleanups = effects.map((effect) => effect());
  for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup();
  return { state, theme: document.documentElement.dataset.theme, styles, keydowns };
}

test('history navigation honors rebound modifiers and leaves IME and consumed keys alone', () => {
  const overrides = { historyBack: 'Ctrl+Shift+U', historyForward: 'Alt+ArrowRight' };
  const calls = [];
  const { keydowns } = mountShell({
    getItem: key => key === shortcutBindings.SHORTCUT_STORAGE_KEY ? JSON.stringify(overrides) : null, setItem() {},
  }, undefined, { goBack: () => calls.push('back'), goForward: () => calls.push('forward') });
  function press(keys) {
    const event = { ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }, ...keys };
    for (const listener of keydowns) listener(event);
    return event.defaultPrevented;
  }
  const back = { ctrlKey: true, shiftKey: true, key: 'U' };
  assert.equal(press({ ...back, isComposing: true }), false);
  assert.equal(press({ ...back, keyCode: 229 }), false);
  press({ ...back, defaultPrevented: true });
  assert.equal(press({ ctrlKey: true, key: '[' }), false);
  assert.equal(press(back), true);
  assert.equal(press({ altKey: true, key: 'ArrowRight' }), true);
  assert.deepEqual(calls, ['back', 'forward']);
});

test('AppShell remains mountable when preference storage is blocked or full', () => {
  const unavailable = () => { throw new DOMException('Storage is blocked', 'SecurityError'); };
  const full = () => { throw new DOMException('Storage is full', 'QuotaExceededError'); };
  const fallback = mountShell({ getItem: unavailable, setItem: unavailable });
  assert.equal(fallback.theme, 'light');
  assert.ok(fallback.state.includes(274));
  assert.ok(fallback.state.includes('system'));
  const stored = new Map([['pi-desktop.theme', 'dark'], ['pi-desktop.sidebar-width', '330']]);
  const quota = mountShell({ getItem: (key) => stored.get(key) ?? null, setItem: full });
  assert.equal(quota.theme, 'dark');
  assert.ok(quota.state.includes(330));
});

test('AppShell applies the saved palette for the active mode while preserving the other mode', () => {
  const prefs = { light: themeColors.getPresetColors('sand', 'light'), dark: themeColors.getPresetColors('forest', 'dark') };
  const stored = new Map([['pi-desktop.theme', 'dark'], ['pi-desktop.colors.v1', JSON.stringify(prefs)]]);
  const mounted = mountShell({ getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) });
  assert.equal(mounted.theme, 'dark');
  for (const [key, value] of Object.entries(themeColors.buildThemeTokens(prefs.dark, 'dark'))) assert.equal(mounted.styles.get(key), value);
  assert.deepEqual(JSON.parse(stored.get('pi-desktop.colors.v1')), prefs);
  stored.set('pi-desktop.colors.v1', '{corrupt');
  const recovered = mountShell({ getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) });
  assert.equal(recovered.theme, 'dark');
  assert.equal(recovered.styles.size, 0, 'invalid palette data returns to the default CSS without residual color overrides');
});

test('notification commands can select an uncached session from another workspace', () => {
  let onCommand;
  const selections = [];
  mountShell({ getItem: () => null, setItem() {} }, {
    appInfo: { platform: 'win32' },
    bridge: { onAppCommand(callback) { onCommand = callback; return () => {}; } },
    sessionsByWorkspace: { 'C:/current': [{ path: 'cached.jsonl' }] },
    async selectSession(cwd, path) { selections.push([cwd, path]); },
  });
  onCommand({ type: 'switch-session', cwd: 'D:/automation', path: 'unlisted.jsonl' });
  onCommand({ type: 'switch-session', path: 'cached.jsonl' });
  assert.deepEqual(selections, [['D:/automation', 'unlisted.jsonl'], ['C:/current', 'cached.jsonl']]);
});
