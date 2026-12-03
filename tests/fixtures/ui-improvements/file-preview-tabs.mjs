// Built renderer only: in-memory files and recorded actions; no real file or app opens.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-improvements/file-preview-tabs.mjs
function installFilePreviewTabs(mode = 'full') {
  const f = window.__modelReview, bridge = window.piDesktop;
  const info = bridge.getAppInfo.bind(bridge);
  bridge.getAppInfo = async () => ({ ...await info(), windowMode: mode });
  localStorage.removeItem('pi-desktop.workbench-tabs.v1');
  localStorage.setItem('pi-desktop.workbench-open', 'false');
  localStorage.setItem('pi-desktop.workbench-width', '520');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMCKSjpKEgBg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAcenKxApp8SuhsAAAAASUVORK5CYII=';
  const state = window.__fileTabs = { reads: [], actions: [], missingAttempts: 0, defer: false, resolvePending: null, originalCwd: f.snapshot.cwd };
  state.switchSession = () => { f.snapshot.sessionId += '-next'; f.snapshot.sessionPath += '-next'; f.emitAgent({ ...structuredClone(f.snapshot), type: 'ready' }); };
  state.switchWorkspace = cwd => {
    Object.assign(f.snapshot, { cwd, sessionId: cwd.split('/').at(-1), sessionPath: cwd + '/preview-session.jsonl' });
    f.emitAgent({ type: 'reset', cwd });
    f.emitAgent({ ...structuredClone(f.snapshot), type: 'ready' });
  };
  bridge.previewResultFile = async target => {
    state.reads.push(structuredClone(target));
    const name = target.path.split(/[\\/]/).at(-1);
    const path = name === 'candidate.txt' ? 'D:/resolved-fixture/candidate.txt' : /^[a-z]:[\\/]/i.test(target.path) ? target.path : target.cwd + '/' + target.path;
    if (name === 'missing.txt' && state.missingAttempts++ === 0) throw new Error('Fixture file temporarily unavailable');
    if (name === 'scene.html') return { path, name, kind: 'html', size: 80, text: '<!doctype html><h1>Dedicated HTML preview</h1>' };
    if (name === 'picture.png') return { path, name, kind: 'image', size: 104, dataUrl: 'data:image/png;base64,' + png };
    const text = name === 'main.ts' ? Array.from({ length: 760 }, (_, i) => `const line${i + 1} = "Line ${i + 1}";`).join('\n')
      : name === 'report.md' ? ['# Preview report', '', '**Rendered content** remains readable.', '', ...Array.from({ length: 90 }, (_, i) => `Paragraph ${i + 1}: checkpoint ${i + 1}.\n`)].join('\n')
      : `Resolved preview: ${path}\nCurrent file content.`;
    const result = { path, name, kind: 'text', size: text.length, text, truncated: false };
    if (name === 'pending.txt' && state.defer) {
      state.defer = false;
      return new Promise(resolve => { state.resolvePending = () => resolve({ ...result, text: 'STALE WORKSPACE CONTENT' }); });
    }
    return result;
  };
  bridge.openResultFile = async target => state.actions.push({ action: 'open', target: structuredClone(target) });
  bridge.revealResultFile = async target => state.actions.push({ action: 'reveal', target: structuredClone(target) });
  Object.assign(f.snapshot, {
    status: 'idle', runs: [], activities: [], historyTotal: 2,
    messages: [
      { id: 'file-tabs-user', role: 'user', order: 0, status: 'done', text: '检查文件预览与图片查看。', attachments: [{ kind: 'image', name: 'attachment.png', mimeType: 'image/png', data: png }] },
      { id: 'file-tabs-links', role: 'assistant', order: 1, status: 'done', text: '[Code 650](src/main.ts:650:8) · [Code 20](src/main.ts:20:3) · [Report](report.md) · [Missing](missing.txt) · [Resolved](candidate.txt) · [HTML](scene.html) · [Pending](pending.txt) · [Image file](picture.png)' },
    ],
  });
}

