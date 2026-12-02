// Runs against the actual renderer with an in-memory bridge. No real tasks execute.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../automation-layout/scenarios.mjs
// Add --theme=light for the same layout and interaction checks in the light theme.
export default async function automationLayoutScenarios(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  await review.evaluate(String.raw`(() => {
    const fixture=window.__modelReview,bridge=window.piDesktop,clone=value=>structuredClone(value),cwd=fixture.snapshot.cwd+'-automation';
    fixture.providers.find(provider=>provider.provider==='openai').models[0].thinkingLevels=['low','high'];
    bridge.listWorkspaces=async()=>[cwd];
    const state=window.__automationLayout={saves:[],toggles:[],cancels:[],deletes:[],failSave:false};
    const task={id:'active-plan',name:'项目提交审查',prompt:'检查项目最近的提交，列出需要关注的变更。',cwd,model:null,thinkingLevel:null,schedule:{kind:'interval',minutes:60},timeZone:'Asia/Shanghai',enabled:true,createdAt:'2026-11-28T00:00:00Z',updatedAt:'2026-11-30T00:00:00Z',nextRunAt:'2026-12-02T01:00:00Z',lastRunAt:'2026-12-01T01:00:00Z',scheduledRunCount:1,misfireGraceMinutes:30,maxScheduledRuns:3,dispatchRetryLimit:2};
    const run=(id,status,extra={})=>({id,automationId:task.id,name:task.name,cwd,trigger:'schedule',status,startedAt:'2026-12-01T01:00:00Z',finishedAt:status==='retrying'?null:'2026-12-01T01:01:00Z',sessionId:null,sessionPath:null,summary:'',error:null,attempts:1,scheduledAt:'2026-12-01T01:00:00Z',...extra});
    state.snapshot={revision:1,automations:[task,{...task,id:'paused-plan',name:'每周项目摘要',prompt:'整理本周的项目变化和待办事项。',enabled:false,nextRunAt:null,schedule:{kind:'weekly',days:[5],time:'17:00'}},{...task,id:'completed-plan',name:'阶段检查已完成',enabled:false,nextRunAt:null,scheduledRunCount:3,completedAt:'2026-12-01T01:01:00Z'}],runs:[run('retry-record','retrying',{attempts:2,retryAt:'2026-12-01T01:02:00Z',dispatchState:'not-started',error:'派发前连接暂时失败，尚未调用模型'}),run('completed-record','succeeded',{automationId:'completed-plan',name:'阶段检查已完成',summary:'## 第三次检查\n- 全部通过',counted:true})]};
    state.snapshot.automations.find(item=>item.id==='completed-plan').prompt='检查项目最近的提交，列出需要关注的变更、测试结果与后续待办，并保留可追溯的文件位置。'.repeat(12);
    state.snapshot.runs.find(item=>item.id==='completed-record').summary=['## 第三次检查','','项目检查已完成，所有核心测试均通过；以下记录说明验证范围、执行结果以及后续需要人工确认的内容。'.repeat(10),'','- 全部通过','- 完整结果保留在运行详情中'].join('\n');
    const publish=()=>{state.snapshot.revision++;fixture.emit('onAutomationChanged',state.snapshot);return clone(state.snapshot);};
    state.publish=publish;
    bridge.getAutomationSnapshot=async()=>clone(state.snapshot);
    bridge.saveAutomation=async input=>{
      state.saves.push(clone(input));if(state.failSave)throw Error('模拟保存失败，草稿保留');
      const existing=state.snapshot.automations.find(task=>task.id===input.id);
      if(existing)Object.assign(existing,clone(input));
      else state.snapshot.automations.push({...task,...clone(input),id:'created-'+state.saves.length,scheduledRunCount:0,lastRunAt:null});
      return publish();
    };
    bridge.setAutomationEnabled=async(id,enabled)=>{state.toggles.push({id,enabled});Object.assign(state.snapshot.automations.find(task=>task.id===id),{enabled});return publish();};
    bridge.cancelAutomationRun=async id=>{state.cancels.push(id);Object.assign(state.snapshot.runs.find(run=>run.id===id),{status:'cancelled',finishedAt:'2026-12-01T01:03:00Z',retryAt:null,error:'任务已停止'});return publish();};
    bridge.deleteAutomation=async id=>{state.deletes.push(id);state.snapshot.automations=state.snapshot.automations.filter(task=>task.id!==id);return publish();};
  })()`);

  const task = id => `.pd-automation-task[data-automation-id="${id}"]`;
  const group = id => `[data-automation-group="${id}"]`;
  const expand = async id => {
    if (await review.evaluate(`document.querySelector('${group(id)} [aria-expanded]')?.getAttribute('aria-expanded') === 'false'`)) {
      await review.click(`${group(id)} [aria-expanded]`);
    }
  };
  const contained = async () => review.assert('document.documentElement.scrollWidth <= innerWidth && document.querySelector(".pd-automation-page").getBoundingClientRect().right <= innerWidth + 1', 'Automation layout stays within the viewport without horizontal overflow');
  await review.click('.pd-activity-automations');
  await review.waitFor('document.querySelectorAll(".pd-automation-template").length === 6');
  await review.assert('!document.querySelector(".pd-automation-card") && (document.querySelector(".pd-sidebar")?.getBoundingClientRect().width ?? 0) <= 1', 'Initial automation view shows the template welcome screen and replaces the conversation sidebar');
  await review.assert('["active","paused","completed"].every(id => document.querySelector(`[data-automation-group="${id}"] [aria-expanded]`))', 'Active, paused and completed tasks have separate accessible collapsible groups');
  await contained();
  await review.screenshot('automation-home-wide');
  await expand('active');
  await review.click(task('active-plan'));
  await review.waitFor('document.querySelector(".pd-automation-card")?.textContent.includes("项目提交审查")');
  await review.assert('document.querySelectorAll(".pd-automation-card").length === 1 && document.querySelector(".pd-automation-card").classList.contains("is-retrying") && document.querySelector(".pd-automation-run-state").classList.contains("is-retrying")', 'Selecting a task opens only its details and preserves the retrying execution state');
  await review.screenshot('automation-task-wide');

  await review.click('.pd-automation-card-history');
  await review.waitFor('Boolean(document.querySelector("[data-run-id=retry-record]"))');
  await review.fill('.pd-automation-history-filter select', 'retrying');
  await review.assert('document.querySelectorAll(".pd-automation-run").length === 1 && document.querySelector("[data-run-id=retry-record]").textContent.includes("尚未调用模型")', 'History filters preserve the pending dispatch explanation');
  await review.click('[data-run-id=retry-record] .pd-automation-run-actions button');
  await review.waitFor('window.__automationLayout.cancels.length === 1');
  await review.assert('window.__automationLayout.cancels[0] === "retry-record"', 'Stopping a pending retry targets the selected occurrence');
  await review.click('.pd-automation-history-dialog > header button');

  await review.click('.pd-automation-card-edit');
  await review.waitFor('Boolean(document.querySelector(".pd-automation-form"))');
  await review.assert('document.querySelector(".pd-automation-advanced-options").open && document.querySelector(".pd-automation-interval-input input").value === "1" && document.querySelector(".pd-automation-interval-input select").value === "hours"', 'Task editing retains the interval and custom scheduling options');
  const modelOptions = '.pd-automation-model-options:not(.pd-automation-advanced-options)';
  const defaultThinking = '.pd-automation-thinking-default input';
  const reasoningSlider = '.pd-automation-thinking .pd-reasoning-slider';
  await review.click(`${modelOptions} summary`);
  await review.assert(`document.querySelector('${defaultThinking}').checked && !document.querySelector('${reasoningSlider}')`, 'Following the default is separate from explicit reasoning levels');
  await review.click(defaultThinking);
  await review.waitFor(`document.querySelector('${reasoningSlider}')?.getAttribute('aria-valuetext') === '中'`);
  await review.fill(`${modelOptions} select`, JSON.stringify(['openai', 'gpt-review']));
  await review.assert(`document.querySelector('${defaultThinking}').checked && !document.querySelector('${reasoningSlider}')`, 'Choosing a model that does not support the previous effort returns to the default');
  await review.click(defaultThinking);
  await review.waitFor(`document.querySelector('${reasoningSlider}')?.getAttribute('aria-valuemax') === '1'`);
  await review.evaluate(`document.querySelector('${reasoningSlider}').focus()`);
  await review.key('End');
  await review.waitFor(`document.querySelector('${reasoningSlider}')?.getAttribute('aria-valuetext') === '高'`);
  await review.screenshot('automation-reasoning-slider');
  await review.fill(`${modelOptions} select`, JSON.stringify(['review-gateway', 'review-fast']));
  await review.assert(`document.querySelector('${defaultThinking}').checked && document.querySelector('${defaultThinking}').disabled && !document.querySelector('${reasoningSlider}')`, 'Non-reasoning models clear explicit effort and expose no slider');
  await review.fill(`${modelOptions} select`, JSON.stringify(['openai', 'gpt-review']));
  await review.click(defaultThinking);
  await review.click(defaultThinking);
  await review.assert(`document.querySelector('${defaultThinking}').checked && !document.querySelector('${reasoningSlider}')`, 'Restoring the default removes the explicit slider value');
  await review.click(defaultThinking);
  await review.evaluate(`document.querySelector('${reasoningSlider}').focus()`);
  await review.key('End');
  await review.fill('.pd-automation-form input[maxLength="120"]', '项目提交审查 · 已调整');
  await review.fill('.pd-automation-schedule-fields input[max="100000"]', '4');
  await review.evaluate('window.__automationLayout.failSave = true');
  await review.click('.pd-automation-form button[type=submit]');
  await review.waitFor('document.querySelector(".pd-automation-form [role=alert]")?.textContent.includes("模拟保存失败")');
  await review.assert(`document.querySelector('.pd-automation-form input[maxlength]').value === '项目提交审查 · 已调整' && document.querySelector('.pd-automation-schedule-fields input[max="100000"]').value === '4'`, 'A failed save keeps the edited name and schedule limit');
  await review.evaluate('window.__automationLayout.failSave = false');
  await review.click('.pd-automation-form button[type=submit]');
  await review.waitFor('!document.querySelector(".pd-automation-dialog")');
  await review.assert('window.__automationLayout.saves.length === 2 && window.__automationLayout.saves.at(-1).id === "active-plan" && window.__automationLayout.saves.at(-1).maxScheduledRuns === 4 && document.querySelector(".pd-automation-card").textContent.includes("项目提交审查 · 已调整")', 'Successful editing updates the selected task and preserves the numeric save contract');
  await review.assert('window.__automationLayout.saves.every(input=>input.model.provider==="openai" && input.model.id==="gpt-review" && input.thinkingLevel==="high")', 'The shared slider saves the explicit supported effort through the existing automation contract');

  await review.clickText('.pd-automation-card footer button', '暂停');
  await review.waitFor('window.__automationLayout.toggles.length === 1');
  await expand('paused');
  await review.assert('Boolean(document.querySelector("[data-automation-group=paused] [data-automation-id=active-plan]")) && window.__automationLayout.toggles[0].enabled === false', 'Pausing moves the task into the paused group');
  await review.clickText('.pd-automation-card footer button', '启用');
  await review.waitFor('window.__automationLayout.toggles.length === 2');
  await expand('active');
  await review.assert('Boolean(document.querySelector("[data-automation-group=active] [data-automation-id=active-plan]")) && window.__automationLayout.toggles[1].enabled === true', 'Resuming returns the task to the active group');

  await expand('completed');
  await review.click(task('completed-plan'));
  await review.assert('(() => { const card=document.querySelector(".pd-automation-card"),resume=[...card.querySelectorAll("footer button")].find(button=>button.textContent.trim()==="启用"); return card.querySelector(".pd-automation-status.is-completed") !== null && resume.disabled && card.textContent.includes("编辑计划或提高次数上限"); })()', 'Completed tasks retain their distinct state and require editing before re-enabling');
  await review.click('.pd-automation-card-history');
  await review.waitFor('Boolean(document.querySelector("[data-run-id=completed-record]"))');
  await review.assert('!document.querySelector(".pd-automation-history-task").open && !document.querySelector("[data-run-id=completed-record] .pd-automation-run-details").open', 'Task instructions and completed run bodies are initially collapsed');
  await review.assert('(() => { const prompt=document.querySelector(".pd-automation-history-preview"),result=document.querySelector("[data-run-id=completed-record] .pd-automation-run-preview"); return prompt.scrollHeight > prompt.clientHeight && prompt.getBoundingClientRect().height <= parseFloat(getComputedStyle(prompt).lineHeight)*2+1 && result.scrollWidth > result.clientWidth && result.getBoundingClientRect().height < parseFloat(getComputedStyle(result).fontSize)*2; })()', 'Long task prompts stay within two lines and long run summaries stay on one line');
  await review.screenshot('automation-history-collapsed');
  await review.click('[data-run-id=completed-record] .pd-automation-run-details > summary');
  await review.assert('document.querySelector("[data-run-id=completed-record] .pd-automation-run-details").open', 'The first click expands the full run result');
  await review.assert('document.querySelector("[data-run-id=completed-record] .pd-automation-run-duration").textContent.includes("1 分钟") && document.querySelector("[data-run-id=completed-record] .pd-automation-run-summary h2").textContent.includes("第三次检查")', 'Completed task history still renders duration and Markdown summaries');
  await review.assert('document.querySelector("[data-run-id=completed-record] .pd-automation-run-summary").textContent.includes("完整结果保留在运行详情中")', 'Expanding a long run retains the complete result');
  await review.screenshot('automation-history-expanded');
  await review.click('.pd-automation-history-dialog > header button');
  await review.click('.pd-automation-home');
  await review.waitFor('document.querySelectorAll(".pd-automation-template").length === 6');

  await review.click('.pd-automation-search-toggle');
  await review.fill('.pd-automation-search input', '不存在的任务');
  await review.assert('document.querySelectorAll(".pd-automation-task").length === 0 && document.querySelector(".pd-automation-page").textContent.includes("没有匹配")', 'Search provides an empty result state without removing the welcome screen');
  await review.fill('.pd-automation-search input', '每周项目摘要');
  await review.assert('document.querySelectorAll(".pd-automation-task").length === 1 && Boolean(document.querySelector("[data-automation-id=paused-plan]"))', 'Search finds paused tasks by name');
  await review.fill('.pd-automation-search input', '');
  await review.click('.pd-automation-filter-toggle');
  await review.click('.pd-automation-filters [data-segment-key=paused]');
  await expand('paused');
  await review.assert('document.querySelectorAll(".pd-automation-task").length === 1 && Boolean(document.querySelector("[data-automation-id=paused-plan]"))', 'Paused filtering excludes active and completed tasks');
  await review.click('.pd-automation-filters [data-segment-key=all]');
  await review.click('.pd-automation-filter-toggle');
  await review.click('.pd-automation-search-toggle');

  for (const template of [
    { name: '检查项目文档', instructions: ['README', '过时的命令', '不修改文件'] },
    { name: '梳理项目依赖', instructions: ['锁文件', '不安装、升级或删除依赖', '不修改文件'] },
    { name: '整理待办计划', instructions: ['近期提交', '按优先级', '不修改文件或发送消息'] },
  ]) {
    await review.clickText('.pd-automation-template strong', template.name);
    await review.waitFor('Boolean(document.querySelector(".pd-automation-form"))');
    await review.assert(`(() => { const template=${JSON.stringify(template)},name=document.querySelector('.pd-automation-form input[maxlength]').value,prompt=document.querySelector('.pd-automation-form textarea').value; return name===template.name && template.instructions.every(text=>prompt.includes(text)); })()`, `${template.name} prefills its own task name and scoped instructions`);
    await review.click('.pd-automation-dialog > header button');
    await review.assert('window.__automationLayout.saves.length === 2 && !document.querySelector(".pd-automation-dialog")', 'Cancelling a template preview neither creates a task nor saves a draft');
  }

  await review.click('.pd-automation-template');
  await review.waitFor('Boolean(document.querySelector(".pd-automation-form"))');
  await review.assert('document.querySelector(".pd-automation-form input[maxlength]").value.length > 0 && document.querySelector(".pd-automation-form textarea").value.length > 20', 'Template selection prefills an editable task name and meaningful instructions');
  await review.fill('.pd-automation-form input[maxLength="120"]', '模板创建的任务');
  await review.click('.pd-automation-form button[type=submit]');
  await review.waitFor('!document.querySelector(".pd-automation-dialog")');
  await review.assert('window.__automationLayout.saves.length === 3 && !window.__automationLayout.saves[2].id && window.__automationLayout.snapshot.automations.some(task=>task.name==="模板创建的任务")', 'Saving a template creates a new task through the existing bridge');
  await review.assert('window.__automationLayout.saves[2].model === null && window.__automationLayout.saves[2].thinkingLevel === null', 'New template tasks retain null model and reasoning defaults');
  await review.click('.pd-automation-new');
  await review.waitFor('Boolean(document.querySelector(".pd-automation-form"))');
  await review.assert('document.querySelector(".pd-automation-form input[maxlength]").value === ""', 'The new-task entry opens an empty editor independently of templates');
  await review.click('.pd-automation-dialog > header button');
  await review.assert('window.__automationLayout.saves.length === 3', 'Cancelling a new task does not save anything');

  if (await review.evaluate('Boolean(document.querySelector(".pd-automation-home"))')) await review.click('.pd-automation-home');
  await review.viewport(820, 760);
  await contained();
  await review.screenshot('automation-home-medium');
  await review.viewport(480, 760);
  await contained();
  await review.screenshot('automation-home-narrow');
  await review.click('.pd-activity-sessions');
  await review.waitFor('!document.querySelector(".pd-automation-sidebar").hidden');
  await expand('active');
  await review.click(task('active-plan'));
  await contained();
  await review.screenshot('automation-task-narrow');
  await review.click('.pd-automation-card-edit');
  await review.waitFor('Boolean(document.querySelector(".pd-automation-form"))');
  await review.assert('(() => { const dialog=document.querySelector(".pd-automation-dialog"),body=document.querySelector(".pd-automation-form-body"),footer=document.querySelector(".pd-automation-form footer"); return dialog.getBoundingClientRect().right <= innerWidth && footer.getBoundingClientRect().bottom <= innerHeight && body.scrollWidth <= body.clientWidth + 1; })()', 'The narrow editor keeps its form and save footer within the window');
  await review.screenshot('automation-editor-narrow');
  await review.click('.pd-automation-dialog > header button');
  await review.click('.pd-automation-card-delete');
  await review.waitFor('Boolean(document.querySelector(".pd-automation-confirm"))');
  await review.assert('document.querySelector(".pd-automation-confirm").textContent.includes("项目提交审查 · 已调整") && window.__automationLayout.deletes.length === 0', 'Deleting the selected task first confirms its exact name without sending a delete request');
  await review.click('.pd-automation-confirm button.is-danger');
  await review.waitFor('!document.querySelector(".pd-automation-confirm") && !document.querySelector(".pd-automation-card") && document.querySelectorAll(".pd-automation-template").length === 6');
  await review.assert('window.__automationLayout.deletes.length === 1 && window.__automationLayout.deletes[0] === "active-plan" && !document.querySelector("[data-automation-id=active-plan]") && !document.querySelector(".pd-automation-home")', 'Deleting the selected task removes that exact task and returns to the welcome screen');
  await review.evaluate('window.__automationLayout.snapshot.automations = []; window.__automationLayout.publish()');
  await review.waitFor('document.querySelectorAll(".pd-automation-task").length === 0 && document.querySelector(".pd-automation-list-note")?.textContent.includes("还没有任务")');
  await review.assert('document.querySelectorAll(".pd-automation-template").length === 6 && !document.querySelector(".pd-automation-new").disabled && [...document.querySelectorAll(".pd-automation-template")].every(button=>!button.disabled)', 'An empty task list retains the welcome templates and an enabled new-task entry');
  await review.viewport(1440, 1000);
  await contained();
  await review.screenshot('automation-empty-list');
  await review.record('automation-calls', '({saves:window.__automationLayout.saves,toggles:window.__automationLayout.toggles,cancels:window.__automationLayout.cancels,deletes:window.__automationLayout.deletes})');
}

if (/[\\/]automation-layout[\\/]scenarios\.mjs$/.test(process.argv[1] ?? '') && process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; };
  await automationLayoutScenarios({
    evaluate: async expression => { compile(expression); return true; },
    waitFor: async expression => compile(expression), assert: async expression => compile(expression),
    record: async (_name, expression) => compile(expression),
    click: async () => {}, clickText: async () => {}, fill: async () => {}, key: async () => {},
    viewport: async () => {}, reducedMotion: async () => {}, screenshot: async () => {},
  });
  console.log(`Prepared ${count} automation layout expressions: syntax valid; no browser launched.`);
}
