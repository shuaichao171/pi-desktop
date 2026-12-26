import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const ts = createRequire(new URL('../../packages/ui/package.json', import.meta.url))('typescript');
export const compilePanel = (component, target = component) => {
  const file = readFileSync(new URL(`../../packages/ui/src/components/${component}.tsx`, import.meta.url), 'utf8');
  const source = ts.transpileModule(target === component ? file : file + `\nexport { ${target} };\n`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return (state, modules = {}, globals = {}) => mountPanel(source, target, state, modules, globals);
};

function mountPanel(source, component, state, modules, globals) {
  const hooks = [];
  let cursor = 0;
  const slot = () => hooks[cursor++] ?? (hooks[cursor - 1] = {});
  const effect = (callback, deps) => {
    const hook = slot();
    if (!hook.deps || !deps || deps.some((value, i) => hook.deps[i] !== value)) Object.assign(hook, { callback, deps, pending: true });
  };
  const react = {
    useState(initial) {
      const hook = slot();
      if (!('state' in hook)) hook.state = typeof initial === 'function' ? initial() : initial;
      return [hook.state, update => { hook.state = typeof update === 'function' ? update(hook.state) : update; }];
    },
    useRef(initial) { const hook = slot(); if (!('current' in hook)) hook.current = initial; return hook; },
    useSyncExternalStore: (_subscribe, read) => read(),
    useCallback: callback => callback, useMemo: factory => factory(), useEffect: effect, useLayoutEffect: effect,
  };
  const jsx = (type, props) => ({ type, props });
  const exports = {};
  vm.runInNewContext(source, { exports, crypto, ...globals, require(name) {
    if (name === 'react') return react;
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
    if (name === '../store') return { useChatStore: Object.assign(select => select(state), { getState: () => state }), ...modules[name] };
    if (name === '../i18n') return { useT: () => ({ t: key => key }) };
    return modules[name] ?? {};
  } });
  function nodes(node) {
    return node?.props ? [node, ...[node.props.children].flat(Infinity).flatMap(nodes)] : [];
  }
  function render(props = {}) {
    cursor = 0;
    const tree = exports[component](props);
    for (const hook of hooks) if (hook.pending) {
      hook.pending = false;
      hook.cleanup?.();
      hook.cleanup = hook.callback();
    }
    return nodes(tree);
  }
  return render;
}
