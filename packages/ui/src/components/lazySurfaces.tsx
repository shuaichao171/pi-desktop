import { loadHighlighter } from '../codeHighlighter';
import { createIdlePreloadQueue } from '../idlePreloadQueue';
import { preloadableLazy } from '../preloadableLazy';

/**
 * On-demand surfaces: they mount only when opened, so they ship as separate
 * chunks instead of growing the startup bundle. `preloadLazySurfaces` warms
 * them after first paint, keeping the first open instant.
 */
const settings = preloadableLazy(() => import('./SettingsPanel'), (module) => module.SettingsPanel);
const search = preloadableLazy(() => import('./SearchDialog'), (module) => module.SearchDialog);
const automations = preloadableLazy(() => import('./AutomationPage'), (module) => module.AutomationPage);
const plugins = preloadableLazy(() => import('./PluginsPage'), (module) => module.PluginsPage);
const remoteControl = preloadableLazy(() => import('./RemoteControlPage'), (module) => module.RemoteControlPage);
const commit = preloadableLazy(() => import('./ChatCommitDialog'), (module) => module.ChatCommitDialog);
const workbench = preloadableLazy(() => import('./WorkbenchSidePane'), (module) => module.WorkbenchSidePane);

export const SettingsPanel = settings.Component;
export const SearchDialog = search.Component;
export const AutomationPage = automations.Component;
export const PluginsPage = plugins.Component;
export const RemoteControlPage = remoteControl.Component;
export const ChatCommitDialog = commit.Component;
// 工作台（文件树/Git 图/查找面板/终端）只在首次打开时挂载，整棵子树留在按需 chunk 里。
export const WorkbenchSidePane = workbench.Component;

/** Warm the destination on hover/focus without mounting it or navigating. */
export function preloadActivityView(view: 'automations' | 'plugins'): void {
	const { load } = view === 'automations' ? automations : plugins;
	void load().catch(() => {});
}

/** Spread background work over idle turns; explicit hover/focus loads stay immediate. */
export const preloadLazySurfaces = createIdlePreloadQueue([
	loadHighlighter, search.load, plugins.load, automations.load, settings.load, remoteControl.load, commit.load, workbench.load,
], (run) => {
	if (typeof window.requestIdleCallback === 'function') {
		const handle = window.requestIdleCallback(run, { timeout: 2_000 });
		return () => window.cancelIdleCallback(handle);
	}
	const timer = window.setTimeout(run, 250);
	return () => window.clearTimeout(timer);
});
