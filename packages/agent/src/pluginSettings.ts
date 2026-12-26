import type { UiPluginScope } from '@pidesktop/shared';
import type { PluginServices } from './plugins.ts';

const describeError = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replaceAll('\0', '').slice(0, 2000);

export function scopedSettings({ settingsManager }: PluginServices, scope: UiPluginScope) {
  return scope === 'project' ? settingsManager.getProjectSettings() : settingsManager.getGlobalSettings();
}

// Pi queues settings errors instead of rejecting reload/flush. Failed reads
// leave the old snapshot in memory and failed writes leave the proposed one.
export async function refreshSettings({ settingsManager }: PluginServices, strict: boolean): Promise<string[]> {
  await settingsManager.reload();
  const warnings = settingsManager.drainErrors().map(entry => describeError(entry.error));
  if (strict && warnings.length) throw new Error(`插件配置读取失败：${warnings.join('；')}`);
  return warnings;
}

export async function flushSettings({ settingsManager }: PluginServices): Promise<void> {
  await settingsManager.flush();
  const failures = settingsManager.drainErrors();
  if (failures.length) {
    await settingsManager.reload();
    throw new Error(`插件配置保存失败：${failures.map(entry => describeError(entry.error)).join('；')}`);
  }
}
