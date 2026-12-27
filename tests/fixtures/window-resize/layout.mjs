// Functional checks alongside scenarios.mjs: breakpoint, pane and reading-state behavior.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../window-resize/layout.mjs
function installLayoutFixture(longConversation) {
  localStorage.removeItem('pi-desktop.workbench-tabs.v1');
  localStorage.removeItem('pi-desktop.workbench-image-width');
  localStorage.setItem('pi-desktop.workbench-open', 'false');
  localStorage.setItem('pi-desktop.workbench-width', '420');
  localStorage.setItem('pi-desktop.sidebar-width', '274');
  const fixture = window.__modelReview;
  const cwd = fixture.snapshot.cwd.replaceAll('\\', '/');
  const canvas = document.createElement('canvas');
  canvas.width = 1200; canvas.height = 900;
  const context = canvas.getContext('2d');
  context.fillStyle = '#335a80'; context.fillRect(0, 0, 1200, 900);
  context.fillStyle = '#ffffff'; context.font = '48px sans-serif'; context.fillText('Resize layout fixture', 80, 100);
  const dataUrl = canvas.toDataURL('image/png');
  window.piDesktop.previewResultFile = async target => target.path.endsWith('.png')
    ? { path: `${cwd}/image.png`, name: 'image.png', kind: 'image', size: 1024, dataUrl }
    : { path: `${cwd}/source.ts`, name: 'source.ts', kind: 'text', size: 30, text: 'export const ready = true;\n', truncated: false };
  const messages = longConversation ? Array.from({ length: 80 }, (_, index) => ({
    id: `layout-${index}`, order: index, role: index % 2 ? 'assistant' : 'user', status: 'done',
    text: `${index % 2 ? '回答' : '问题'} ${index}：${'窗口宽度改变后，正文需要重新换行，同时保留当前阅读位置。'.repeat(index % 2 ? 12 : 2)}`,
  })) : [
    { id: 'layout-question', order: 0, role: 'user', text: '查看文件，并调整窗口宽度。', status: 'done' },
    { id: 'layout-links', order: 1, role: 'assistant', text: `[源文件](${cwd}/source.ts) · [图片](${cwd}/image.png)`, status: 'done' },
  ];
  Object.assign(fixture.snapshot, { messages, activities: [], runs: [], historyTotal: messages.length, status: 'idle', error: null });
}

const pane = '.pd-workbench.is-open';
const paneConsistent = `(() => {
  const panel = document.querySelector('${pane}'), separator = panel?.querySelector('.pd-workbench-resize');
  if (!panel || !separator) return false;
  const bounds = panel.getBoundingClientRect(), width = Number(separator.getAttribute('aria-valuenow'));
  return Math.abs(bounds.width - width) <= 2 && bounds.left >= 0 && bounds.right <= innerWidth + 1 && document.documentElement.scrollWidth <= innerWidth;
})()`;

async function dragPane(review, delta) {
  const point = await review.evaluate(`(() => { const r = document.querySelector('${pane} .pd-workbench-resize').getBoundingClientRect(); return { x:r.x+r.width/2, y:r.y+Math.min(150,r.height/2), width:document.querySelector('${pane}').getBoundingClientRect().width }; })()`);
  await review.mouseDown(point.x, point.y);
  await review.mouseMove(point.x - delta, point.y, 4);
  await review.mouseUp();
  await review.assert(paneConsistent, 'Dragging keeps the pane width and accessible separator value in sync');
  return point.width;
}

