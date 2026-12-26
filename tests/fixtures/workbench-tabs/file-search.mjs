// Run after building the desktop renderer with the model-settings fixture runner.
export default async function fileSearch(review) {
  await review.reloadWithFixture(`
    localStorage.removeItem('pi-desktop.workbench-tabs.v1');
    localStorage.setItem('pi-desktop.workbench-open', 'false');
    window.openedFiles = [];
    window.piDesktop.previewResultFile = async ({ path }) => {
      window.openedFiles.push(path);
      const text = window.__modelReview.workspaceFiles[path];
      return { path, name: path.split('/').pop(), kind: 'text', text, size: text.length, truncated: false };
    };
    window.piDesktop.searchWorkspaceFiles = async query => {
      if (query === 'index') await new Promise(resolve => { window.finishSearch = resolve; });
      const file = query === 'index' ? { name: 'index.ts', path: 'src/index.ts' } : { name: 'README.md', path: 'README.md' };
      return { files: [{ kind: 'file', ...file }], truncated: false };
    };
  `);
  await review.reducedMotion(true);
  await review.click('.pd-conversation-tabs-btn');
  const input = '.pd-workbench-launcher-search input';
  const result = 'document.querySelector(".pd-workbench-launcher-result strong")';
  await review.waitFor(`!!document.querySelector('${input}')`);
  await review.fill(input, 'readme');
  await review.waitFor(result + '?.textContent === "README.md"');
  await review.fill(input, 'index');
  await review.key('Enter');
  await review.assert('!document.querySelector(".pd-workbench-tab[data-tab-kind=file]") && !' + result,
    'Enter while searching must not open the previous result');
  await review.waitFor('typeof window.finishSearch === "function"');
  await review.evaluate('window.finishSearch()');
  await review.waitFor(result + '?.textContent === "index.ts"');
  await review.screenshot('launcher-current-search');
  await review.key('Enter');
  await review.waitFor('document.querySelector(".pd-workbench-tab.is-active[data-tab-kind=file]")?.textContent.includes("index.ts")');
  await review.assert('window.openedFiles.join(",") === "src/index.ts"', 'Only the current file was read');
}
