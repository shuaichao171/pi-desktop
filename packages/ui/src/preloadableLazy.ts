import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

/**
 * `React.lazy` that shows a module already loaded by `load` at once.
 *
 * Plain `lazy` suspends on its first render even when the import has long finished, and
 * React then keeps the fallback on screen for about 300 ms before revealing the content.
 */
export function preloadableLazy<M, T extends ComponentType<any>>(importModule: () => Promise<M>, pick: (module: M) => T): { load(): Promise<M>; Component: LazyExoticComponent<T> } {
	let loaded: { default: T } | null = null;
	const load = () => importModule().then((module) => { loaded = { default: pick(module) }; return module; });
	const Component = lazy(() => {
		const ready = loaded;
		// React reads the module from the callback, so a callback made right away never suspends.
		if (ready) return { then: (resolve: (module: { default: T }) => void) => { resolve(ready); } } as unknown as Promise<{ default: T }>;
		return importModule().then((module) => ({ default: pick(module) }));
	});
	return { load, Component };
}