export default async function windowResizeLayout(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  await review.reloadWithFixture(`(${installLayoutFixture.toString()})(true)`);
  await review.waitFor('Boolean(document.querySelector("[data-message-id=layout-79]"))');
  for (const width of [1180, 1440]) {
    await review.viewport(width, 1000);
    await review.waitFor('(() => { const t=document.querySelector(".pd-transcript"); return t.scrollHeight-t.scrollTop-t.clientHeight<8; })()');
  }
  await review.record('resize-bottom-follow', '(() => { const t=document.querySelector(".pd-transcript"); return { gap:t.scrollHeight-t.scrollTop-t.clientHeight }; })()');
  await review.evaluate('(() => { const t=document.querySelector(".pd-transcript"); t.scrollTop=t.scrollHeight*.45; t.dispatchEvent(new Event("scroll")); })()');
  await review.evaluate('new Promise(resolve => setTimeout(resolve, 150))');
  await review.evaluate(`(() => {
    const t=document.querySelector('.pd-transcript'), top=t.getBoundingClientRect().top;
    const row=[...t.querySelectorAll('[data-message-id]')].find(e=>e.getBoundingClientRect().top>=top && e.getBoundingClientRect().top<top+250);
    if(!row) throw new Error('No visible reading anchor');
    window.__layoutAnchor={ id:row.dataset.messageId, offset:row.getBoundingClientRect().top-top };
    // The summary releases 300px as the host shrinks by 240px. Even the first
    // resize frame must not measure the virtualized transcript at a smaller width.
    const list = t.querySelector('.pd-message-list');
    window.__listWidths = [list.clientWidth];
    window.__listObserver = new ResizeObserver(() => window.__listWidths.push(list.clientWidth));
    window.__listObserver.observe(list);
  })()`);
  await review.viewport(1200, 1000);
  await review.waitFor('window.__listWidths.at(-1) > window.__listWidths[0]');
  await review.evaluate('window.__listObserver.disconnect()');
  await review.assert('Math.min(...window.__listWidths) >= window.__listWidths[0] - 1', 'Releasing the summary avoids an intermediate narrow frame');
  await review.waitFor(`(() => { const a=window.__layoutAnchor, row=document.querySelector('[data-message-id="'+a.id+'"]'), t=document.querySelector('.pd-transcript'); return !!row && Math.abs(row.getBoundingClientRect().top-t.getBoundingClientRect().top-a.offset)<8 && t.scrollHeight-t.scrollTop-t.clientHeight>200; })()`);
  await review.screenshot('resize-reading-anchor');

  await review.viewport(1440, 1000);
  await review.reloadWithFixture(`(${installLayoutFixture.toString()})(false)`);
  await review.click('[data-message-id=layout-links] a[data-result-file$="/source.ts"]');
  await review.waitFor(`document.querySelector('${pane} .pd-workbench-file-tab:not([hidden])')?.textContent.includes('export const ready')`);
  await review.assert(paneConsistent, 'Ordinary file preview opens with consistent effective width');
  await dragPane(review, 80);
  await review.assert(`Math.abs(document.querySelector('${pane}').getBoundingClientRect().width-500)<2`, 'Ordinary pane drag increases its width by the pointer distance');
  await review.click(`${pane} .pd-workbench-tabbar-actions button[aria-pressed=false]`);
  for (const width of [1280, 1440]) {
    await review.viewport(width, 1000);
    await review.assert(paneConsistent, 'Expanded ordinary pane stays within the available chat space');
  }
  await review.click(`${pane} .pd-workbench-close`);
  await review.waitFor('Boolean(document.querySelector(".pd-workbench:not(.is-open)"))');
  await review.viewport(1280, 1000);
  await review.click('.pd-conversation-tabs-btn');
  await review.waitFor(`Boolean(document.querySelector('${pane}'))`);
  await review.assert(paneConsistent, 'Reopening a mounted hidden pane catches up to the current viewport before display');
  await review.assert(`(() => { const r=document.querySelector('${pane} .pd-workbench-resize'); return Number(r.getAttribute('aria-valuenow'))===636 && Number(r.getAttribute('aria-valuemax'))===636; })()`, 'Expanded pane current and maximum widths use the newly narrowed window after reopening');
  await review.click(`${pane} .pd-workbench-tabbar-actions button[aria-pressed=true]`);
  for (const width of [1101, 1100, 881, 880, 881, 1101]) {
    await review.viewport(width, 1000);
    await review.assert(paneConsistent, `Pane dimensions remain valid at ${width}px`);
    await review.assert(`document.querySelector('.pd-app-shell').classList.contains('is-workbench-overlay') === ${width <= 1100}`, `Workbench overlay breakpoint remains correct at ${width}px`);
    await review.assert(`Boolean(document.querySelector('.pd-sidebar-resize')) === ${width > 880}`, `Sidebar drawer breakpoint remains correct at ${width}px`);
  }
  await review.screenshot('resize-breakpoint-docked');
  await review.viewport(1440, 1000);
  await review.click('[data-message-id=layout-links] a[data-result-file$="/image.png"]');
  await review.waitFor(`document.querySelector('${pane} .pd-workbench-file-tab:not([hidden]) img')?.naturalWidth===1200`);
  await review.assert(paneConsistent, 'Image previews consume the same live width calculation');
  const imageBefore = await dragPane(review, -64);
  await review.assert(`Math.abs(document.querySelector('${pane}').getBoundingClientRect().width-${imageBefore - 64})<2`, 'Image pane drag starts from its current measured width');
  await review.click(`${pane} .pd-workbench-tabbar-actions button[aria-pressed=false]`);
  await review.viewport(1920, 1000);
  await review.assert(paneConsistent, 'Expanded image preview follows a wider window immediately');
  await review.assert(`document.querySelector('${pane}').getBoundingClientRect().width>800`, 'Images preserve their larger width allowance');
  await review.viewport(680, 900);
  await review.assert(paneConsistent, 'Expanded image preview clamps safely in narrow overlay mode');
  await review.screenshot('resize-image-overlay');
}
