// Run after building the desktop renderer with the model-settings fixture runner.
export default async function fileSearch(review) {
  await review.reloadWithFixture(`
    localStorage.removeItem('pi-desktop.workbench-tabs.v1');
    localStorage.setItem('pi-desktop.workbench-open', 'false');
    localStorage.setItem('pi-desktop.workbench-width', '320');
    window.openedFiles = [];
    window.piDesktop.previewResultFile = async ({ path }) => {
      window.openedFiles.push(path);
      const text = window.__modelReview.workspaceFiles[path];
      return { path, name: path.split('/').pop(), kind: 'text', text, size: text.length, truncated: false };
    };
    window.piDesktop.searchWorkspaceFiles = async query => {
      if (query === 'notes') return {
        files: Array.from({ length: 12 }, (_, i) => ({ kind: 'file', name: 'notes.md', path: 'section-' + i + '/notes.md' })),
        truncated: false,
      };
      if (query === 'index') await new Promise(resolve => { window.finishSearch = resolve; });
      const file = query === 'index' ? { name: 'index.ts', path: 'src/index.ts' } : { name: 'README.md', path: 'README.md' };
      return { files: [{ kind: 'file', ...file }], truncated: false };
    };
  `);
  await review.reducedMotion(true);
  await review.viewport(1160, 520);
  await review.click('.pd-conversation-tabs-btn');
  const input = '.pd-workbench-launcher-search input';
  const result = 'document.querySelector(".pd-workbench-launcher-result strong")';
  await review.waitFor(`!!document.querySelector('${input}')`);
  await review.assert(`(() => {
    const launcher = document.querySelector('.pd-workbench-launcher');
    const groups = [...launcher.querySelectorAll('section')];
    const rows = [...launcher.querySelectorAll('.pd-workbench-launcher-card')].map(button => button.getBoundingClientRect());
    return groups.map(group => group.querySelectorAll('.pd-workbench-launcher-card').length).join() === '4,2'
      && groups.every(group => group.querySelector('h3').textContent === group.getAttribute('aria-label'))
      && rows.every((row, i) => !i || row.top >= rows[i - 1].bottom)
      && launcher.scrollWidth <= launcher.clientWidth && launcher.scrollHeight <= launcher.clientHeight;
  })()`, 'Both tool groups fit in one column at minimum pane width and window height');
  await review.screenshot('launcher-compact');
  await review.fill(input, 'notes');
  await review.waitFor('document.querySelectorAll(".pd-workbench-launcher-result").length === 12');
  await review.key('ArrowUp');
  await review.assert(`(() => {
    const list = document.querySelector('.pd-workbench-launcher-results');
    const selected = list.querySelector('[aria-selected=true]');
    return selected === list.querySelector('.pd-workbench-launcher-result:last-of-type')
      && selected.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1
      && document.activeElement === document.querySelector('${input}');
  })()`, 'Keyboard navigation reveals the last result without moving focus out of search');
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
