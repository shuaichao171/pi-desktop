// Run through model-settings/run.mjs with an isolated, in-memory search bridge.
export default async function contentMatches(review) {
  await review.reducedMotion(true);
  await review.reloadWithFixture(`
    const bridge = window.piDesktop;
    bridge.searchSessionsPage = async () => ({ sessions: [], total: 0, truncated: false });
    bridge.searchProjectFiles = async request => ({
      files: request.mode === 'content' ? [{
        kind: 'file', path: 'src/notes.txt', name: 'notes.txt', resultId: 'src/notes.txt:2:5',
        line: 2, column: 5, snippet: 'İ😀 Needle [x.] needle [x.] Needle (elsewhere)',
      }] : [],
      total: request.mode === 'content' ? 1 : 0, truncated: false,
    });
    bridge.openWorkspacePathInEditor = async (...args) => { window.__openedFile = args; };
  `);
  await review.click('.pd-top-bar .pd-sidebar-search-trigger');
  await review.fill('.pd-search-input', '@Needle [x.]');
  await review.waitFor('Boolean(document.querySelector(".pd-search-filter-toolbar select"))');
  await review.evaluate(`(() => {
    const mode = document.querySelector('.pd-search-filter-toolbar select');
    mode.value = 'content';
    mode.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const marks = '[...document.querySelectorAll(".pd-search-result-snippet mark")].map(item => item.textContent).join("|")';
  await review.waitFor(marks + ' === "Needle [x.]|needle [x.]"');
  await review.click('.pd-search-filter-options summary');
  await review.click('.pd-search-filters input[type=checkbox]');
  await review.click('.pd-search-filter-options summary');
  await review.waitFor(marks + ' === "Needle [x.]"');
  await review.screenshot('literal-file-search');
  await review.click('.pd-search-result');
  await review.waitFor('window.__openedFile?.slice(0, 3).join(":") === "src/notes.txt:2:5"');
}
