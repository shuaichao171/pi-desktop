// Real renderer coverage for the rail's changelog, download, and restart actions.
// Run after build: node tests/fixtures/model-settings/run.mjs --run --scenario=activity-update-scenarios.mjs
// Repeat with --theme=light to inspect both palettes. Every updater call is mocked.
export default async function activityUpdateScenarios(review) {
  const button = '.pd-activity-update';
  const panel = '.pd-update-hover';
  const notes = '.pd-update-release-notes';
  const state = 'window.__activityUpdateReview';
  const release = {
    phase: 'available', currentVersion: '0.5.20', availableVersion: '0.5.21', releaseDate: '2026-12-01T06:00:00Z',
    releaseNotes: '## 更顺畅的工作流\n\n- **直接下载更新**，不中断正在进行的对话。\n- 修复远程连接传输大型会话时的超时。\n- 改进 `Codex` 子任务停止与进度显示。\n\n### 细节打磨\n\n优化窗口布局与键盘操作体验。',
  };
  const emit = async (next) => {
    await review.evaluate(`${state}.setState(${JSON.stringify(next)})`);
    await review.settle();
  };
  const hover = async (selector = button) => {
    const point = await review.evaluate(`(() => { const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
    await review.mouseMove(point.x, point.y);
  };
  const open = async () => {
    await review.mouseMove(5, 5);
    await hover();
    await review.waitFor(`(() => { const p=document.querySelector('${panel}'); return Boolean(p) && getComputedStyle(p).visibility === 'visible'; })()`);
  };
  const contained = () => review.assert(`(() => { const p=document.querySelector('${panel}').getBoundingClientRect(); const b=document.querySelector('${button}').getBoundingClientRect(); return p.left>=b.right && p.right<=innerWidth-7 && p.top>=7 && p.bottom<=innerHeight-7 && document.documentElement.scrollWidth<=innerWidth; })()`, 'The changelog stays beside the rail and within the viewport');

  await review.waitFor('window.__modelReview?.ready === true && Boolean(document.querySelector(".pd-activity-bar"))');
  await review.reducedMotion(true);
  await review.evaluate(`(() => {
    const fixture=window.__modelReview;
    const s={current:{phase:'idle',currentVersion:'0.5.20'},downloads:0,installs:0,checks:0,pendingDownload:null,pendingInstall:null};
    s.setState=next=>{s.current={currentVersion:'0.5.20',...next};fixture.emit('onUpdateStateChanged',s.current);};
    s.finishDownload=()=>{if(!s.pendingDownload)throw new Error('No pending download');const pending=s.pendingDownload;s.pendingDownload=null;s.setState({...s.current,phase:'ready',progressPercent:100});pending.resolve();};
    s.failDownload=message=>{if(!s.pendingDownload)throw new Error('No pending download');const pending=s.pendingDownload;s.pendingDownload=null;s.setState({...s.current,phase:'error',error:message});pending.reject(new Error(message));};
    window.piDesktop.getUpdateState=async()=>structuredClone(s.current);
    window.piDesktop.checkForUpdates=async()=>{s.checks++;throw new Error('The rail must download directly');};
    window.piDesktop.downloadUpdate=async()=>{
      s.downloads++;if(s.pendingDownload)throw new Error('Duplicate download');
      s.setState({...s.current,phase:'downloading',progressPercent:0,error:undefined,installRequested:false});
      return new Promise((resolve,reject)=>{s.pendingDownload={resolve,reject};});
    };
    window.piDesktop.installUpdate=async()=>{
      s.installs++;if(s.current.phase!=='ready')throw new Error('Only ready releases may restart from the rail');
      s.setState({...s.current,phase:'installing',installRequested:true});
      return new Promise(resolve=>{s.pendingInstall=resolve;});
    };
    window.__activityUpdateReview=s;s.setState(s.current);
  })()`);
  await review.assert(`!document.querySelector('${button}')`, 'The rail hides updates until a newer release is known');
  await emit(release);
  await review.waitFor(`Boolean(document.querySelector('${button}'))`);
  await review.assert(`(() => { const u=document.querySelector('${button}').getBoundingClientRect(); const s=document.querySelector('.pd-activity-bar .pd-settings-entry').getBoundingClientRect(); return u.bottom<=s.top+1 && Math.abs(u.left-s.left)<1; })()`, 'The update action stays directly above settings');
  await open();
  await review.assert(`document.querySelector('${panel}').textContent.includes('0.5.21') && document.querySelector('${panel}').textContent.includes('2026') && document.querySelector('${notes} strong')?.textContent==='直接下载更新' && Boolean(document.querySelector('${notes} li'))`, 'Hover shows version, release date, and formatted release notes');
  await contained();
  await review.screenshot('activity-update-available');
  await hover(panel);
  await review.assert(`Boolean(document.querySelector('${panel}'))`, 'The changelog remains open when the pointer enters it');
  await review.key('Escape');
  await review.waitFor(`!document.querySelector('${panel}')`);

  // Start with a real key event so focus-visible opens the same hint for keyboard users.
  await review.evaluate("document.querySelector('.pd-activity-bar .pd-settings-entry').focus()");
  await review.key('Tab', { shift: true });
  await review.waitFor(`document.activeElement===document.querySelector('${button}') && Boolean(document.querySelector('${panel}'))`);
  await review.key('Escape');
  await review.click(button);
  await review.waitFor(`${state}.downloads===1 && Boolean(${state}.pendingDownload)`);
  await review.assert(`${state}.installs===0 && ${state}.checks===0 && !document.querySelector('.pd-settings-dialog')`, 'Click starts a download directly without opening settings or requesting installation');
  await review.assert(`!document.querySelector('.pd-update-notice')`, 'Starting a download does not show a floating notice');
  await review.mouseMove(5, 5);
  await review.fill('.pd-composer-shell textarea', '下载时继续对话');
  await emit({ ...release, phase: 'downloading', progressPercent: 42.4, installRequested: false });
  await review.waitFor(`document.querySelector('.pd-update-percent')?.textContent.includes('42')`);
  await review.assert(`(() => { const input=document.querySelector('.pd-composer-shell textarea'); return !document.querySelector('.pd-update-notice') && document.activeElement===input && input.value==='下载时继续对话'; })()`, 'Download progress leaves the composer focused and its draft intact without a floating notice');
  await review.screenshot('activity-update-unobtrusive-download');
  await review.fill('.pd-composer-shell textarea', '');
  await review.assert(`document.querySelector('${button}').getAttribute('aria-disabled')==='true' && Boolean(document.querySelector('.pd-update-progress'))`, 'Downloading shows its progress ring and disables repeated actions without losing hover access');
  await review.click(button);
  await review.assert(`${state}.downloads===1 && ${state}.installs===0`, 'A second click during download does not create another request');
  await open();
  await review.screenshot('activity-update-downloading');

  await review.evaluate(`${state}.failDownload('模拟网络中断，请重试')`);
  await review.waitFor(`document.querySelector('${button}').getAttribute('aria-disabled')!=='true'`);
  await open();
  await review.assert(`document.querySelector('${panel}').textContent.includes('模拟网络中断')`, 'The hover panel explains a failed download');
  await review.screenshot('activity-update-error');
  await review.click(button);
  await review.waitFor(`${state}.downloads===2 && Boolean(${state}.pendingDownload)`);
  await review.evaluate(`${state}.finishDownload()`);
  await review.waitFor(`document.querySelector('${button}').getAttribute('aria-disabled')!=='true'`);
  await review.assert(`${state}.installs===0 && ${state}.current.phase==='ready'`, 'A completed download stays ready without automatically restarting');
  await review.assert(`Boolean(document.querySelector('.pd-update-notice-primary'))`, 'The completed download still offers installation');
  await open();
  await review.screenshot('activity-update-ready');
  await review.click(button);
  await review.waitFor(`${state}.installs===1 && ${state}.current.phase==='installing'`);
  await review.click(button);
  await review.assert(`${state}.installs===1 && ${state}.downloads===2 && ${state}.checks===0`, 'The ready action installs once and never downloads or checks again');
  await review.evaluate(`${state}.pendingInstall(); ${state}.pendingInstall=null`);
  await emit({ phase: 'up-to-date', currentVersion: '0.5.21' });
  await review.waitFor(`!document.querySelector('${button}')`);

  await emit({ ...release, releaseNotes: undefined, releaseDate: undefined });
  await open();
  await review.assert(`document.querySelector('${panel}').textContent.includes('暂未获取到更新日志') && !document.querySelector('${panel}').textContent.includes('Invalid Date')`, 'Missing release notes have a readable fallback');
  await review.screenshot('activity-update-no-notes');
  const longNotes = '## 更新记录\n\n' + Array.from({ length: 35 }, (_, index) => `- 第 ${index + 1} 项改进：优化会话体验与跨设备连接稳定性。`).join('\n');
  await emit({ ...release, releaseNotes: longNotes });
  await open();
  await review.assert(`(() => { const n=document.querySelector('${notes}'); return n.scrollHeight>n.clientHeight && n.clientHeight>60; })()`, 'Long release notes scroll within a bounded panel');
  const scrollPoint = await review.evaluate(`(() => { const r=document.querySelector('${notes}').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
  await review.wheel(scrollPoint.x, scrollPoint.y, 500);
  await review.waitFor(`document.querySelector('${notes}').scrollTop>0`);
  await contained();
  await review.screenshot('activity-update-long-notes');
  await review.viewport(420, 520);
  await open();
  await contained();
  await review.screenshot('activity-update-small-window');
  await review.key('Escape');
  await review.waitFor(`!document.querySelector('${panel}')`);
  await review.record('activity-update-calls', `({downloads:${state}.downloads,installs:${state}.installs,checks:${state}.checks})`);
}

if (process.argv[1]?.endsWith('activity-update-scenarios.mjs') && process.argv.includes('--check')) {
  let count=0;
  const compile=expression=>{new Function(expression);count++;};
  await activityUpdateScenarios({
    evaluate:async expression=>{compile(expression);return {x:0,y:0};},
    waitFor:async expression=>compile(expression),assert:async expression=>compile(expression),
    record:async(_name,expression)=>compile(expression),
    click:async()=>{},fill:async()=>{},key:async()=>{},mouseMove:async()=>{},wheel:async()=>{},viewport:async()=>{},reducedMotion:async()=>{},screenshot:async()=>{},settle:async()=>{},
  });
  console.log(`Prepared ${count} rail update expressions: syntax valid; no browser launched.`);
}
