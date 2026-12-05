// Renderer-only bridge checks; never reads or modifies the system clipboard.
// Run after build: node tests/fixtures/model-settings/run.mjs --run --scenario=file-clipboard-paths-scenarios.mjs
export default async function fileClipboardPathsScenarios(review) {
  const selector = '[data-setting="file-clipboard-paths"]';
  const control = `document.querySelector(${JSON.stringify(selector)})`;
  await review.waitFor('window.__modelReview?.ready === true');
  await review.click('.pd-settings-entry');
  await review.waitFor(`Boolean(${control})`);
  await review.assert(`${control}.getAttribute('aria-checked') === 'true'`, 'Older settings default to enabled');
  await review.evaluate(`${control}.scrollIntoView({ block: 'center' })`);
  await review.screenshot('file-clipboard-paths-default');

  await review.fill('.pd-settings-search input', '剪贴板');
  await review.assert('document.querySelectorAll(".pd-settings-search-result").length === 1', 'Clipboard search finds the setting');
  await review.click('.pd-settings-search-result');
  await review.assert(`document.activeElement === ${control}`, 'Search focuses the global clipboard switch');
  await review.click(selector);
  await review.assert(`${control}.getAttribute('aria-checked') === 'false' && window.__modelReview.desktopSettings.fileClipboardPathsEnabled === false`, 'Turning the switch off saves false');
  await review.click('.pd-settings-header button');
  await review.click('.pd-settings-entry');
  await review.waitFor(`Boolean(${control})`);
  await review.assert(`${control}.getAttribute('aria-checked') === 'false'`, 'Reopening settings preserves disabled state');

  await review.evaluate('window.__modelReview.failures.setDesktopSettings = "模拟保存失败"');
  await review.click(selector);
  await review.assert(`${control}.getAttribute('aria-checked') === 'false' && document.querySelector('.pd-settings-error').textContent === '模拟保存失败'`, 'Failed saves retain the saved value and show the error');
  await review.evaluate('delete window.__modelReview.failures.setDesktopSettings');
  await review.click(selector);
  await review.assert(`${control}.getAttribute('aria-checked') === 'true' && window.__modelReview.desktopSettings.fileClipboardPathsEnabled === true`, 'Retry enables the setting');

  await review.viewport(600, 800);
  await review.evaluate(`${control}.scrollIntoView({ block: 'center' })`);
  await review.assert('document.documentElement.scrollWidth <= innerWidth', 'The longer clipboard explanation fits the narrow layout');
  await review.screenshot('file-clipboard-paths-narrow');
  await review.viewport(1440, 1000);
  await review.clickText('.pd-language-options button', 'English');
  await review.fill('.pd-settings-search input', 'clipboard');
  await review.assert('document.querySelectorAll(".pd-settings-search-result").length === 1 && document.querySelector(".pd-settings-search-result").textContent.includes("Include path text when copying files")', 'English clipboard search finds the translated setting');
  await review.click('.pd-settings-search-result');
  await review.screenshot('file-clipboard-paths-english');

  await review.reloadWithFixture('window.piDesktop.getAppInfo = async () => ({ appVersion: "review", nodeVersion: "24", electronVersion: "renderer-fixture", platform: "darwin" });');
  await review.click('.pd-settings-entry');
  await review.waitFor('Boolean(document.querySelector("[data-setting=keep-awake]"))');
  await review.assert(`!${control}`, 'Non-Windows builds hide the clipboard feature');
  await review.fill('.pd-settings-search input', '剪贴板');
  await review.assert('document.querySelectorAll(".pd-settings-search-result").length === 0', 'Non-Windows search does not offer an unavailable setting');

  await review.reloadWithFixture('window.piDesktop.getAppInfo = async () => ({ appVersion: "review", nodeVersion: "24", electronVersion: "renderer-fixture", platform: "win32", windowMode: "multi" });');
  await review.click('.pd-settings-entry');
  await review.waitFor('Boolean(document.querySelector("[data-setting=keep-awake]"))');
  await review.assert(`!${control}`, 'Independent multi-instance windows hide the main instance clipboard switch');
  await review.fill('.pd-settings-search input', '剪贴板');
  await review.assert('document.querySelectorAll(".pd-settings-search-result").length === 0', 'Independent multi-instance search does not offer the global switch');
}
