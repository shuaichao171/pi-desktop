// Built-renderer image-pane verification with isolated, synthetic image data.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../image-pane/scenarios.mjs
// Repeat with --theme=light for the second palette.
function installImagePaneFixture() {
  localStorage.removeItem('pi-desktop.workbench-tabs.v1');
  localStorage.removeItem('pi-desktop.workbench-image-width');
  localStorage.setItem('pi-desktop.workbench-open', 'false');
  localStorage.setItem('pi-desktop.workbench-width', '420');
  const fixture = window.__modelReview;
  const cwd = fixture.snapshot.cwd.replaceAll('\\', '/');
  const state = window.__imagePaneReview = { calls: [], cwd };
  const png = (width, height, title) => {
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d');
    const gradient = ctx.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, '#224e94'); gradient.addColorStop(1, '#113c44');
    ctx.fillStyle = gradient; ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#fff'; ctx.font = 'bold 56px sans-serif'; ctx.fillText(title, 64, 112);
    ctx.font = '28px sans-serif';
    for (let top = 220, index = 1; top < height; top += 180, index++) {
      ctx.fillStyle = '#ffffff18'; ctx.fillRect(48, top - 48, width - 96, 116);
      ctx.fillStyle = '#fff'; ctx.fillText(`Section ${index}: readable image content`, 72, top + 12);
    }
    return canvas.toDataURL('image/png');
  };
  state.landscape = png(1600, 1000, 'Landscape screenshot · 1600 × 1000');
  state.portrait = png(1000, 3000, 'Long screenshot · 1000 × 3000');
  window.piDesktop.previewResultFile = async target => {
    state.calls.push(structuredClone(target));
    const path = /^[A-Za-z]:[\\/]/.test(target.path) ? target.path : `${cwd}/${target.path}`;
    const name = path.split(/[\\/]/).at(-1);
    if (name.endsWith('.png')) return { path, name, kind: 'image', size: 2048, dataUrl: name === 'portrait.png' ? state.portrait : state.landscape };
    return { path, name, kind: 'text', size: 72, text: 'export const imagePaneReview = "ordinary-file-width";\n', truncated: false };
  };
  Object.assign(fixture.snapshot, {
    status: 'idle', error: null, activities: [], historyTotal: 2,
    runs: [{ id: 'image-pane', startedAt: 1000, finishedAt: 5000, status: 'completed' }],
    messages: [
      { id: 'image-pane-user', runId: 'image-pane', order: 0, role: 'user', text: '图片预览要更宽，长图也要保持可读。', status: 'done' },
      { id: 'image-pane-answer', runId: 'image-pane', order: 1, role: 'assistant', text: `[横向截图](${cwd}/landscape.png) · [长截图](${cwd}/portrait.png) · [源文件](${cwd}/source.ts)`, status: 'done' },
    ],
  });
}

