import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { compilePanel } from './helpers/settings-panel.mjs';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('./') && context.parentURL && new URL(context.parentURL).pathname.endsWith('.ts') && !/\.[cm]?[jt]s$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
    return nextResolve(specifier, context);
  },
});

test('shortcut registry parsing, matching and conflicts (4.3)', async (t) => {
  const bindings = await import('../packages/ui/src/shortcuts/bindings.ts');
  const { parseKeys, matchesShortcut, shortcutFromEvent, bindingKeysFor, readShortcutOverrides, writeShortcutOverrides, SHORTCUT_BINDINGS } = bindings;
  const { findShortcutConflicts, isShortcutTaken } = await import('../packages/ui/src/shortcuts/conflicts.ts');

  await t.test('parseKeys handles modifiers, aliases and rejects empty specs', () => {
    assert.deepEqual(parseKeys('Ctrl+Shift+P'), { ctrl: true, shift: true, alt: false, key: 'P' });
    assert.deepEqual(parseKeys('Alt+ArrowUp'), { ctrl: false, shift: false, alt: true, key: 'ArrowUp' });
    assert.deepEqual(parseKeys('Ctrl+]'), { ctrl: true, shift: false, alt: false, key: ']' });
    assert.equal(parseKeys('Ctrl+'), null);
    assert.equal(parseKeys(''), null);
  });

  await t.test('matchesShortcut maps Ctrl/⌘ to the primary modifier and brackets to keys or codes', () => {
    const ctrlK = { ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: 'k', code: 'KeyK' };
    const metaK = { ctrlKey: false, metaKey: true, shiftKey: false, altKey: false, key: 'k', code: 'KeyK' };
    assert.equal(matchesShortcut(ctrlK, 'Ctrl+K'), true);
    assert.equal(matchesShortcut(metaK, 'Ctrl+K'), true);
    assert.equal(matchesShortcut({ ...ctrlK, shiftKey: true }, 'Ctrl+K'), false);
    const bracket = { ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: '[', code: 'BracketLeft' };
    assert.equal(matchesShortcut(bracket, 'Ctrl+['), true);
    const codeOnlyBracket = { ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: 'Dead', code: 'BracketLeft' };
    assert.equal(matchesShortcut(codeOnlyBracket, 'Ctrl+['), true);
    const altDown = { ctrlKey: false, metaKey: false, shiftKey: false, altKey: true, key: 'ArrowDown', code: 'ArrowDown' };
    assert.equal(matchesShortcut(altDown, 'Alt+ArrowDown'), true);
  });

  await t.test('registry defaults are conflict-free', () => {
    assert.deepEqual(findShortcutConflicts({}), []);
  });

  await t.test('captured plus, space and punctuation keys round trip through the matcher', () => {
    const ctrl = { ctrlKey: true, metaKey: false, shiftKey: false, altKey: false };
    for (const [event, spec] of [
      [{ ...ctrl, key: '+', shiftKey: true }, 'Ctrl+Shift++'],
      [{ ...ctrl, key: ' ' }, 'Ctrl+Space'],
      [{ ...ctrl, key: 'Spacebar' }, 'Ctrl+Space'],
      [{ ...ctrl, key: ']', code: 'BracketLeft' }, 'Ctrl+]'],
      [{ ...ctrl, key: '{', code: 'BracketLeft', shiftKey: true }, 'Ctrl+Shift+['],
      [{ ...ctrl, key: 'Dead', code: 'Backquote' }, 'Ctrl+`'],
    ]) {
      assert.equal(matchesShortcut(event, spec), true, spec);
      assert.equal(shortcutFromEvent(event), spec);
    }
    assert.equal(parseKeys('Ctrl+U+K'), null);
  });

  await t.test('IME, AltGraph and plain text entry never trigger window commands', () => {
    const ctrl = { ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: 'k' };
    for (const event of [{ ...ctrl, isComposing: true }, { ...ctrl, keyCode: 229 },
      { ...ctrl, altKey: true, getModifierState: key => key === 'AltGraph' }]) {
      assert.equal(matchesShortcut(event, event.altKey ? 'Ctrl+Alt+K' : 'Ctrl+K'), false);
      assert.equal(shortcutFromEvent(event), null);
    }
    const typing = { ...ctrl, ctrlKey: false, target: { closest: () => ({}) } };
    assert.equal(matchesShortcut(typing, 'K'), false);
    assert.equal(matchesShortcut({ ...typing, key: 'Escape' }, 'Escape'), true);
    assert.equal(matchesShortcut({ ...typing, target: null }, 'K'), true);
    assert.equal(matchesShortcut({ ...typing, altKey: true, getModifierState: key => key === 'AltGraph', key: 'ArrowUp' }, 'Alt+ArrowUp'), true);
  });

  await t.test('conflicts use the same modifier aliases, order and case as the matcher', () => {
    const spec = 'Shift + Cmd + p';
    assert.equal(isShortcutTaken('search', spec), true);
    assert.deepEqual(findShortcutConflicts({ search: spec }), [{ keys: 'ctrl+shift+p', ids: ['search', 'commandPalette'] }]);
  });

  await t.test('history tooltips display the configured keys on Windows and macOS', () => {
    const mount = compilePanel('HistoryNavigation');
    const overrides = { historyBack: 'Ctrl+Shift+U', historyForward: 'Alt+ArrowRight' };
    for (const [platform, expected] of [['win32', ['Ctrl+Shift+U', 'Alt+ArrowRight']], ['darwin', ['⌘⇧U', '⌥→']]]) {
      const render = mount({ appInfo: { platform } }, {
        '../shortcuts/bindings': { ...bindings, bindingKeysFor: id => bindingKeysFor(id, overrides) },
      });
      assert.deepEqual(render().map(node => node.props.shortcut).filter(Boolean), expected);
    }
  });

  await t.test('new session, project and terminal shortcuts support user overrides and keyboard layouts', () => {
    assert.equal(bindingKeysFor('newSession', {}), 'Ctrl+N');
    assert.equal(bindingKeysFor('openProject', {}), 'Ctrl+O');
    assert.equal(bindingKeysFor('toggleTerminal', {}), 'Ctrl+`');
    assert.equal(bindingKeysFor('newSession', { newSession: 'Ctrl+Shift+N' }), 'Ctrl+Shift+N');
    assert.equal(matchesShortcut({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: 'Dead', code: 'Backquote' }, 'Ctrl+`'), true);
  });

  await t.test('unassigned shortcuts do not conflict with each other', () => {
    const overrides = { search: '', historyBack: '', historyForward: '   ' };
    assert.deepEqual(findShortcutConflicts(overrides), []);
		assert.equal(isShortcutTaken('historyBack', '', overrides), false);
    assert.equal(isShortcutTaken('search', '   ', overrides), false);
  });

	await t.test('shortcut overrides persist and resetting restores the default binding', () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const values = new Map();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    } });
    try {
			writeShortcutOverrides({ historyBack: 'Ctrl+Shift+U', search: 'Ctrl+G' });
			const overrides = readShortcutOverrides();
			assert.equal(bindingKeysFor('historyBack'), 'Ctrl+Shift+U');
			delete overrides.historyBack;
			writeShortcutOverrides(overrides);
			assert.equal(bindingKeysFor('historyBack'), 'Ctrl+[');
      assert.equal(bindingKeysFor('search'), 'Ctrl+G');
      assert.deepEqual(findShortcutConflicts(readShortcutOverrides()), []);
    } finally {
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
      else delete globalThis.localStorage;
    }
  });

  await t.test('overrides take effect and conflicts are detected within the window namespace', () => {
    const overrides = { search: 'Ctrl+B' };
    assert.equal(bindingKeysFor('search', overrides), 'Ctrl+B');
    assert.equal(bindingKeysFor('toggleSidebar', overrides), 'Ctrl+B');
    const conflicts = findShortcutConflicts(overrides);
    assert.equal(conflicts.length, 1);
    assert.deepEqual([...conflicts[0].ids].sort(), ['search', 'toggleSidebar']);
    assert.equal(isShortcutTaken('search', 'Ctrl+K', overrides), false);
    assert.equal(isShortcutTaken('historyBack', 'Ctrl+B', overrides), true);
  });

  await t.test('invalid and fixed overrides are ignored and failed writes remain effective until storage changes', () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    let raw = JSON.stringify({ stopGeneration: 'Ctrl+Z', search: 'Ctrl+G', oldAction: 'F1', historyBack: 'Ctrl+U+K' });
    const storage = { getItem: () => raw, setItem() { throw new Error('storage full'); } };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
    try {
      assert.deepEqual(readShortcutOverrides(), { search: 'Ctrl+G' });
      assert.equal(bindingKeysFor('stopGeneration'), 'Escape');
      writeShortcutOverrides({ search: 'Ctrl+H' });
      assert.equal(bindingKeysFor('search'), 'Ctrl+H');
      writeShortcutOverrides({});
      assert.equal(bindingKeysFor('search'), 'Ctrl+K');
      raw = JSON.stringify({ search: 'Alt+F' });
      assert.equal(bindingKeysFor('search'), 'Alt+F');
    } finally {
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
      else delete globalThis.localStorage;
    }
  });

  await t.test('editing one binding preserves another window’s change before the storage event arrives', () => {
    const ts = createRequire(new URL('../packages/ui/package.json', import.meta.url))('typescript');
    const source = ts.transpileModule(readFileSync(new URL('../packages/ui/src/shortcuts/useShortcutBindings.ts', import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    let stored = {};
    const exports = {};
    vm.runInNewContext(source, { exports, require: id => {
      if (id === 'react') return {
        useEffect() {}, useCallback: cb => cb, useState(initial) {
          let value = initial();
          return [value, update => { value = typeof update === 'function' ? update(value) : update; }];
        },
      };
      if (id === './bindings') return { ...bindings, readShortcutOverrides: () => ({ ...stored }), writeShortcutOverrides: value => { stored = { ...value }; } };
      return { findShortcutConflicts };
    } });
    const local = exports.useShortcutBindings();
    stored = { search: 'Alt+S' };
    local.setOverride('historyBack', 'Ctrl+Shift+U');
    assert.deepEqual(stored, { search: 'Alt+S', historyBack: 'Ctrl+Shift+U' });
    stored.search = 'Ctrl+G';
    local.setOverride('historyBack', null);
    assert.deepEqual(stored, { search: 'Ctrl+G' });
  });

  await t.test('composer entries never collide with window-level bindings', () => {
    assert.equal(isShortcutTaken('search', 'Enter'), false);
  });

  await t.test('every registry label key and id is unique', () => {
    const ids = SHORTCUT_BINDINGS.map((binding) => binding.id);
    assert.equal(new Set(ids).size, ids.length);
    const labels = SHORTCUT_BINDINGS.map((binding) => binding.labelKey);
    assert.equal(new Set(labels).size, labels.length);
  });
});
