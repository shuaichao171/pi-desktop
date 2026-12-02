// Built renderer, mocked local files; optional real sample is read only through PI_REVIEW_HTML.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-improvements/html-tabs.mjs
import { readFile } from 'node:fs/promises';

function installHtmlTabsFixture() {
  const f = window.__modelReview, bridge = window.piDesktop;
  localStorage.removeItem('pi-desktop.workbench-tabs.v1');
  localStorage.setItem('pi-desktop.workbench-open', 'false');
  const state = window.__htmlTabs = { calls: [], writes: [], frames: {}, version: 1, fail: false, pending: [], delayed: false };
  window.addEventListener('message', event => {
    if (event.data?.type !== 'html-tabs-ready') return;
    state.frames[event.data.id] = event.data;
  });
  bridge.previewResultFile = async target => {
    state.calls.push(structuredClone(target));
    if (state.fail) throw new Error('Fixture HTML is temporarily unavailable');
    const path = /^[a-z]:[\\/]/i.test(target.path) ? target.path : target.cwd + '/' + target.path;
    const id = path.split(/[\\/]/).at(-1);
    const html = `<!doctype html><meta charset="utf-8"><title>Local preview</title><style>body{font:20px system-ui;background:#e5f4ee;color:#153d39;padding:24px}button{padding:12px}svg{display:block;width:90%;height:120px}</style><h1>${id}</h1><p>Revision ${state.version}</p><button id="counter">Count 0</button><svg><circle id="dot" cy="60" cx="30" r="20" fill="#137c66"/></svg><script>let count=0,ticks=0;document.querySelector('button').onclick=()=>{document.querySelector('button').textContent='Count '+ ++count};function frame(){document.querySelector('circle').setAttribute('cx',30+ticks%160);if(++ticks%10===0)parent.postMessage({type:'html-tabs-ready',id:${JSON.stringify(id)},ticks,count,bridge:typeof window.piDesktop},'*');requestAnimationFrame(frame)}frame();<\/script>`;
    const result = { path, name: id, size: html.length, kind: 'html', text: html, truncated: false };
    return state.delayed ? new Promise(resolve => state.pending.push(() => resolve(result))) : result;
  };
  bridge.openResultFile = async target => state.writes.push({ action: 'open', target });
  bridge.revealResultFile = async target => state.writes.push({ action: 'reveal', target });
  Object.assign(f.snapshot, {
    messages: [{ id: 'html-links', role: 'assistant', order: 0, status: 'done', text: '[Open scene](C:/renderer-review/project/scene.html) · [Second scene](C:/renderer-review/project/second.htm)' }],
    activities: [], runs: [], historyTotal: 1,
  });
}

export default async function htmlTabs(review) {
  await review.reloadWithFixture(`(${installHtmlTabsFixture.toString()})()`);
  await review.viewport(1440, 1000);
  await review.reducedMotion(false);
  await review.click('a[data-result-file$="scene.html"]');
  await review.waitFor('Boolean(document.querySelector(".pd-workbench.is-open [data-tab-kind=html].is-active"))');
  await review.waitFor('window.__htmlTabs.frames["scene.html"]?.ticks >= 10');
  await review.assert('!document.querySelector("dialog.pd-result-file-preview") && window.__htmlTabs.writes.length === 0', 'Clicking HTML opens a rendered workbench tab without a dialog or system launch');
  await review.assert('document.querySelector(".pd-workbench-html iframe").getAttribute("sandbox") === "allow-scripts" && window.__htmlTabs.frames["scene.html"].bridge === "undefined"', 'Preview scripts run in an opaque sandbox without the desktop bridge');
  await review.evaluate('void (window.__firstHtmlFrame = document.querySelector(".pd-workbench-html iframe"))');
  await review.click('a[data-result-file$="scene.html"]');
  await review.assert('document.querySelectorAll("[data-tab-kind=html]").length === 1 && document.querySelector(".pd-workbench-html iframe") === window.__firstHtmlFrame', 'Repeated clicks reuse the same running HTML tab');
  await review.click('a[data-result-file$="second.htm"]');
  await review.waitFor('window.__htmlTabs.frames["second.htm"]?.ticks >= 10');
  await review.assert('document.querySelectorAll("[data-tab-kind=html]").length === 2 && window.__firstHtmlFrame.isConnected && window.__firstHtmlFrame.getClientRects().length === 0', 'Multiple HTML tabs keep independent previews mounted in the background');
  await review.click('[data-tab-kind=html] .pd-workbench-tab-main');
  await review.assert('window.__firstHtmlFrame === document.querySelector(".pd-workbench-html iframe") && window.__firstHtmlFrame.getClientRects().length > 0', 'Returning to the first tab preserves its iframe');
  await review.screenshot('html-tabs-preview');

  await review.evaluate('window.__htmlTabs.fail = true');
  await review.click('.pd-workbench-tab-view:not([hidden]) .pd-workbench-html-toolbar button');
  await review.waitFor('document.querySelector(".pd-workbench-html-state")?.textContent.includes("temporarily unavailable")');
  await review.evaluate('window.__htmlTabs.fail = false; window.__htmlTabs.version++');
  await review.click('.pd-workbench-html-state button');
  await review.waitFor('Boolean(document.querySelector(".pd-workbench-tab-view:not([hidden]) .pd-workbench-html iframe"))');
  await review.assert('window.__firstHtmlFrame !== document.querySelector(".pd-workbench-html iframe")', 'Refresh and retry reread the file and replace only that tab preview');
  await review.click('.pd-workbench-tab-view:not([hidden]) .pd-workbench-html-toolbar button[aria-label="打开所在位置"]');
  await review.assert('window.__htmlTabs.writes.length === 1 && window.__htmlTabs.writes[0].action === "reveal" && window.__htmlTabs.writes[0].target.path.endsWith("scene.html")', 'Reveal uses the resolved file without opening it');
  await review.viewport(680, 900);
  await review.assert('document.querySelector(".pd-workbench").getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth', 'The HTML tab fits the narrow sidebar overlay');
  await review.screenshot('html-tabs-narrow');

  // Exercise the actual user sample without embedding a machine-specific path in source control.
  if (process.env.PI_REVIEW_HTML) {
    const html = await readFile(process.env.PI_REVIEW_HTML, 'utf8') + `<script>let changes=0;new MutationObserver(()=>{if(++changes===10)parent.postMessage({type:'html-tabs-ready',id:'user-sample',ticks:changes},'*')}).observe(document.body,{subtree:true,attributes:true});<\/script>`;
    await review.viewport(1800, 1000);
    await review.evaluate(`window.piDesktop.previewResultFile = async target => ({ path: target.path, name: 'pelican-seaside-ride.html', size: ${html.length}, kind: 'html', text: ${JSON.stringify(html)}, truncated: false })`);
    await review.click('.pd-workbench-tab-view:not([hidden]) .pd-workbench-html-toolbar button');
    await review.waitFor('document.querySelector(".pd-workbench-html-path")?.textContent === "pelican-seaside-ride.html"');
    await review.waitFor('window.__htmlTabs.frames["user-sample"]?.ticks === 10');
    await review.click('.pd-workbench-tabbar-btn[aria-pressed]');
    await review.screenshot('html-tabs-user-sample');
  }
}