export default async function filePreviewTabs(review) {
  const active = '.pd-workbench-file-tab:not([hidden])';
  const reader = active + ' .pd-workbench-reader-body';
  const link = label => review.clickText('[data-message-id=file-tabs-links] .pd-result-file-link', label);
  const visibleLocation = line => `(() => { const row=document.querySelector('${active} [data-location-line="${line}"]'),body=document.querySelector('${reader}'); if(!row||!body)return false; const r=row.getBoundingClientRect(),b=body.getBoundingClientRect();return r.top>=b.top-1 && r.bottom<=b.bottom+1; })()`;
  await review.reloadWithFixture(`(${installFilePreviewTabs.toString()})()`);
  await review.viewport(1440, 1000);
  await review.reducedMotion(true);
  // Cover the single-file close path in both the docked pane and narrow overlay.
  for (const pinned of [false, true]) {
    await review.viewport(pinned ? 680 : 1440, 1000);
    await link('Report');
    await review.waitFor(`Boolean(document.querySelector('${active} .pd-result-file-preview-markdown strong'))`);
    if (pinned) await review.click('.pd-workbench-tab.is-active .pd-workbench-tab-pin');
    await review.click('.pd-workbench-tab.is-active .pd-workbench-tab-close:not(.pd-workbench-tab-pin)');
    await review.waitFor('!document.querySelector(".pd-workbench").classList.contains("is-open")');
    await review.assert('document.querySelector(".pd-workbench").getAttribute("aria-hidden")==="true" && !document.querySelector(".pd-workbench-tab[data-tab-kind=file]") && !document.querySelector(".pd-workbench-scrim.is-open")', 'Closing the only file hides the pane and overlay without retaining the closed file');
    await review.waitFor('document.activeElement.matches(".pd-conversation-tabs-btn")');
    await review.screenshot(pinned ? 'file-preview-last-pinned-closed' : 'file-preview-last-tab-closed');
    await review.click('.pd-conversation-tabs-btn');
    await review.assert('document.querySelectorAll(".pd-workbench-tab").length===1 && document.querySelector(".pd-workbench-tab.is-active")?.dataset.tabKind==="launcher"', 'Explicit reopening does not resurrect the closed file');
    await review.click('.pd-workbench-tab-close');
    await review.assert('!document.querySelector(".pd-workbench").classList.contains("is-open")', 'The sole launcher still closes in one click');
  }
  await review.viewport(1440, 1000);
  await link('Code 650');
  await review.waitFor(visibleLocation(650));
  await review.assert('document.querySelector(".pd-workbench-tab.is-active")?.dataset.tabKind === "file" && document.querySelector(".pd-workbench-tab.is-active").classList.contains("is-preview") && !document.querySelector("dialog.pd-result-file-preview") && window.__fileTabs.actions.length === 0', 'File links open a replaceable workbench preview without a modal or external launch');
  await review.assert(`document.querySelector('${active} [data-location-line="650"]')?.dataset.locationColumn === '8'`, 'Line and column links beyond the first 400 lines are rendered and highlighted');
  await review.evaluate(`window.__fileTabs.codeTab=document.querySelector('.pd-workbench-tab.is-active'); window.__fileTabs.codeReader=document.querySelector('${reader}'); window.__fileTabs.codeReads=window.__fileTabs.reads.length;`);
  await review.screenshot('file-preview-code-location');
  await link('Code 20');
  await review.waitFor(visibleLocation(20));
  await review.assert(`window.__fileTabs.codeTab===document.querySelector('.pd-workbench-tab.is-active') && window.__fileTabs.codeReader===document.querySelector('${reader}') && window.__fileTabs.reads.length===window.__fileTabs.codeReads`, 'Another location in the same file reuses the tab and reader without rereading');
  await link('Code 650');
  await review.waitFor(visibleLocation(650));
  await review.evaluate(`document.querySelector('${reader}').scrollTop=0`);
  await link('Code 650');
  await review.waitFor(visibleLocation(650));
  await review.assert('window.__fileTabs.reads.length===window.__fileTabs.codeReads', 'Repeating the exact file link navigates again without refetching');
  await review.click('.pd-workbench-tab.is-active .pd-workbench-tab-pin');
  await review.assert('!document.querySelector(".pd-workbench-tab.is-active").classList.contains("is-preview")', 'The pin action retains the preview tab');

  await link('Report');
  await review.waitFor(`Boolean(document.querySelector('${active} .pd-result-file-preview-markdown strong'))`);
  await review.assert('document.querySelectorAll(".pd-workbench-tab[data-tab-kind=file]").length===2', 'Opening another file keeps the pinned code tab');
  await review.screenshot('file-preview-markdown-rendered');
  await review.evaluate(`window.__fileTabs.reportTab=document.querySelector('.pd-workbench-tab.is-active'); window.__fileTabs.article=document.querySelector('${active} .pd-result-file-preview-markdown'); window.__fileTabs.article.scrollTop=240; window.__fileTabs.reportReads=window.__fileTabs.reads.length;`);
  await review.clickText('.pd-workbench-tab-label', 'main.ts');
  await review.clickText('.pd-workbench-tab-label', 'report.md');
  await review.assert(`window.__fileTabs.article===document.querySelector('${active} .pd-result-file-preview-markdown') && window.__fileTabs.article.scrollTop>=230 && window.__fileTabs.reads.length===window.__fileTabs.reportReads`, 'Returning to a background Markdown tab retains its rendered mode and scroll position');
  await review.clickText(active + ' .pd-result-file-preview-mode button', '源码');
  await review.fill(active + ' .pd-workbench-reader-find input', 'checkpoint 45');
  await review.waitFor(`Boolean(document.querySelector('${active} [data-current-match]'))`);
  await review.evaluate(`window.__fileTabs.reportReader=document.querySelector('${reader}'); window.__fileTabs.reportReader.scrollTop=200; window.__fileTabs.reportScroll=window.__fileTabs.reportReader.scrollTop; document.querySelector('.pd-workbench-tab.is-active .pd-workbench-tab-main').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));`);
  await review.assert('!document.querySelector(".pd-workbench-tab.is-active").classList.contains("is-preview")', 'Double-clicking the tab title also retains a file');
  await review.clickText('.pd-workbench-tab-label', 'main.ts');
  await review.clickText('.pd-workbench-tab-label', 'report.md');
  await review.assert(`window.__fileTabs.reportReader===document.querySelector('${reader}') && document.querySelector('${active} .pd-workbench-reader-find input').value==='checkpoint 45' && Math.abs(window.__fileTabs.reportReader.scrollTop-window.__fileTabs.reportScroll)<1`, 'Retained tabs preserve source mode, search query and reading position');
  await review.evaluate(`document.querySelector('${reader}').scrollTop=0`);
  await review.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await review.evaluate(`(() => { const body=document.querySelector('${reader}');const range=document.createRange();range.selectNodeContents(body.querySelector('code'));const selection=getSelection();selection.removeAllRanges();selection.addRange(range);document.dispatchEvent(new Event('selectionchange')); })()`);
  await review.waitFor('Boolean(document.querySelector(".pd-quote-selection"))');
  await review.clickText(active + ' .pd-result-file-preview-mode button', '预览');
  await review.assert('!document.querySelector(".pd-quote-selection")', 'Hiding the source reader removes its selected-code quote action');
  await review.clickText(active + ' .pd-result-file-preview-mode button', '源码');
  await review.assert(`document.querySelector('${active} .pd-workbench-reader-find input').value==='checkpoint 45' && !document.querySelector('.pd-quote-selection')`, 'Switching rendered/source modes retains the source query without reviving a stale quote');
  await review.evaluate(`document.querySelector('${reader}').scrollTop=0`);
  await review.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await review.evaluate(`(() => { const body=document.querySelector('${reader}');const range=document.createRange();range.selectNodeContents(body.querySelector('code'));const selection=getSelection();selection.removeAllRanges();selection.addRange(range);document.dispatchEvent(new Event('selectionchange')); })()`);
  await review.waitFor('Boolean(document.querySelector(".pd-quote-selection"))');
  await review.clickText('.pd-workbench-tab-label', 'main.ts');
  await review.assert('!document.querySelector(".pd-quote-selection")', 'A hidden file tab cannot leave its quote portal over another file');

  await link('Missing');
  await review.waitFor(`document.querySelector('${active} [role=alert]')?.textContent.includes('temporarily unavailable')`);
  await review.clickText(active + ' .pd-result-file-preview-state button', '重试');
  await review.waitFor(`document.querySelector('${active} .pd-workbench-reader')?.textContent.includes('Current file content')`);
  await review.assert('window.__fileTabs.missingAttempts===2', 'Retry rereads a failed file in its existing preview');
  await review.evaluate('void (window.__fileTabs.temporary=document.querySelector(".pd-workbench-tab.is-active"))');
  await link('Resolved');
  await review.waitFor(`document.querySelector('${active} .pd-workbench-reader')?.textContent.includes('D:/resolved-fixture/candidate.txt')`);
  await review.assert('document.querySelector(".pd-workbench-tab.is-active")===window.__fileTabs.temporary && document.querySelectorAll(".pd-workbench-tab[data-tab-kind=file]").length===3', 'The next unpinned file replaces only the temporary preview');
  await review.click(active + ' .pd-result-file-preview-more > summary');
  await review.click(active + ' .pd-result-file-preview-open');
  await review.click(active + ' .pd-result-file-preview-more > summary');
  await review.click(active + ' .pd-result-file-preview-reveal');
  await review.assert('window.__fileTabs.actions.length===2 && window.__fileTabs.actions.every(x=>x.target.path==="D:/resolved-fixture/candidate.txt" && !x.target.candidates)', 'Explicit open and reveal actions use the resolved file path');
  await review.evaluate(`window.__fileTabs.beforeModifiedClick=window.__fileTabs.reads.length; [...document.querySelectorAll('[data-message-id=file-tabs-links] .pd-result-file-link')].find(x=>x.textContent==='Resolved').dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,ctrlKey:true}));`);
  await review.waitFor('window.__fileTabs.actions.length===3');
  await review.assert('window.__fileTabs.actions.at(-1).action==="open" && window.__fileTabs.reads.length===window.__fileTabs.beforeModifiedClick', 'Ctrl-click uses the explicit external-open shortcut without rereading the preview');
  await link('HTML');
  await review.waitFor('document.querySelector(".pd-workbench-tab.is-active")?.dataset.tabKind==="html" && Boolean(document.querySelector(".pd-workbench-html iframe"))');
  await review.assert('document.querySelectorAll(".pd-workbench-tab[data-tab-kind=file]").length===3 && Boolean(document.querySelector(".pd-workbench-html iframe"))', 'The dedicated HTML tab coexists with retained files and the temporary preview');
  await review.clickText('.pd-workbench-tab-label', 'candidate.txt');
  await review.viewport(680, 900);
  await review.assert(`(() => {const p=document.querySelector('${active}').getBoundingClientRect();return p.left>=0 && p.right<=innerWidth+1 && document.documentElement.scrollWidth<=innerWidth;})()`, 'File previews remain bounded inside the narrow workbench overlay');
  await review.screenshot('file-preview-tabs-narrow');
  await review.viewport(1440, 1000);

  await review.evaluate(`window.__fileTabs.beforeSession=document.querySelector('${active}'); window.__fileTabs.beforeSessionReads=window.__fileTabs.reads.length; window.__fileTabs.switchSession()`);
  await review.assert(`window.__fileTabs.beforeSession===document.querySelector('${active}') && window.__fileTabs.reads.length===window.__fileTabs.beforeSessionReads && document.querySelector('${active} .pd-workbench-reader').textContent.includes('resolved-fixture')`, 'Switching conversations within a workspace preserves its open file tabs');
  await review.evaluate('window.__fileTabs.defer=true');
  await link('Pending');
  await review.waitFor('typeof window.__fileTabs.resolvePending==="function"');
  await review.evaluate('window.__fileTabs.switchWorkspace("C:/renderer-review/other-project")');
  await review.waitFor('!document.querySelector(".pd-workbench-tab[data-tab-kind=file]")');
  await review.evaluate('window.__fileTabs.resolvePending()');
  await review.assert('!document.querySelector(".pd-workbench").textContent.includes("STALE WORKSPACE CONTENT") && !document.querySelector(".pd-workbench-tab[data-tab-kind=file]")', 'A pending read from the previous workspace cannot populate the new workspace');
  await review.evaluate('window.__fileTabs.switchWorkspace(window.__fileTabs.originalCwd)');
  await review.waitFor('document.querySelectorAll(".pd-workbench-tab[data-tab-kind=file]").length===3');
  await review.clickText('.pd-workbench-tab-label', 'main.ts');
  await review.waitFor(visibleLocation(650));
  await review.assert('Boolean([...document.querySelectorAll(".pd-workbench-tab-label")].find(x=>x.textContent.trim()==="report.md"))', 'Returning to the workspace restores its retained file tabs');
  await review.screenshot('file-preview-workspace-restored');

  await review.click('.pd-workbench-close');
  await review.click('.pd-message-image button');
  await review.waitFor('Boolean(document.querySelector(".pd-image-preview[open]"))');
  await review.assert('!document.querySelector("dialog.pd-result-file-preview")', 'Image attachments retain their complete image viewer');
  await review.key('Escape');

  for (const mode of ['pane', 'pai']) {
    await review.reloadWithFixture(`(${installFilePreviewTabs.toString()})(${JSON.stringify(mode)})`);
    await review.viewport(640, 900);
    await review.reducedMotion(true);
    await link('Code 20');
    await review.waitFor(`Boolean(document.querySelector('dialog.pd-result-file-preview[open] [data-location-line="20"]'))`);
    await review.assert('!document.querySelector(".pd-workbench-tab[data-tab-kind=file]") && window.__fileTabs.actions.length===0', `The ${mode} window uses the file dialog fallback without external actions`);
    await review.screenshot(`file-preview-${mode}-fallback`);
    await review.key('Escape');
    await review.waitFor('!document.querySelector("dialog.pd-result-file-preview[open]")');
  }
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; };
  const noop = async () => {};
  await filePreviewTabs({
    evaluate: async value => compile(value), reloadWithFixture: async value => compile(value),
    waitFor: async value => compile(value), assert: async value => compile(value),
    click: noop, clickText: noop, viewport: noop, reducedMotion: noop, fill: noop, key: noop, screenshot: noop,
  });
  console.log(`Prepared ${count} file-preview expressions; no browser launched.`);
}