export default async function imagePaneScenarios(review) {
  const pane = '.pd-workbench.is-open';
  const file = `${pane} .pd-workbench-file-tab:not([hidden])`;
  const host = `${file} .pd-result-file-preview-image`;
  const img = `${host} img`;
  const tools = `${file} .pd-result-file-preview-zoom`;
  const link = name => `[data-message-id="image-pane-answer"] a.pd-result-file-link[data-result-file$="/${name}"]`;
  const readyImage = (name, width) => `(() => { const img=document.querySelector(${JSON.stringify(img)}); return img?.complete && img.naturalWidth===${width} && img.alt===${JSON.stringify(name)}; })()`;
  const widthIs = width => `Math.abs(document.querySelector(${JSON.stringify(pane)}).getBoundingClientRect().width - ${width}) <= 2`;
  const toolbar = label => review.clickText(`${tools} button`, label);
  await review.viewport(1440, 1000);
  await review.reducedMotion(true);
  await review.reloadWithFixture(`(${installImagePaneFixture.toString()})()`);
  await review.click(link('landscape.png'));
  await review.waitFor(readyImage('landscape.png', 1600));
  await review.assert(`document.querySelector(${JSON.stringify(pane)}).getBoundingClientRect().width > 600`, 'Image links open a wider preview pane instead of the ordinary 420px sidebar');
  await review.assert(`(() => { const host=document.querySelector(${JSON.stringify(host)}), image=document.querySelector(${JSON.stringify(img)}), h=host.getBoundingClientRect(), i=image.getBoundingClientRect(); return host.classList.contains('is-width') && Math.abs(i.top-h.top-12)<2 && Math.abs(i.width-(host.clientWidth-24))<2; })()`, 'The landscape image fills the pane width and starts at the top padding');
  await review.screenshot('image-pane-landscape');

  await review.viewport(1920, 1080);
  await review.assert(`document.querySelector(${JSON.stringify(pane)}).getBoundingClientRect().width > 900`, 'Wide monitors let image previews grow beyond the ordinary 800px pane limit');
  await review.viewport(1440, 1000);

  const reads = await review.evaluate('window.__imagePaneReview.calls.length');
  await review.click(img);
  await review.waitFor('document.querySelector("dialog.pd-image-preview[open] img")?.naturalWidth === 1600');
  await review.assert(`window.__imagePaneReview.calls.length === ${reads}`, 'Clicking an image opens the larger viewer without reading the file twice');
  await review.screenshot('image-pane-full-view');
  await review.key('Escape');
  await review.waitFor(`!document.querySelector('dialog.pd-image-preview[open]') && document.activeElement === document.querySelector(${JSON.stringify(img)})`);
  await review.assert(`Boolean(document.querySelector(${JSON.stringify(pane)}))`, 'Escape closes only the larger viewer and leaves the file pane open');
  await toolbar('查看大图');
  await review.waitFor('Boolean(document.querySelector("dialog.pd-image-preview[open]"))');
  await review.key('Escape');
  await review.waitFor(`!document.querySelector('dialog.pd-image-preview[open]') && document.activeElement.matches('.pd-result-file-preview-full-image')`);

  await review.click(link('portrait.png'));
  await review.waitFor(readyImage('portrait.png', 1000));
  await review.assert(`(() => { const host=document.querySelector(${JSON.stringify(host)}), image=document.querySelector(${JSON.stringify(img)}); return image.getBoundingClientRect().width>600 && host.scrollHeight>host.clientHeight*2 && Math.abs(image.getBoundingClientRect().top-host.getBoundingClientRect().top-12)<2; })()`, 'Long screenshots preserve readable width and scroll vertically instead of shrinking to the pane height');
  await review.evaluate(`document.querySelector(${JSON.stringify(host)}).scrollTop=420`);
  await review.assert(`document.querySelector(${JSON.stringify(host)}).scrollTop>=400`, 'The long screenshot can be scrolled inside its own viewport');
  await review.screenshot('image-pane-portrait-scroll');
  await toolbar('适应窗口');
  await review.waitFor(`document.querySelector(${JSON.stringify(host)}).classList.contains('is-fit')`);
  await review.assert(`(() => { const host=document.querySelector(${JSON.stringify(host)}), image=document.querySelector(${JSON.stringify(img)}); return image.getBoundingClientRect().height<=host.clientHeight-22; })()`, 'Fit to window remains available for inspecting the entire long image');
  await toolbar('100%');
  await review.assert(`Math.abs(document.querySelector(${JSON.stringify(img)}).getBoundingClientRect().width-1000)<2`, '100% retains native image size');
  await toolbar('适应宽度');
  await review.evaluate(`document.querySelector(${JSON.stringify(host)}).scrollTop=0`);

  await review.evaluate('document.querySelector(".pd-workbench-resize").focus()');
  await review.key('Home');
  for (let index=0; index<10; index++) await review.key('ArrowLeft');
  await review.assert(widthIs(480), 'The image pane still supports keyboard resizing');
  await review.assert('localStorage.getItem("pi-desktop.workbench-image-width")==="480" && localStorage.getItem("pi-desktop.workbench-width")==="420"', 'Image width is saved independently from ordinary tool tabs');
  await review.click(link('source.ts'));
  await review.waitFor(`document.querySelector(${JSON.stringify(file)}).textContent.includes('ordinary-file-width')`);
  await review.assert(widthIs(420), 'Opening a text file restores the ordinary pane width');
  await review.click(link('landscape.png'));
  await review.waitFor(readyImage('landscape.png', 1600));
  await review.assert(widthIs(480), 'Returning to an image restores the user-selected image width');

  // A clean preference state exercises the default overlay at smaller widths.
  await review.viewport(680, 900);
  await review.reloadWithFixture(`(${installImagePaneFixture.toString()})()`);
  await review.click(link('landscape.png'));
  await review.waitFor(readyImage('landscape.png', 1600));
  await review.assert(`(() => { const pane=document.querySelector(${JSON.stringify(pane)}), box=pane.getBoundingClientRect(); return pane.getAttribute('aria-modal')==='true' && box.width>=650 && box.right<=innerWidth && document.documentElement.scrollWidth<=innerWidth; })()`, 'The default image overlay uses the available width at 680px without page overflow');
  await review.screenshot('image-pane-narrow');
  await review.viewport(420, 700);
  await review.assert(`(() => { const pane=document.querySelector(${JSON.stringify(pane)}), box=pane.getBoundingClientRect(), image=document.querySelector(${JSON.stringify(img)}).getBoundingClientRect(); return box.width>=390 && box.right<=innerWidth && box.left>=0 && image.width>350 && document.documentElement.scrollWidth<=innerWidth; })()`, 'The image remains wide and usable in a 420px window');
  await review.screenshot('image-pane-mobile');
}
