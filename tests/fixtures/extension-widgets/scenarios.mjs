// node tests/fixtures/model-settings/run.mjs --run --scenario=../extension-widgets/scenarios.mjs
// Repeat with --theme=light to review both palettes. Uses no real Pi plugin or session.
// The production bundle has no module loader, so every update ships the agent's parsed
// plan inline exactly as the real seam does; lines alone fall back to plain text.
const ACTIVE = ['Todo 1/4 completed · rev 2 · 1 more', '✓ 阅读项目规则 #1', '◐ 适配插件的任务列表 #2 ← #1', '○ 检查窄窗口与浅色主题 #3'];
const ACTIVE_TODO = { done: 1, total: 4, revision: 2, hidden: 1, items: [
  { subject: '阅读项目规则', status: 'completed', displayNumber: 1 },
  { subject: '适配插件的任务列表', status: 'in_progress', displayNumber: 2, dependencyNumbers: [1] },
  { subject: '检查窄窗口与浅色主题', status: 'pending', displayNumber: 3 },
] };

function installWidgetFixture(active, activeTodo) {
  const f = window.__modelReview;
  Object.assign(f.snapshot, {
    messages: [{ id: 'widget-user', order: 0, role: 'user', text: '请检查项目兼容性并完成适配。', status: 'done' }],
    historyTotal: 1,
    extensionWidgets: [{ key: 'pi-todo-widget', placement: 'aboveEditor', lines: active, todo: activeTodo }],
  });
  window.__updateWidgets = widgets => {
    f.snapshot.extensionWidgets = widgets;
    f.emitAgent({ type: 'extension-widgets', widgets, sessionId: f.snapshot.sessionId, sessionPath: f.snapshot.sessionPath });
  };
}

