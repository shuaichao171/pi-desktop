// Prepare: node tests/fixtures/ui-improvements/native-subagents.mjs --check
// Run after build: node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-improvements/native-subagents.mjs
// Native Codex bridge fixtures only; no model, plugin or user session is involved.
function installNativeSubagents() {
  const f = window.__modelReview, bridge = window.piDesktop, now = Date.now();
  const native = window.__nativeFleet = { calls: [], delayed: new Set(), pending: [], last: null, stopPending: null };
  const agent = {
    id: 'codex', kind: 'acp', displayName: 'Codex', accentColor: '#10A37F',
    capabilities: { streamsThinking: true, interrupt: true, steer: true, thinkingLevels: false, slashCommands: true, extensions: false, images: true, session: { branch: false, fork: false, editUserMessage: false, rewind: false } },
    models: [{ id: 'review-model', name: 'Review model' }], currentModelId: 'review-model', options: [],
  };
  Object.assign(f.agents.find(item => item.id === 'codex'), { readiness: 'ready', version: 'review', message: undefined });
  Object.assign(f.snapshot, {
    agent, model: 'review-model', modelName: 'Review model', modelProvider: 'acp:codex', thinkingLevel: 'off', availableThinkingLevels: ['off'],
    messages: [
      { id: 'native-prompt', order: 0, role: 'user', text: '让子代理检查接口、状态和界面，并能查看各自的对话。', status: 'done' },
      { id: 'native-reply', order: 1, role: 'assistant', text: '子代理正在分别检查数据接入与界面交互。', status: 'done' },
    ],
    activities: [
      { id: 'native-delegate', order: 2, tool: 'subagent', title: 'capture', status: 'done', startedAt: now - 40000, endedAt: now - 39000, subagent: { agent: 'capture', task: '记录子代理事件', runId: 'native-a', async: true } },
      { id: 'native-unmatched', order: 3, tool: 'subagent', title: 'untracked', status: 'running', startedAt: now - 30000, subagent: { agent: 'untracked', task: '未匹配的历史任务', runId: 'missing-id', async: true } },
    ],
    historyTotal: 2, status: 'busy',
    subagentFleet: { source: 'codex', generatedAt: now, omittedRuns: 0, omittedChildren: 0, runs: [
      { id: 'native-a', kind: 'subagent', label: 'capture', task: '记录子代理事件并核对父子关系', model: 'review-model-a', state: 'running', canCancel: true, startedAt: now - 40000, activity: { turnCount: 2, toolCount: 3, currentTool: 'read' }, children: [
        { id: 'native-child', kind: 'subagent', label: 'nested-checker', task: '检查嵌套子线程的独立取消', model: 'review-model-child', state: 'running', canCancel: true, startedAt: now - 10000 },
      ] },
      { id: 'native-b', kind: 'subagent', label: 'reviewer', task: '复核界面和历史记录', model: 'review-model-b', state: 'complete', canCancel: false, startedAt: now - 60000, endedAt: now - 5000 },
      { id: 'native-passive', kind: 'subagent', label: 'observer', task: '只读观察任务', state: 'running', canCancel: false, startedAt: now - 20000 },
    ] },
  });
  // These controls are supplied by the native adapter, with no Pi extension commands.
  bridge.listSlashCommands = async () => ['subagents-inspect-rpc', 'subagents-stop'].map(name => ({ name, description: name, source: 'agent' }));
  native.reply = (entry, extra = {}) => {
    const id = entry.childId ?? entry.asyncId;
    f.emitAgent({ type: 'subagent-inspect', reply: {
      requestId: entry.requestId, asyncId: entry.asyncId, childId: entry.childId, label: id,
      task: `任务 ${id}`, messages: [{ role: 'user', text: `请处理 ${id}。` }, { role: 'assistant', text: `**${id}** 的对话记录。` }],
      finalOutput: id === 'native-b' ? '历史审查完成。' : undefined,
      ...(native.richActive && id === 'native-a' ? { task: native.richTask, model: 'review-model-a', effort: 'ultra', messages: structuredClone(native.rich), finalOutput: native.richFinal } : {}),
      ...extra,
    } });
  };
  native.flush = id => {
    const index = native.pending.findIndex(entry => (entry.childId ?? entry.asyncId) === id);
    if (index < 0) throw new Error(`Missing deferred inspect: ${id}`);
    const [entry] = native.pending.splice(index, 1);
    native.reply(entry); entry.resolve();
  };
  native.publishFleet = () => f.emitAgent({ type: 'subagent-fleet', fleet: structuredClone(f.snapshot.subagentFleet), sessionPath: f.snapshot.sessionPath });
  bridge.executeSlashCommand = request => {
    native.calls.push(structuredClone(request));
    if (request.name === 'subagents-stop') return new Promise(resolve => { native.stopPending = resolve; });
    if (request.name !== 'subagents-inspect-rpc') throw new Error('Unexpected native command');
    const [requestId, asyncId, rawChildId] = request.args.split(' ');
    const entry = { requestId, asyncId, childId: rawChildId === '--lines' ? undefined : rawChildId };
    native.last = entry;
    if (native.delayed.has(entry.childId ?? entry.asyncId)) return new Promise(resolve => native.pending.push({ ...entry, resolve }));
    native.reply(entry);
    return Promise.resolve();
  };
}

