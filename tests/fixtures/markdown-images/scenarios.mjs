// Markdown image rendering uses an in-memory file bridge; no real files or remote images load.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../markdown-images/scenarios.mjs
function installMarkdownImagesFixture() {
  const fixture = window.__modelReview;
  const png = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMCKSjpKEgBg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAcenKxApp8SuhsAAAAASUVORK5CYII=";
  const otherPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const state = window.__markdownImages = { calls: [], attempts: {}, png, otherPng, resolveOld: null };
  const image = (path, data = png) => ({ path, name: path.split(/[\\/]/).at(-1), size: 104, kind: 'image', dataUrl: 'data:image/png;base64,' + data });
  window.piDesktop.previewResultFile = async target => {
    state.calls.push(structuredClone(target));
    const attempt = state.attempts[target.path] = (state.attempts[target.path] ?? 0) + 1;
    if (target.path.endsWith('/retry-load.png') && attempt === 1) throw new Error('模拟读取失败');
    if (target.path.endsWith('/retry-decode.png') && attempt === 1) return image(target.path, 'iVBORw0KGgo=');
    if (target.path.endsWith('/old-pending.png')) return new Promise(resolve => { state.resolveOld = () => resolve(image(target.path, otherPng)); });
    return image(target.path);
  };
  const markdown = [
    '本地图片可以直接显示，并点击放大。',
    '![自动化界面效果图](/E:/renderer-review/screenshots/automation-home-wide.png)',
    '![中文空格](</E:/renderer-review/效果 截图.png>)',
    String.raw`![反斜杠](/E:\renderer-review\_draft\chart.png)`,
    '![首次加载失败](/E:/renderer-review/retry-load.png)',
    '![首次解码失败](/E:/renderer-review/retry-decode.png)',
    '![远程图片](https://example.com/external.png)',
    '![脚本](javascript:alert(1))',
    '![网络共享](//server/share/image.png)',
    '![矢量脚本](data:image/svg+xml;base64,PHN2Zz4=)',
  ].join('\n\n');
  state.setMarkdown = text => {
    fixture.snapshot.messages = [
      { id: 'markdown-images-user', runId: 'markdown-images-run', order: 0, role: 'user', text: '给我看一下效果图', status: 'done' },
      { id: 'markdown-images-answer', runId: 'markdown-images-run', order: 1, role: 'assistant', text, status: 'done' },
    ];
    fixture.emitAgent({ ...structuredClone(fixture.snapshot), type: 'ready' });
  };
  Object.assign(fixture.snapshot, {
    status: 'idle', error: null, activities: [], historyTotal: 2,
    runs: [{ id: 'markdown-images-run', startedAt: 1000, finishedAt: 5000, status: 'completed' }],
    messages: [
      { id: 'markdown-images-user', runId: 'markdown-images-run', order: 0, role: 'user', text: '给我看一下效果图', status: 'done' },
      { id: 'markdown-images-answer', runId: 'markdown-images-run', order: 1, role: 'assistant', text: markdown, status: 'done' },
    ],
  });
}

