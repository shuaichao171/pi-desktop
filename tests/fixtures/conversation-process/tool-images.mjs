// Visual verification: a finished tool exposes a right-side thumbnail without
// opening its detail; only the viewer requests originals, while virtual rows
// reuse a bounded session thumbnail cache.
// Run after build: node tests/fixtures/model-settings/run.mjs --run --scenario=../conversation-process/tool-images.mjs
// Repeat with --theme=light to verify both palettes.
export default async function toolResultImageScenarios(review) {
  const turn = '.pd-conversation-turn[data-run-id="verify"]';
  const card = `${turn} .pd-activity-item`;
  const head = `${card} .pd-activity-head`;
  const thumb = `${card} .pd-activity-image-preview`;
  const ensureProcessOpen = async () => {
    await review.waitFor(`Boolean(document.querySelector('${turn} .pd-turn-summary'))`);
    if (await review.evaluate(`document.querySelector('${turn} .pd-turn-summary').getAttribute('aria-expanded') !== 'true'`)) await review.click(`${turn} .pd-turn-summary`);
    await review.waitFor(`document.querySelector('${turn} .pd-turn-summary')?.getAttribute('aria-expanded') === 'true'`);
  };
  const readyImage = (selector, width = 256) => `(() => { const image=document.querySelector(${JSON.stringify(selector)}); return image?.complete && image.naturalWidth === ${width}; })()`;
  await review.waitFor('window.__modelReview?.ready === true');
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  await review.evaluate(`(() => {
    const fixture = window.__modelReview;
    const state = window.__toolImageReview = { path: fixture.snapshot.sessionPath, calls: [], attempts: 0, thumbnailAttempts: 0, pending: null, failFirst: true };
    // Synthetic PNGs make stale-scope and image-navigation assertions observable.
    state.png = (label, color, width=1280) => {
      const canvas=document.createElement('canvas'); canvas.width=width; canvas.height=width*5/8;
      const ctx=canvas.getContext('2d'); ctx.fillStyle=color; ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.fillStyle='#fff'; ctx.font=(width/14)+'px sans-serif'; ctx.fillText(label,width/16,canvas.height/2);
      return canvas.toDataURL('image/png').split(',')[1];
    };
    state.first=state.png('Screenshot preview','#2455a4');
    state.second=state.png('Second image','#287b56');
    state.firstThumbnail=state.png('Preview','#2455a4',256);
    state.secondThumbnail=state.png('Second','#287b56',256);
    state.stale=state.png('Old session','#aa4129',256);
    state.attachment=(data,name='screenshot.png') => ({ kind:'image', name, mimeType:'image/png', data });
    window.piDesktop.getToolResultThumbnail=async (sessionPath,toolCallId,index) => {
      state.calls.push({kind:'thumbnail',sessionPath,toolCallId,index});
      if (toolCallId==='scope-image' && sessionPath===state.path) return new Promise(resolve => { state.pending=() => resolve(state.attachment(state.stale)); });
      if (toolCallId==='scope-image') return state.attachment(state.secondThumbnail);
      if (toolCallId==='running-image' && state.reusedThumbnail) return state.attachment(state.reusedThumbnail);
      if (toolCallId==='failed-first-image' && state.failFirst) throw new Error('fixture first thumbnail unavailable');
      if (toolCallId==='view-image' && index===1 && ++state.thumbnailAttempts === 1) throw new Error('fixture thumbnail unavailable');
      return state.attachment(index===1 ? state.secondThumbnail : state.firstThumbnail);
    };
    window.piDesktop.getToolResultImage=async (sessionPath,toolCallId,index) => {
      state.calls.push({kind:'original',sessionPath,toolCallId,index});
      if (toolCallId==='failed-first-image' && state.failFirst) throw new Error('fixture first image unavailable');
      if (toolCallId==='view-image' && index===1 && ++state.attempts === 1) throw new Error('fixture image unavailable');
      return state.attachment(index===1 ? state.second : state.first);
    };
    const now=Date.now();
    state.base={ id:'view-image',runId:'verify',order:1,tool:'read',title:'read(out/review/pi-todo-above-editor.png)',status:'done',
      detail:'Read image file [image/png]',files:['out/review/pi-todo-above-editor.png'],
      images:[{mimeType:'image/png',approxBytes:2048},{mimeType:'image/png',approxBytes:2048}],startedAt:now-8000,endedAt:now-7000 };
    state.publish=(activity={},identity={}) => {
      const messages=[{id:'verify-user',runId:'verify',order:0,role:'user',text:'查看截图，点击缩略图查看大图。',status:'done'},
        {id:'verify-final',runId:'verify',order:4,role:'assistant',text:'图片已读取。',status:'done'}];
      const runs=[{id:'verify',startedAt:now-9000,finishedAt:now-1000,status:'completed'}];
      Object.assign(fixture.snapshot,{sessionId:state.path,sessionPath:state.path,messages,activities:[{...state.base,...activity}],runs,historyTotal:3,status:'idle',error:null},identity);
      fixture.emitAgent({...structuredClone(fixture.snapshot),type:'ready'});
      fixture.emitAgent({type:'status',status:'idle'});
    };
    state.publish();
  })()`);
  await ensureProcessOpen();
  await review.waitFor(readyImage(`${thumb} img`));
  await review.assert(`(() => { const calls=window.__toolImageReview.calls; const button=document.querySelector('${thumb}'); return document.querySelector('${head}').getAttribute('aria-expanded') === 'false' && calls.length === 1 && calls[0].kind === 'thumbnail' && calls[0].index === 0 && button.querySelector('.pd-activity-image-count')?.textContent === '+1' && button.previousElementSibling.matches('.pd-activity-head'); })()`, 'A collapsed tool loads only a bounded thumbnail, without requesting original bytes');
  await review.screenshot('tool-images-collapsed-preview');

  await review.evaluate(`(() => { const f=window.__modelReview; window.__toolImageReview.originalButton=document.querySelector('${thumb}'); f.snapshot.activities=[]; f.emitAgent({...structuredClone(f.snapshot),type:'ready'}); })()`);
  await review.waitFor(`!document.querySelector('${thumb}')`);
  await review.evaluate('window.__toolImageReview.publish()');
  await ensureProcessOpen();
  await review.waitFor(readyImage(`${thumb} img`));
  await review.assert(`document.querySelector('${thumb}') !== window.__toolImageReview.originalButton && window.__toolImageReview.calls.length === 1`, 'Recreating an unmounted row in the same session reuses its thumbnail without another request');

  await review.click(thumb);
  await review.waitFor(readyImage('dialog[open] img', 1280));
  await review.assert(`document.querySelector('${head}').getAttribute('aria-expanded') === 'false' && window.__toolImageReview.calls.length === 2 && window.__toolImageReview.calls[1].kind === 'original' && document.querySelector('${thumb} img').naturalWidth === 256`, 'Clicking the thumbnail requests the original only for the viewer and keeps the list image small');
  await review.screenshot('tool-images-preview-dialog');
  await review.key('Escape');
  await review.waitFor(`!document.querySelector('dialog[open]') && document.activeElement === document.querySelector('${thumb}')`);

  await review.click(head);
  await review.waitFor(`document.querySelector('${card} .pd-activity-image-note.is-error') !== null`);
  await review.assert(`window.__toolImageReview.calls.length === 3 && window.__toolImageReview.calls.filter(call=>call.kind==='original').length === 1 && document.querySelectorAll('${card} .pd-activity-image').length === 2`, 'Expanding requests only the remaining thumbnail and retains its failure note');
  await review.screenshot('tool-images-expanded-strip');
  await review.click(head);
  await review.click(thumb);
  await review.waitFor(readyImage('dialog[open] img', 1280));
  await review.key('ArrowRight');
  await review.waitFor(`Boolean(document.querySelector('dialog[open] [role="alert"] button'))`);
  await review.click('dialog[open] [role="alert"] button');
  await review.waitFor(`document.querySelector('dialog[open] img')?.src === 'data:image/png;base64,' + window.__toolImageReview.second`);
  await review.assert(`document.querySelector('dialog[open] header span')?.textContent === '2 / 2' && window.__toolImageReview.attempts === 2`, 'Gallery navigation retries a failed original and shows the second picture');
  await review.key('ArrowLeft');
  await review.waitFor(`document.querySelector('dialog[open] img')?.src === 'data:image/png;base64,' + window.__toolImageReview.first`);
  await review.assert(`window.__toolImageReview.calls.filter(call => call.index === 0 && call.kind === 'original').length === 3 && window.__toolImageReview.calls.filter(call => call.index === 0 && call.kind === 'thumbnail').length === 1`, 'Previous-image navigation reads its original on demand without refetching the cached thumbnail');
  await review.key('Escape');
  await review.waitFor(`!document.querySelector('dialog[open]') && document.activeElement === document.querySelector('${thumb}')`);

  await review.viewport(420, 700);
  await review.assert(`(() => { const button=document.querySelector('${thumb}'), box=button.getBoundingClientRect(); return box.width>=40 && box.height>=32 && box.left>=0 && box.right<=innerWidth && document.documentElement.scrollWidth<=innerWidth; })()`, 'The right-side preview remains clickable without horizontal overflow in a narrow window');
  await review.screenshot('tool-images-narrow-preview');
  await review.viewport(1440, 1000);

  await review.evaluate(`window.__toolImageReview.publish({id:'failed-first-image',images:[{mimeType:'image/png',approxBytes:2048}]})`);
  await ensureProcessOpen();
  await review.waitFor(`document.querySelector('${thumb}')?.classList.contains('is-error')`);
  await review.click(thumb);
  await review.waitFor(`Boolean(document.querySelector('dialog[open] [role="alert"] button'))`);
  await review.evaluate('window.__toolImageReview.failFirst=false');
  await review.click('dialog[open] [role="alert"] button');
  await review.waitFor(readyImage('dialog[open] img', 1280));
  await review.key('Escape');
  await review.waitFor(readyImage(`${thumb} img`));
  await review.assert(`!document.querySelector('${thumb}').classList.contains('is-error') && window.__toolImageReview.calls.filter(call=>call.toolCallId==='failed-first-image' && call.kind==='thumbnail').length===2 && window.__toolImageReview.calls.filter(call=>call.toolCallId==='failed-first-image' && call.kind==='original').length===2 && document.querySelector('${thumb} img').src === 'data:image/png;base64,' + window.__toolImageReview.firstThumbnail`, 'A successful viewer retry repairs the failed thumbnail with a separate bounded thumbnail request');

  await review.evaluate(`window.__toolImageReview.publish({id:'running-image',status:'running',endedAt:null,images:[{mimeType:'image/png',approxBytes:2048}]})`);
  await ensureProcessOpen();
  await review.settle();
  await review.assert(`document.querySelector('${thumb}')?.disabled && !window.__toolImageReview.calls.some(call => call.toolCallId==='running-image')`, 'Partial tool output does not request image bytes before the tool finishes');
  await review.evaluate(`(() => { const f=window.__modelReview; const activity={...f.snapshot.activities[0],status:'done',endedAt:Date.now()}; f.snapshot.activities=[activity]; f.emitAgent({type:'tool',activity}); })()`);
  await review.waitFor(readyImage(`${thumb} img`));
  await review.assert(`window.__toolImageReview.calls.filter(call => call.toolCallId==='running-image').length===1 && window.__toolImageReview.calls.find(call => call.toolCallId==='running-image').kind==='thumbnail' && !document.querySelector('${thumb}').disabled`, 'The settled tool then loads only its thumbnail');

  await review.evaluate(`(() => {
    const s=window.__toolImageReview, f=window.__modelReview;
    s.reusedThumbnail=s.secondThumbnail;
    const activity={...f.snapshot.activities[0],order:2};
    f.snapshot.activities=[activity]; f.emitAgent({type:'tool',activity});
  })()`);
  await review.waitFor(`document.querySelector('${thumb} img')?.src === 'data:image/png;base64,' + window.__toolImageReview.secondThumbnail`);
  await review.assert(`window.__toolImageReview.calls.filter(call => call.toolCallId==='running-image' && call.kind==='thumbnail').length===2`, 'A new call reusing the same id requests its own thumbnail even when both completed in the same millisecond');

  await review.evaluate(`window.__toolImageReview.publish({id:'scope-image',images:[{mimeType:'image/png',approxBytes:2048}]})`);
  await ensureProcessOpen();
  await review.waitFor(`typeof window.__toolImageReview.pending === 'function'`);
  await review.evaluate(`(() => { const s=window.__toolImageReview; s.publish({id:'scope-image',images:[{mimeType:'image/png',approxBytes:2048}]},{sessionId:'replacement-session',sessionPath:s.path+'.replacement'}); })()`);
  await ensureProcessOpen();
  await review.waitFor(`document.querySelector('${thumb} img')?.src === 'data:image/png;base64,' + window.__toolImageReview.secondThumbnail`);
  await review.evaluate('window.__toolImageReview.pending()');
  await review.settle();
  await review.assert(`document.querySelector('${thumb} img')?.src === 'data:image/png;base64,' + window.__toolImageReview.secondThumbnail`, 'A late result from the previous session cannot overwrite the current preview');
}