export default async function nativeSubagentScenarios(review) {
  await review.reloadWithFixture(`(${installNativeSubagents.toString()})()`);
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  await review.waitFor('Boolean(document.querySelector("[data-subagent-disclosure]"))');
  await review.assert('!document.querySelector(".pd-fleet-card") && document.querySelector("[data-subagent-run=native-a]")?.dataset.subagentState === "running"', 'Native dispatch completion never creates a composer box or marks its live child complete');
  await review.click('[data-subagent-run=missing-id] [data-subagent-disclosure]');
  await review.assert('!document.querySelector(".pd-fleet-sidepanel[aria-hidden=false]") && document.querySelector("[data-subagent-run=missing-id] [data-subagent-disclosure]")?.getAttribute("aria-expanded") === "true" && !document.querySelector("[data-subagent-run=missing-id] .pd-subagent-agent-link")', 'An unknown run ID exposes its local details without linking to an unrelated agent');
  await review.click('[data-subagent-run=native-a] [data-subagent-disclosure]');
  await review.assert('!document.querySelector(".pd-fleet-sidepanel[aria-hidden=false]") && document.querySelector("[data-subagent-run=native-a] [data-subagent-disclosure]").getAttribute("aria-expanded") === "true"', 'The compact native line expands its activity before opening a side pane');
  await review.click('[data-subagent-run=native-a] .pd-subagent-agent-link');
  await review.waitFor('document.querySelector(".pd-fleet-detail-heading h4")?.textContent === "capture"');
  await review.assert('window.__nativeFleet.calls.at(-1).args.includes(" native-a --lines 60") && document.querySelector(".pd-fleet-detail-meta").textContent.includes("review-model-a")', 'The native delegation row opens its exact child thread and uses model metadata from the fleet');
  await review.assert('!document.querySelector(".pd-subagent-item button button") && document.querySelector(".pd-subagent-agent-link")?.tagName === "BUTTON"', 'The side-panel entry and inline disclosure are separate keyboard-accessible buttons');
  await review.assert('[...document.querySelectorAll(".pd-fleet-detail-actions button")].map(x=>x.textContent.trim()).join("|") === "停止"', 'Native agents offer supported cancellation without inventing Pi steering commands');
  await review.screenshot('native-subagents-detail');

  // Structured child records keep tools and image payloads in their own thread.
  // The raster fixtures are drawn locally; no image or model service is involved.
  await review.evaluate(`(() => {
    const native=window.__nativeFleet;
    const image=(name, accent, variant) => {
      const canvas=document.createElement('canvas'); canvas.width=160; canvas.height=120;
      const ctx=canvas.getContext('2d'); ctx.fillStyle='#202326';ctx.fillRect(0,0,160,120);
      ctx.fillStyle=accent;ctx.beginPath();ctx.ellipse(80,62,45,48,0,0,Math.PI*2);ctx.fill();
      ctx.fillStyle='#f3f1e7';ctx.beginPath();ctx.ellipse(80,68,34,36,0,0,Math.PI*2);ctx.fill();
      ctx.fillStyle='#202326';ctx.fillRect(60,56,7,10);ctx.fillRect(94,56,7,10);
      ctx.strokeStyle=accent;ctx.lineWidth=4;ctx.beginPath();ctx.moveTo(64,variant?83:86);ctx.lineTo(96,variant?86:83);ctx.stroke();
      return {name,mimeType:'image/png',data:canvas.toDataURL('image/png').split(',')[1]};
    };
    native.richTask='检查头部纹理的耳朵、下颌和眼区。';
    native.richFinal='检查结果：模板和边缘位置已核对。';
    native.rich=[
      {id:'rich-user',role:'user',text:native.richTask},
      {id:'rich-read',role:'tool',text:'读取模板文件',tool:{name:'read',title:'读取模板文件',status:'done',files:['src/template.ts'],output:'export const template = "head";'}},
      {id:'rich-command',role:'tool',text:'只读测量耳、下颌与原生眼区',tool:{name:'bash',title:'只读测量耳、下颌与原生眼区',status:'running',command:'node scripts/measure-head.mjs',output:'当前输出 1'}},
      {id:'rich-single',role:'tool',text:'',tool:{name:'read',title:'查看头部图像',status:'done',files:['assets/head.png']},images:[image('head.png','#e7b44d',false)]},
      {id:'rich-thinking',role:'thinking',text:'正在比较耳部边缘和下颌位置。'},
      {id:'rich-pair',role:'tool',text:'',tool:{name:'read',title:'查看眼区图像',status:'done'},images:[image('eyes-left.png','#79c4b4',false),image('eyes-right.png','#a591df',true)]},
      {id:'rich-error',role:'tool',text:'检查备用图像',tool:{name:'bash',title:'检查备用图像',status:'error',command:'node scripts/check-image.mjs',output:'备用图像不存在：fixtures/missing.png'}},
      {id:'rich-final',role:'assistant',text:native.richFinal},
    ];
    native.richActive=true;
    native.publishRich=()=>native.reply(native.last);
    native.publishRich();
  })()`);
  const richRow = id => `[data-subagent-message-id="rich-${id}"]`;
  const richTool = id => `${richRow(id)} .pd-fleet-tool-toggle`;
  await review.waitFor('document.querySelectorAll(".pd-fleet-tool-toggle").length === 5');
  await review.assert('document.querySelector(".pd-fleet-detail-meta").textContent.includes("review-model-a") && /ultra/i.test(document.querySelector(".pd-fleet-detail-meta").textContent)', 'The child header displays its reported model and reasoning effort');
  await review.assert('document.querySelector(".pd-fleet-inspect-task")?.tagName === "DETAILS" && !document.querySelector(".pd-fleet-inspect-task").open', 'Task instructions are available without occupying the activity timeline by default');
  await review.assert('[...document.querySelectorAll(".pd-fleet-inspect-block ol > li[data-subagent-message-id]")].filter(node=>node.dataset.subagentMessageId!=="rich-user").map(node=>node.dataset.subagentMessageId).join("|") === "rich-read|rich-command|rich-single|rich-thinking|rich-pair|rich-error|rich-final"', 'Tools, image-only records, thinking and the answer keep their original chronological order');
  await review.assert('[...document.querySelectorAll(".pd-fleet-tool-toggle")].every(button=>button.getAttribute("aria-expanded")==="false")', 'Structured tool activities start as compact disclosure rows');
  await review.assert('(document.querySelector(".pd-fleet-detail-scroll").textContent.match(/检查结果：模板和边缘位置已核对。/g)??[]).length===1 && document.querySelector(".pd-fleet-final-output")?.textContent.includes("检查结果")', 'A final answer also present in the transcript is rendered once');
  await review.click(richTool('read'));
  await review.assert('document.querySelector("[data-subagent-message-id=rich-read]").textContent.includes("src/template.ts") && document.querySelector("[data-subagent-message-id=rich-read]").textContent.includes("export const template")', 'Expanding a read activity exposes its file and output');
  await review.click(richTool('command'));
  await review.assert('document.querySelector("[data-subagent-message-id=rich-command]").textContent.includes("node scripts/measure-head.mjs") && document.querySelector("[data-subagent-message-id=rich-command]").textContent.includes("当前输出 1")', 'A running command retains its full command and current output');
  await review.click(richTool('single'));
  await review.click(richTool('pair'));
  await review.waitFor('document.querySelectorAll(".pd-fleet-tool-images img").length===3 && [...document.querySelectorAll(".pd-fleet-tool-images img")].every(image=>image.complete && image.naturalWidth===160)');
  await review.assert('document.querySelectorAll("[data-subagent-message-id=rich-single] .pd-fleet-tool-images img").length===1 && document.querySelectorAll("[data-subagent-message-id=rich-pair] .pd-fleet-tool-images img").length===2', 'Image-only child tool results display both single and multiple thumbnails');
  await review.click(`${richRow('pair')} .pd-fleet-tool-images button`);
  await review.waitFor('document.querySelector(".pd-image-preview")?.open === true && document.querySelector(".pd-image-preview img")?.naturalWidth===160');
  await review.key('ArrowRight');
  await review.assert('document.querySelector(".pd-image-preview header").textContent.includes("eyes-right.png") && document.querySelector(".pd-image-preview header").textContent.includes("2 / 2")', 'The image preview navigates only the selected child activity images');
  await review.evaluate(`(() => {
    const native=window.__nativeFleet, message=native.rich.find(message=>message.id==='rich-pair');
    native.previewImages=message.images; message.images=[message.images[1]]; native.publishRich();
  })()`);
  await review.waitFor('document.querySelectorAll("[data-subagent-message-id=rich-pair] .pd-fleet-tool-images img").length===1');
  await review.assert('document.querySelector(".pd-image-preview header").textContent.includes("eyes-right.png") && document.querySelector(".pd-image-preview header").textContent.includes("2 / 2") && document.querySelector(".pd-image-preview img")?.naturalWidth===160', 'An open image preview retains its selected images when a live tool update shrinks its attachments');
  await review.screenshot('native-subagents-live-image-preview');
  await review.evaluate('window.__nativeFleet.rich.find(message=>message.id==="rich-pair").images=window.__nativeFleet.previewImages; window.__nativeFleet.publishRich()');
  await review.key('Escape');
  await review.waitFor('!document.querySelector(".pd-image-preview")');
  await review.assert('document.querySelector(".pd-fleet-detail-heading h4")?.textContent === "capture" && Boolean(document.activeElement?.closest("[data-subagent-message-id=rich-pair] .pd-fleet-tool-images"))', 'Closing an image returns focus to its thumbnail and leaves the child transcript open');
  await review.click(richTool('error'));
  await review.assert('document.querySelector("[data-subagent-message-id=rich-error]").textContent.includes("备用图像不存在") && document.querySelector("[data-subagent-message-id=rich-error] .pd-fleet-tool-step")?.dataset.toolStatus === "error"', 'Failed child tools retain their failure status and readable output');

  // A reader parked above the tail must not jump when a native inspect snapshot updates.
  await review.evaluate(`(() => {
    const native=window.__nativeFleet;
    native.rich.splice(native.rich.length-1,0,...Array.from({length:24},(_,index)=>({id:'tail-'+index,role:'assistant',text:'继续核对第 '+(index+1)+' 项：'+ '保留当前阅读位置。'.repeat(12)})));
    native.publishRich();
  })()`);
  await review.waitFor('(() => { const scroller=document.querySelector(".pd-fleet-detail-scroll"); return scroller.scrollHeight>scroller.clientHeight+500; })()');
  await review.evaluate(`(() => {
    const scroller=document.querySelector('.pd-fleet-detail-scroll'); scroller.scrollTop=80;scroller.dispatchEvent(new Event('scroll'));
    window.__nativeFleet.parkedTop=scroller.scrollTop;
    window.__nativeFleet.commandNode=document.querySelector('[data-subagent-message-id=rich-command] .pd-fleet-tool-toggle');
  })()`);
  await review.evaluate(`(() => {
    const native=window.__nativeFleet;native.rich.find(message=>message.id==='rich-command').tool.output='当前输出 2';
    native.rich.splice(native.rich.length-1,0,{id:'tail-added',role:'assistant',text:'新增进度：已完成下一项检查。'});native.publishRich();
  })()`);
  await review.waitFor('document.querySelector("[data-subagent-message-id=rich-command]").textContent.includes("当前输出 2")');
  await review.assert('document.querySelector("[data-subagent-message-id=rich-command] .pd-fleet-tool-toggle")===window.__nativeFleet.commandNode && window.__nativeFleet.commandNode.getAttribute("aria-expanded")==="true" && Math.abs(document.querySelector(".pd-fleet-detail-scroll").scrollTop-window.__nativeFleet.parkedTop)<=1', 'Same-ID live updates preserve tool disclosure identity and the parked reading position');
  await review.evaluate('window.__nativeFleet.delayed.add("native-a")');
  await review.click('.pd-fleet-detail-nav button[aria-label="刷新对话"]');
  await review.waitFor('window.__nativeFleet.pending.length===1');
  await review.assert('document.querySelector("[data-subagent-message-id=rich-command] .pd-fleet-tool-toggle")===window.__nativeFleet.commandNode && window.__nativeFleet.commandNode.getAttribute("aria-expanded")==="true" && Math.abs(document.querySelector(".pd-fleet-detail-scroll").scrollTop-window.__nativeFleet.parkedTop)<=1', 'A manual same-agent refresh keeps the existing expanded transcript and reading position while awaiting its reply');
  await review.evaluate('window.__nativeFleet.rich.find(message=>message.id==="rich-command").tool.output="当前输出 3"; window.__nativeFleet.flush("native-a"); window.__nativeFleet.delayed.delete("native-a")');
  await review.waitFor('document.querySelector("[data-subagent-message-id=rich-command]").textContent.includes("当前输出 3")');
  await review.assert('document.querySelector("[data-subagent-message-id=rich-command] .pd-fleet-tool-toggle")===window.__nativeFleet.commandNode && window.__nativeFleet.commandNode.getAttribute("aria-expanded")==="true" && Math.abs(document.querySelector(".pd-fleet-detail-scroll").scrollTop-window.__nativeFleet.parkedTop)<=1', 'The refreshed same-agent reply updates output without remounting disclosures or moving the reader');
  await review.evaluate(`(() => { const native=window.__nativeFleet;native.rich=native.rich.filter(message=>!message.id.startsWith('tail-'));native.publishRich(); })()`);
  await review.waitFor('!document.querySelector("[data-subagent-message-id=tail-added]")');
  await review.click(richTool('read'));
  await review.click(richTool('command'));
  await review.click(richTool('error'));
  await review.evaluate('document.querySelector(".pd-fleet-detail-scroll").scrollTop=0');
  await review.screenshot('native-subagents-activity-timeline');

  // Partial adapter metadata and repeated source IDs must not lose content or role.
  await review.evaluate(`(() => {
    const native=window.__nativeFleet;
    const attachment=name=>({...native.rich.find(message=>message.id==='rich-single').images[0],name});
    native.rich.splice(native.rich.length-1,0,
      {id:'rich-fallback',role:'tool',text:'兼容输出：模板包含四个头部。',tool:{name:'read',title:'读取兼容记录',status:'done'}},
      {id:'rich-duplicate',role:'tool',text:'',tool:{name:'bash',title:'第一条重复编号',status:'done',output:'第一条独立输出'}},
      {id:'rich-duplicate',role:'tool',text:'',tool:{name:'bash',title:'第二条重复编号',status:'done',output:'第二条独立输出'}},
      {id:'rich-user-image',role:'user',text:'用户附带的参考图说明。',images:[attachment('user-reference.png')]},
      {id:'rich-assistant-image',role:'assistant',text:'助手补充的图像说明。',images:[attachment('assistant-reference.png')]});
    native.publishRich();
  })()`);
  await review.waitFor('document.querySelectorAll("[data-subagent-message-id=rich-duplicate]").length===2');
  await review.click(richTool('fallback'));
  await review.assert('document.querySelector("[data-subagent-message-id=rich-fallback] .pd-fleet-tool-output pre")?.textContent==="兼容输出：模板包含四个头部。"', 'Tool metadata without an output field falls back to its original text payload');
  await review.click(richTool('duplicate'));
  await review.assert('(() => { const rows=[...document.querySelectorAll("[data-subagent-message-id=rich-duplicate]")]; return rows[0].querySelector(".pd-fleet-tool-toggle").getAttribute("aria-expanded")==="true" && rows[1].querySelector(".pd-fleet-tool-toggle").getAttribute("aria-expanded")==="false" && rows[0].querySelector("pre").textContent==="第一条独立输出"; })()', 'Repeated source message IDs render independent tool rows with independent disclosure state');
  await review.evaluate(`(() => {
    const native=window.__nativeFleet;
    native.duplicateNodes=[...document.querySelectorAll('[data-subagent-message-id=rich-duplicate] .pd-fleet-tool-toggle')];
    native.rich.filter(message=>message.id==='rich-duplicate')[1].tool.output='第二条更新后的独立输出';
    native.publishRich();
  })()`);
  await review.click('[data-subagent-message-id=rich-duplicate] + [data-subagent-message-id=rich-duplicate] .pd-fleet-tool-toggle');
  await review.assert('(() => { const rows=[...document.querySelectorAll("[data-subagent-message-id=rich-duplicate]")]; return rows.length===2 && rows.every((row,index)=>row.querySelector(".pd-fleet-tool-toggle")===window.__nativeFleet.duplicateNodes[index]) && rows.every(row=>row.querySelector(".pd-fleet-tool-toggle").getAttribute("aria-expanded")==="true") && rows[0].querySelector("pre").textContent==="第一条独立输出" && rows[1].querySelector("pre").textContent==="第二条更新后的独立输出"; })()', 'Updating one repeated-ID message preserves both rows and their separate content');
  await review.click(`${richRow('user-image')} .pd-fleet-instruction > summary`);
  await review.assert('document.querySelector("[data-subagent-message-id=rich-user-image]")?.dataset.messageRole==="user" && document.querySelector("[data-subagent-message-id=rich-user-image] .pd-fleet-instruction > summary")?.textContent==="任务指令" && document.querySelector("[data-subagent-message-id=rich-user-image] .pd-markdown")?.textContent.includes("用户附带的参考图说明") && document.querySelector("[data-subagent-message-id=rich-assistant-image]")?.dataset.messageRole==="assistant" && document.querySelector("[data-subagent-message-id=rich-assistant-image] > .pd-fleet-sr-only")?.textContent==="子代理" && document.querySelector("[data-subagent-message-id=rich-assistant-image] .pd-markdown")?.textContent.includes("助手补充的图像说明")', 'Non-tool user and assistant images retain their original message role and markdown body');
  await review.assert('document.querySelector("[data-subagent-message-id=rich-user-image] .pd-fleet-tool-toggle")?.textContent.includes("图片附件") && document.querySelector("[data-subagent-message-id=rich-assistant-image] .pd-fleet-tool-toggle")?.textContent.includes("图片附件")', 'Non-tool images have a separate attachment disclosure instead of a tool activity label');
  await review.click(richTool('user-image'));
  await review.click(richTool('assistant-image'));
  await review.waitFor('[...document.querySelectorAll("[data-subagent-message-id=rich-user-image] .pd-fleet-tool-images img, [data-subagent-message-id=rich-assistant-image] .pd-fleet-tool-images img")].filter(image=>image.complete && image.naturalWidth===160).length===2');
  await review.evaluate('window.__nativeFleet.richActive=false');
  await review.evaluate('document.querySelector(".pd-fleet-sidepanel").focus()');
  await review.key('Escape');
  await review.assert('document.activeElement?.classList.contains("pd-subagent-agent-link")', 'Closing a native preview returns focus to its inline agent entry');
  await review.assert('!document.querySelector(".pd-fleet-sidepanel[aria-hidden=false]") && document.querySelector("[data-subagent-run=native-a] [data-subagent-disclosure]").getAttribute("aria-expanded") === "true"', 'Closing the side pane preserves expanded inline progress');

  // Keep A's transport promise pending, navigate to B, then deliver A's old result.
  await review.evaluate('window.__nativeFleet.delayed.add("native-a")');
  await review.evaluate('document.querySelector("[data-subagent-run=native-a] .pd-subagent-agent-link").focus()');
  await review.key('Enter');
  await review.waitFor('document.querySelector(".pd-fleet-detail-scroll")?.getAttribute("aria-busy") === "true"');
  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.clickText('.pd-fleet-node-label', 'reviewer');
  await review.waitFor('Boolean(document.querySelector(".pd-fleet-final-output"))');
  await review.evaluate('window.__nativeFleet.flush("native-a"); window.__nativeFleet.delayed.delete("native-a")');
  await review.assert('document.querySelector(".pd-fleet-detail-heading h4").textContent === "reviewer" && document.querySelector(".pd-fleet-final-output").textContent.includes("历史审查完成") && !document.querySelector(".pd-fleet-inspect-error")', 'A pending inspect transport never blocks navigation or overwrites the next agent when it settles');

  await review.evaluate(`window.__nativeFleet.reply(window.__nativeFleet.last, {messages:Array.from({length:25},(_,i)=>({role:i===1?'thinking':i===2?'tool':'assistant',text:'记录 '+i})),truncated:true})`);
  await review.waitFor('document.querySelectorAll(".pd-fleet-inspect-block ol > li").length === 25');
  await review.assert('document.querySelector(".pd-fleet-inspect-block ol > li")?.textContent.includes("记录 0") && document.querySelector("[data-message-role=thinking] > span").textContent !== "工具" && document.querySelector(".pd-fleet-detail-scroll").textContent.includes("截断")', 'All bounded server messages are shown, with a distinct thinking role and an explicit truncation notice');

  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.assert('document.querySelector(".pd-fleet-node-row[data-subagent-id=native-a]")?.title.includes("记录子代理事件并核对父子关系")', 'Native task metadata remains available in the agent row tooltip');
  await review.clickText('.pd-fleet-node-label', 'observer');
  await review.assert('!document.querySelector(".pd-fleet-detail-actions")', 'An observed native agent without cancellation capability has no stop action');
  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.clickText('.pd-fleet-node-label', 'nested-checker');
  await review.waitFor('window.__nativeFleet.calls.at(-1).args.includes(" native-a native-child --lines 60")');
  await review.clickText('.pd-fleet-detail-actions button', '停止');
  await review.assert('window.__nativeFleet.calls.at(-1).name === "subagents-stop" && window.__nativeFleet.calls.at(-1).args === "native-child" && window.__nativeFleet.calls.every(x=>x.control===true)', 'A nested native cancellation targets only the capable child and stays outside conversation turns');
  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.clickText('.pd-fleet-node-label', 'reviewer');
  await review.evaluate('window.__nativeFleet.stopPending(); window.__nativeFleet.stopPending=null');
  await review.assert('document.querySelector(".pd-fleet-detail-heading h4").textContent === "reviewer" && Boolean(document.querySelector(".pd-fleet-final-output"))', 'Finishing an earlier cancellation leaves the newly selected preview intact');

  await review.evaluate(`(() => { const f=window.__modelReview; const finish=nodes=>nodes.forEach(n=>{n.state='complete';n.canCancel=false;n.endedAt=Date.now();if(n.activity)delete n.activity.currentTool;if(n.children)finish(n.children)}); finish(f.snapshot.subagentFleet.runs); window.__nativeFleet.publishFleet(); for(const activity of f.snapshot.activities){activity.status=activity.id==='native-delegate'?'done':'interrupted';activity.endedAt=Date.now();f.emitAgent({type:'tool',activity:structuredClone(activity)})} f.snapshot.status='idle';f.emitAgent({type:'status',status:'idle'}); })()`);
  await review.assert('document.querySelector("[data-subagent-run=native-a]")?.dataset.subagentState === "complete" && document.querySelector(".pd-fleet-detail-heading h4").textContent === "reviewer" && !document.querySelector(".pd-fleet-card")', 'Native completion updates the inline row and preserves the current preview without a composer box');
  await review.clickText('.pd-fleet-detail-nav button', '返回子代理列表');
  await review.waitFor('document.querySelector("[data-fleet-group=finished] > h4")?.textContent === "已结束· 4"');
  await review.screenshot('native-subagents-completed-list');
  await review.clickText('.pd-fleet-node-label', 'capture');
  await review.waitFor('Boolean(document.querySelector(".pd-fleet-inspect-task"))');
  await review.assert('!document.querySelector(".pd-fleet-detail-actions") && window.__nativeFleet.calls.at(-1).args.includes(" native-a --lines 60")', 'Completed native agents remain inspectable without live actions');
  await review.viewport(560, 900);
  await review.assert('(() => { const p=document.querySelector(".pd-fleet-sidepanel").getBoundingClientRect(); return p.left>=0 && p.right<=innerWidth+1 && document.documentElement.scrollWidth<=innerWidth; })()', 'The native transcript stays within the narrow viewport');
  await review.screenshot('native-subagents-narrow');

  // A pending reply from the old session cannot resurrect its side panel.
  await review.evaluate('window.__nativeFleet.delayed.add("native-a")');
  await review.click('.pd-fleet-detail-nav button[aria-label="刷新对话"]');
  await review.waitFor('window.__nativeFleet.pending.length === 1');
  await review.evaluate(`(() => { const f=window.__modelReview; f.snapshot.sessionId='native-next-session'; f.snapshot.sessionPath+='-next'; f.snapshot.subagentFleet=null; f.snapshot.activities=[]; f.emitAgent({...structuredClone(f.snapshot),type:'ready'}); })()`);
  await review.waitFor('!document.querySelector(".pd-fleet-detail-heading") && !document.querySelector(".pd-subagent-item")');
  await review.evaluate('window.__nativeFleet.flush("native-a")');
  await review.assert('!document.querySelector(".pd-fleet-detail-heading") && !document.querySelector(".pd-subagent-item")', 'A late native reply cannot restore another conversation’s preview');
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; };
  const noop = async () => {};
  await nativeSubagentScenarios({
    evaluate: async expression => compile(expression), reloadWithFixture: async expression => compile(expression),
    waitFor: async expression => compile(expression), assert: async expression => compile(expression),
    reducedMotion: noop, viewport: noop, click: noop, clickText: noop, key: noop, screenshot: noop,
  });
  console.log(`Prepared ${count} native subagent expressions; no browser launched.`);
}