export default async function extensionWidgetScenarios(review) {
  await review.viewport(1440, 1000);
  await review.reducedMotion(true);
  await review.reloadWithFixture(`(${installWidgetFixture.toString()})(${JSON.stringify(ACTIVE)}, ${JSON.stringify(ACTIVE_TODO)})`);
  await review.waitFor('Boolean(document.querySelector("[data-extension-widget=pi-todo-widget]"))');
  await review.assert('document.querySelectorAll("[data-extension-widget=pi-todo-widget] .pd-todo-item").length === 3', 'The snapshot restores every visible Todo task as a structured row');
  await review.assert('document.querySelector("[data-extension-widget=pi-todo-widget] .pd-todo-head").getAttribute("aria-expanded") === "true"', 'An unfinished plan opens with its task list');
  await review.assert(`(() => { const widget = document.querySelector('.pd-extension-widgets').getBoundingClientRect(), composer = document.querySelector('.pd-composer-shell').getBoundingClientRect(); return widget.bottom <= composer.top && Math.abs(widget.width - composer.width) < 2; })()`, 'The Todo widget sits above and aligns with the composer');
  await review.assert('!document.querySelector("[data-extension-widget=pi-todo-widget]").textContent.includes("rev 2") && document.querySelector("[data-extension-widget=pi-todo-widget]").textContent.includes("还有 1 项")', 'The revision counter is dropped from the visible text while the hidden count stays');
  await review.screenshot('pi-todo-above-editor');

  // A mixed plan: one done, one active, three pending, with dependency numbers.
  await review.evaluate(`window.__updateWidgets([
    { key: 'pi-todo-widget', placement: 'aboveEditor', lines: ['Todo 1/5 completed · rev 3', '✓ 复查幻屋实机录制与导出流程', '◐ 准备乐曲专用的测试世界与脚本', '○ 进游戏录制行走演奏', '○ 按实际触发重建钟声并导出视频', '○ 检查成片并更新说明'], todo: { done: 1, total: 5, revision: 3, hidden: 0, items: [
      { subject: '复查幻屋实机录制与导出流程', status: 'completed' },
      { subject: '准备乐曲专用的测试世界与脚本', status: 'in_progress' },
      { subject: '进游戏录制行走演奏', status: 'pending' },
      { subject: '按实际触发重建钟声并导出视频', status: 'pending' },
      { subject: '检查成片并更新说明', status: 'pending' },
    ] } },
  ])`);
  await review.waitFor('document.querySelectorAll(".pd-todo-item").length === 5');
  await review.assert('document.querySelectorAll(".pd-todo-item.is-completed, .pd-todo-item.is-in_progress, .pd-todo-item.is-pending").length === 5', 'Every task row carries its status class');
  await review.screenshot('pi-todo-mixed-plan');
  await review.click('.pd-todo-head');
  await review.waitFor('!document.querySelector(".pd-todo-list")');
  await review.assert('document.querySelector(".pd-todo-current").textContent.includes("准备乐曲专用的测试世界与脚本")', 'A folded active plan names the current task');
  await review.screenshot('pi-todo-mixed-collapsed');

  // Unknown text keeps the plain renderer: no HTML interpretation, one line per entry.
  await review.evaluate(`window.__updateWidgets([
    { key: 'pi-todo-widget', placement: 'aboveEditor', lines: ['Todo 1/3 completed', '✓ 阅读项目规则', '<b>保持原始文本</b>'] },
    { key: 'plugin-note', placement: 'belowEditor', lines: ['附加说明', '无需终端组件也可以显示。'] }
  ])`);
  await review.waitFor('document.querySelectorAll(".pd-extension-widget").length === 2');
  await review.assert('!document.querySelector(".pd-extension-widget b") && document.querySelector("[data-extension-widget=pi-todo-widget]").textContent.includes("<b>保持原始文本</b>")', 'Plugin text is displayed literally without interpreting HTML');
  await review.assert('document.querySelectorAll("[data-extension-widget=pi-todo-widget] .pd-extension-widget-line").length === 3', 'Lines outside the pi-todo layout stay plain text');
  await review.assert(`document.querySelector('[data-widget-placement="belowEditor"]').getBoundingClientRect().top >= document.querySelector('.pd-composer-shell').getBoundingClientRect().bottom`, 'belowEditor is placed after the composer');
  await review.screenshot('extension-widgets-live-update');

  // A finished plan folds to one strip; the header reopens it on demand.
  const finished = ['部署目录服务并验证（relay 容器不重启；ingress 重启一次）', '端到端验证发布与查询', '链式档案、设置仓库变量、清理并交付配置步骤'];
  await review.evaluate(`window.__updateWidgets([{ key: 'pi-todo-widget', placement: 'aboveEditor', lines: ${JSON.stringify(['Todo 6/6 completed · rev 31 · 3 more', ...finished.map(subject => '✓ ' + subject)])}, todo: { done: 6, total: 6, revision: 31, hidden: 3, items: ${JSON.stringify(finished.map(subject => ({ subject, status: 'completed' })))} } }])`);
  await review.waitFor('document.querySelector("[data-extension-widget=pi-todo-widget]")?.dataset.todoState === "complete"');
  await review.assert('document.querySelector(".pd-todo-head").getAttribute("aria-expanded") === "false" && !document.querySelector(".pd-todo-list")', 'A finished plan folds to a single strip by default');
  await review.assert('document.querySelector("[data-extension-widget=pi-todo-widget]").textContent.includes("6/6") && document.querySelector("[data-extension-widget=pi-todo-widget]").textContent.includes("还有 3 项")', 'The strip keeps the progress and the hidden count');
  await review.screenshot('pi-todo-complete-collapsed');
  await review.click('.pd-todo-head');
  await review.waitFor('document.querySelectorAll(".pd-todo-item.is-completed").length === 3');
  await review.assert('document.querySelector(".pd-todo-head").getAttribute("aria-expanded") === "true"', 'Clicking the strip reopens the finished list');
  await review.screenshot('pi-todo-complete-expanded');

  await review.viewport(420, 700);
  const longSubjects = Array.from({ length: 25 }, (_, i) => `${i + 1} 检查长任务名称 ${'long-unbroken-task-name'.repeat(8)}`);
  await review.evaluate(`window.__updateWidgets([{ key: 'pi-todo-widget', placement: 'aboveEditor', lines: ${JSON.stringify(['Todo 0/25 completed', ...longSubjects.map(subject => '○ ' + subject)])}, todo: { done: 0, total: 25, revision: null, hidden: 0, items: ${JSON.stringify(longSubjects.map(subject => ({ subject, status: 'pending' })))} } }])`);
  await review.waitFor('document.querySelectorAll(".pd-todo-item").length === 25');
  await review.assert(`(() => { const host=document.querySelector('.pd-extension-widgets'), box=host.getBoundingClientRect(), composer=document.querySelector('.pd-composer-shell').getBoundingClientRect(); return host.scrollHeight > host.clientHeight && box.height <= 180 && box.left >= 0 && box.right <= innerWidth && composer.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth; })()`, 'Large task lists scroll within a bounded panel and keep the composer on screen');
  await review.screenshot('pi-todo-narrow-long-list');

  await review.viewport(1440, 1000);
  await review.evaluate(`(() => { const f=window.__modelReview; f.emitAgent({ type:'extension-widgets', widgets:[], sessionId:'other-session', sessionPath:f.snapshot.sessionPath }); })()`);
  await review.waitFor('Boolean(document.querySelector("[data-extension-widget=pi-todo-widget]"))');
  await review.assert('Boolean(document.querySelector("[data-extension-widget=pi-todo-widget]"))', 'An event from another session cannot clear the visible Todo list');
  await review.evaluate(`window.__updateWidgets([])`);
  await review.waitFor('!document.querySelector(".pd-extension-widgets")');
  await review.assert('Boolean(document.querySelector(".pd-composer-shell"))', 'Clearing the plugin widget leaves the composer usable');

  await review.evaluate(`(() => { const f=window.__modelReview; window.__updateWidgets([{key:'pi-todo-widget',placement:'aboveEditor',lines:['Todo 0/1 completed','○ Old session task'], todo: { done: 0, total: 1, revision: null, hidden: 0, items: [{ subject: 'Old session task', status: 'pending' }] }}]); f.emitAgent({...structuredClone(f.snapshot),type:'ready',sessionId:'new-session',sessionPath:f.snapshot.sessionPath+'.new',messages:[],historyTotal:0}); })()`);
  await review.waitFor('!document.querySelector(".pd-extension-widgets")');
  await review.screenshot('pi-todo-cleared-on-session-switch');
}
