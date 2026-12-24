// Built renderer with in-memory HTML; no external applications or real files are opened.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-improvements/html-source-navigation.mjs
function installHtmlSourceNavigation() {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  localStorage.removeItem('pi-desktop.workbench-tabs.v1');
  localStorage.setItem('pi-desktop.workbench-open', 'false');
  localStorage.setItem('pi-desktop.workbench-width', '560');
  const state = window.__htmlSource = { reads: [], actions: [], frames: 0 };
  const html = [
    '<!doctype html>', '<meta charset="utf-8">',
    '<style>body{font:20px system-ui;background:#e5f4ee;color:#153d39;padding:24px}button{padding:12px}</style>',
    '<h1>Interactive HTML preview</h1>', '<button>Count 0</button>',
    '<script>let count=0;document.querySelector("button").onclick=()=>{document.querySelector("button").textContent="Count "+ ++count};parent.postMessage({type:"html-source-ready"},"*");<\/script>',
    ...Array.from({ length: 150 }, (_, index) => `<!-- Source marker ${index + 7} -->`),
  ].join('\n');
  window.addEventListener('message', event => { if (event.data?.type === 'html-source-ready') state.frames++; });
  bridge.previewResultFile = async target => {
    state.reads.push(structuredClone(target));
    const path = /^[a-z]:[\\/]/i.test(target.path) ? target.path : target.cwd + '/' + target.path;
    return { path, name: 'page.html', kind: 'html', size: html.length, text: html, truncated: false };
  };
  bridge.openResultFile = async target => state.actions.push({ action: 'open', target });
  bridge.revealResultFile = async target => state.actions.push({ action: 'reveal', target });
  Object.assign(fixture.snapshot, {
    status: 'idle', runs: [], activities: [], historyTotal: 1,
    messages: [{ id: 'html-source-links', role: 'assistant', order: 0, status: 'done', text: '[HTML source 120](page.html:120:5) · [HTML source 30](page.html:30:2) · [HTML preview](page.html)' }],
  });
}

export default async function htmlSourceNavigation(review) {
  const active = '.pd-workbench-file-tab:not([hidden])';
  const link = label => review.clickText('[data-message-id=html-source-links] .pd-result-file-link', label);
  const visibleLocation = (line, column) => `(() => { const row=document.querySelector('${active} [data-location-line="${line}"]'), body=document.querySelector('${active} .pd-workbench-reader-body'); if(!row||!body||row.dataset.locationColumn!=='${column}')return false; const r=row.getBoundingClientRect(),b=body.getBoundingClientRect();return r.top>=b.top-1&&r.bottom<=b.bottom+1; })()`;
  await review.reloadWithFixture(`(${installHtmlSourceNavigation.toString()})()`);
  await review.viewport(1440, 1000);
  await review.reducedMotion(true);
  await link('HTML source 120');
  await review.waitFor(visibleLocation(120, 5));
  await review.assert('document.querySelector(".pd-workbench-tab.is-active")?.dataset.tabKind === "file" && !document.querySelector("dialog.pd-result-file-preview") && !document.querySelector(".pd-workbench-html") && window.__htmlSource.frames === 0', 'An HTML source link opens the file reader and does not execute the HTML');
  await review.evaluate(`window.__htmlSource.reader=document.querySelector('${active} .pd-workbench-reader-body');void(window.__htmlSource.sourceTab=document.querySelector('.pd-workbench-tab.is-active'));`);
  await review.screenshot('html-source-line-120-column-5');

  // The wide summary follows the file tab into a popover over the links.
  if (await review.evaluate('Boolean(document.querySelector(".pd-summary-popover"))')) {
    await review.click('.pd-conversation-summary-btn');
    await review.waitFor('!document.querySelector(".pd-summary-popover")');
  }
  await link('HTML preview');
  await review.waitFor('document.querySelector(".pd-workbench-tab.is-active")?.dataset.tabKind === "html" && window.__htmlSource.frames === 1');
  await review.assert('document.querySelector(".pd-workbench-html iframe")?.getAttribute("sandbox") === "allow-scripts"', 'A plain HTML link retains the isolated interactive preview');
  await review.evaluate('window.__htmlSource.frame=document.querySelector(".pd-workbench-html iframe");window.__htmlSource.readCount=window.__htmlSource.reads.length;');
  await review.screenshot('html-plain-link-interactive-preview');

  await link('HTML source 30');
  await review.waitFor(visibleLocation(30, 2));
  await review.assert(`window.__htmlSource.sourceTab===document.querySelector('.pd-workbench-tab.is-active') && window.__htmlSource.reader===document.querySelector('${active} .pd-workbench-reader-body') && window.__htmlSource.reads.length===window.__htmlSource.readCount`, 'Another HTML source location reuses the source tab and reader without refetching');
  await review.assert('window.__htmlSource.frame===document.querySelector(".pd-workbench-html iframe") && window.__htmlSource.frame.isConnected && window.__htmlSource.frame.getClientRects().length===0', 'Source navigation preserves the interactive preview in its background tab');
  await review.evaluate(`document.querySelector('${active} .pd-workbench-reader-body').scrollTop=0`);
  await link('HTML source 30');
  await review.waitFor(visibleLocation(30, 2));
  await review.assert('window.__htmlSource.actions.length===0', 'HTML preview and source navigation never launch an external application');
  await review.screenshot('html-source-repeated-navigation');
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = value => { new Function(value); count++; };
  const noop = async () => {};
  await htmlSourceNavigation({ evaluate: compile, reloadWithFixture: compile, waitFor: compile, assert: compile, clickText: noop, click: noop, viewport: noop, reducedMotion: noop, screenshot: noop });
  console.log(`Prepared ${count} HTML source navigation expressions; no browser launched.`);
}