export default async function markdownImagesScenarios(review) {
  const q = JSON.stringify;
  const backslashPath = ['E:', 'renderer-review', '_draft', 'chart.png'].join(String.fromCharCode(92));
  const body = '[data-message-id="markdown-images-answer"] [data-message-body]';
  const image = alt => `${body} .pd-md-image img[alt=${q(alt)}]`;
  const loaded = alt => `(() => { const img=document.querySelector(${q(image(alt))}); return img?.complete && img.naturalWidth > 0; })()`;
  const errorByLabel = label => `[...document.querySelectorAll(${q(body + ' .pd-md-image-error')})].find(node => node.textContent.includes(${q(label)}))`;
  async function retry(label) {
    await review.evaluate(`(() => { const error=${errorByLabel(label)}; if (!error) throw Error('Image error missing'); error.dataset.reviewError=${q(label)}; })()`);
    await review.click(`${body} .pd-md-image-error[data-review-error=${q(label)}] button`);
  }
  await review.waitFor('window.__modelReview?.ready === true');
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  await review.reloadWithFixture(`(${installMarkdownImagesFixture.toString()})();`);
  for (const alt of ['自动化界面效果图', '中文空格', '反斜杠']) await review.waitFor(loaded(alt));
  await review.waitFor(`document.querySelectorAll(${q(body + ' .pd-md-image-error')}).length === 2`);
  await review.assert(`(() => { const state=window.__markdownImages; return state.calls.length===5 && state.calls.every(call => call.cwd===window.__modelReview.snapshot.cwd) && state.calls.some(call=>call.path==='E:/renderer-review/screenshots/automation-home-wide.png') && state.calls.some(call=>call.path==='E:/renderer-review/效果 截图.png') && state.calls.some(call=>call.path===${q(backslashPath)}); })()`, 'Windows Markdown image destinations are decoded and normalized before the file bridge is called');
  await review.assert(`document.querySelector(${q(image('自动化界面效果图'))}).naturalWidth===32 && document.querySelector(${q(image('中文空格'))}).naturalWidth===32`, 'Local PNG payloads decode into visible inline images rather than alt-only fallback text');
  await review.assert(`Boolean(${errorByLabel('首次加载失败')}) && Boolean(${errorByLabel('首次解码失败')}) && [...document.querySelectorAll(${q(body + ' .pd-md-image-error')})].every(node=>node.querySelector('button') && node.textContent.includes('失败'))`, 'Read failures and browser decode failures expose a labeled retry action');
  await review.assert(`document.querySelector(${q(body + ' .pd-md-image-link')})?.getAttribute('href')==='https://example.com/external.png' && !document.querySelector(${q(body + ' img[src^="http"]')}) && !document.querySelector(${q(body + ' img[src^="file:"]')}) && !document.querySelector(${q(body + ' a[href^="javascript:"]')}) && window.__markdownImages.calls.every(call=>!call.path.includes('server/share') && !call.path.includes('javascript:') && !call.path.includes('svg+xml'))`, 'Remote images stay external links and unsafe URI, network-share and SVG sources never reach the file bridge');
  await review.screenshot('markdown-images-inline-and-errors');

  await retry('首次加载失败');
  await review.waitFor(loaded('首次加载失败'));
  await review.assert('window.__markdownImages.attempts["E:/renderer-review/retry-load.png"]===2', 'Retry after a failed file read performs a fresh bridge request');
  await retry('首次解码失败');
  await review.waitFor(loaded('首次解码失败'));
  await review.assert('window.__markdownImages.attempts["E:/renderer-review/retry-decode.png"]===2', 'Retry after browser decoding fails discards the unusable cached payload');
  await review.assert(`!document.querySelector(${q(body + ' .pd-md-image-error')})`, 'Successful retries replace the errors with images');
  await review.screenshot('markdown-images-retry-success');

  await review.click(`${body} .pd-md-image:has(img[alt="自动化界面效果图"])`);
  await review.waitFor('(() => { const img=document.querySelector("dialog.pd-image-preview[open] img"); return img?.complete && img.naturalWidth===32; })()');
  await review.key('+');
  await review.assert('document.querySelector("dialog.pd-image-preview[open] output")?.textContent==="125%"', 'Clicking the rendered Markdown image opens the shared zoom viewer');
  await review.screenshot('markdown-images-zoom-preview');
  await review.key('Escape');
  await review.waitFor('!document.querySelector("dialog.pd-image-preview[open]")');

  // The same message/image positions stay mounted while their Markdown source changes.
  await review.evaluate('window.__markdownImages.setMarkdown("![切换图片](data:image/png;base64,"+window.__markdownImages.png+")")');
  await review.waitFor(loaded('切换图片'));
  await review.evaluate('window.__markdownImages.setMarkdown("![切换图片](data:image/png;base64,"+window.__markdownImages.otherPng+")")');
  await review.waitFor(`document.querySelector(${q(image('切换图片'))})?.getAttribute('src')==='data:image/png;base64,'+window.__markdownImages.otherPng`);
  await review.waitFor(loaded('切换图片'));
  await review.assert(`document.querySelector(${q(image('切换图片'))}).naturalWidth===1`, 'Changing an inline src in place displays the new payload without retaining the previous image');
  await review.evaluate('window.__markdownImages.setMarkdown("![切换图片](/E:/renderer-review/old-pending.png)")');
  await review.waitFor('typeof window.__markdownImages.resolveOld === "function"');
  await review.assert(`!document.querySelector(${q(image('切换图片'))}) && Boolean(document.querySelector(${q(body + ' [role="status"]')}))`, 'Switching from inline to a pending local image removes the stale picture immediately');
  await review.evaluate('window.__markdownImages.setMarkdown("![切换图片](/E:/renderer-review/new-current.png)")');
  await review.waitFor(loaded('切换图片'));
  await review.evaluate('window.__markdownImages.resolveOld()');
  await review.settle();
  await review.assert(`document.querySelector(${q(image('切换图片'))}).getAttribute('src')==='data:image/png;base64,'+window.__markdownImages.png && document.querySelector(${q(image('切换图片'))}).naturalWidth===32`, 'A late response for the old src cannot replace the current local image');
  await review.viewport(480, 760);
  await review.assert(`document.documentElement.scrollWidth<=innerWidth && document.querySelector(${q(image('切换图片'))}).getBoundingClientRect().right<=innerWidth`, 'Inline local images fit in a narrow conversation');
  await review.screenshot('markdown-images-source-update-narrow');
  await review.record('markdown-image-calls', 'window.__markdownImages.calls');

  // The file and both image URLs stay identical while the file's image bytes change.
  await review.viewport(1440, 1000);
  await review.evaluate(`(() => {
    const state = window.__markdownImages;
    const base = 'E:/renderer-review/docs/';
    state.revision = 0;
    state.reads = [];
    window.piDesktop.previewResultFile = async ({ path }) => {
      if (path === base + 'report.md') {
        state.revision++;
        return { kind: 'text', path, name: 'report.md', size: 120, text: '# 项目概览\\n\\n文档中有两处引用了同一张图片。\\n\\n![示意图一](chart.png) ![示意图二](chart.png)' };
      }
      if (path !== base + 'chart.png') throw new Error('Unexpected document image ' + path);
      state.reads.push(state.revision);
      const image = { kind: 'image', path, name: 'chart.png', size: 104, dataUrl: 'data:image/png;base64,' + (state.revision === 3 ? state.png : state.otherPng) };
      if (state.revision === 2) return new Promise(resolve => { state.resolvePending = () => resolve(image); });
      return image;
    };
    state.setMarkdown('[查看项目概览](E:/renderer-review/docs/report.md)');
  })()`);
  const documentImages = `[...document.querySelectorAll('.pd-result-file-preview-markdown .pd-md-image img')]`;
  const pair = width => `${documentImages}.length === 2 && ${documentImages}.every(img => img.complete && img.naturalWidth === ${width})`;
  const refresh = '.pd-result-file-preview-refresh:not(:disabled)';
  await review.click(`${body} .pd-result-file-link[data-result-file="E:/renderer-review/docs/report.md"]`);
  await review.waitFor(pair(1));
  await review.click(refresh);
  await review.waitFor('typeof window.__markdownImages.resolvePending === "function"');
  await review.assert(`${documentImages}.length === 0`, 'Refreshing a document clears same-path thumbnails while replacement bytes are pending');
  await review.click(refresh);
  await review.waitFor(pair(32));
  await review.evaluate('window.__markdownImages.resolvePending()');
  await review.settle();
  await review.assert(`(${pair(32)}) && window.__markdownImages.reads.join(',') === '1,2,3'`, 'Each refresh reads duplicate images once and ignores late data for the previous revision');
  await review.screenshot('markdown-images-document-refresh');
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; };
  const noop = async () => {};
  await markdownImagesScenarios({
    evaluate: async expression => { compile(expression); },
    waitFor: async expression => compile(expression), assert: async expression => compile(expression),
    record: async (_name, expression) => compile(expression), reloadWithFixture: async expression => compile(expression),
    key: noop, reducedMotion: noop, viewport: noop, click: noop, screenshot: noop, settle: noop,
  });
  console.log(`Prepared ${count} Markdown image expressions; no browser launched.`);
}
