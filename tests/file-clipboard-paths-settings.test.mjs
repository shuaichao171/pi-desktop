import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const desktopRequire = createRequire(new URL('../packages/desktop/package.json', import.meta.url));

test('clipboard path settings search respects locale, platform, and the main window', async () => {
  const { createServer } = await import(pathToFileURL(desktopRequire.resolve('vite')).href);
  const server = await createServer({
    root: fileURLToPath(new URL('../packages/ui', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  });
  try {
    const { searchSettings } = await server.ssrLoadModule('/src/settingsSearch.ts');
    const { translate } = await server.ssrLoadModule('/src/i18n.ts');
    for (const [locale, query] of [['zh-CN', '剪贴板'], ['en-US', 'clipboard']]) {
      const t = key => translate(key, undefined, locale);
      const options = { paiMode: false, windows: true, desktopSettings: true, mainWindow: true };
      const search = patch => searchSettings(query, t, ['general'], { ...options, ...patch });
      assert.deepEqual(search(), [{
        page: 'general', title: t('settings.fileClipboardPaths'), category: t('settings.general'), selector: '[data-setting="file-clipboard-paths"]',
      }]);
      for (const patch of [{ paiMode: true }, { windows: false }, { desktopSettings: false }, { mainWindow: false }]) {
        assert.deepEqual(search(patch), [], `unavailable in ${locale}: ${JSON.stringify(patch)}`);
      }
    }
  } finally {
    await server.close();
  }
});
