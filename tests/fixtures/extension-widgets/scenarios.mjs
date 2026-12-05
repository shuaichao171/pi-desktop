// node tests/fixtures/model-settings/run.mjs --run --scenario=../extension-widgets/scenarios.mjs
// Repeat with --theme=light to review both palettes. Uses no real Pi plugin or session.
function installWidgetFixture() {
  const f = window.__modelReview;
  Object.assign(f.snapshot, {
    messages: [{ id: 'widget-user', order: 0, role: 'user', text: '请检查项目兼容性并完成适配。', status: 'done' }],
    historyTotal: 1,
    extensionWidgets: [{ key: 'pi-todo-widget', placement: 'aboveEditor', lines: [
      'Todo 1/4 completed · rev 2 · 1 more',
      '✓ 阅读项目规则 #1',
      '◐ 适配插件的任务列表 #2 ← #1',
      '○ 检查窄窗口与浅色主题 #3',
    ] }],
  });
  window.__updateWidgets = widgets => {
    f.snapshot.extensionWidgets = widgets;
    f.emitAgent({ type: 'extension-widgets', widgets, sessionId: f.snapshot.sessionId, sessionPath: f.snapshot.sessionPath });
  };
}

export default async function extensionWidgetScenarios(review) {
  await review.viewport(1440, 1000);
  await review.reducedMotion(true);
  await review.reloadWithFixture(`(${installWidgetFixture.toString()})()`);
  await review.waitFor('Boolean(document.querySelector("[data-extension-widget=pi-todo-widget]"))');
  await review.assert('document.querySelectorAll("[data-extension-widget=pi-todo-widget] .pd-extension-widget-line").length === 4', 'The snapshot restores every visible Todo line');
  await review.assert(`(() => { const widget = document.querySelector('.pd-extension-widgets').getBoundingClientRect(), composer = document.querySelector('.pd-composer-shell').getBoundingClientRect(); return widget.bottom <= composer.top && Math.abs(widget.width - composer.width) < 2; })()`, 'The Todo widget sits above and aligns with the composer');
  await review.screenshot('pi-todo-above-editor');

  await review.evaluate(`window.__updateWidgets([
    { key: 'pi-todo-widget', placement: 'aboveEditor', lines: ['Todo 2/4 completed · rev 3', '✓ 阅读项目规则 #1', '✓ 适配插件的任务列表 #2 ← #1', '◐ 验证界面布局 #3', '<b>保持原始文本</b>'] },
    { key: 'plugin-note', placement: 'belowEditor', lines: ['附加说明', '无需终端组件也可以显示。'] }
  ])`);
  await review.waitFor('document.querySelectorAll(".pd-extension-widget").length === 2');
  await review.assert('!document.querySelector(".pd-extension-widget b") && document.querySelector("[data-extension-widget=pi-todo-widget]").textContent.includes("<b>保持原始文本</b>")', 'Plugin text is displayed literally without interpreting HTML');
  await review.assert(`document.querySelector('[data-widget-placement="belowEditor"]').getBoundingClientRect().top >= document.querySelector('.pd-composer-shell').getBoundingClientRect().bottom`, 'belowEditor is placed after the composer');
  await review.screenshot('extension-widgets-live-update');

  await review.viewport(420, 700);
  await review.evaluate(`window.__updateWidgets([{ key: 'pi-todo-widget', placement: 'aboveEditor', lines: ['Todo 0/25 completed', ...Array.from({ length: 25 }, (_, i) => '○ ' + (i + 1) + ' 检查长任务名称 ' + 'long-unbroken-task-name'.repeat(8))] }])`);
  await review.waitFor('document.querySelectorAll(".pd-extension-widget-line").length === 26');
  await review.assert(`(() => { const host=document.querySelector('.pd-extension-widgets'), box=host.getBoundingClientRect(), composer=document.querySelector('.pd-composer-shell').getBoundingClientRect(); return host.scrollHeight > host.clientHeight && box.height <= 180 && box.left >= 0 && box.right <= innerWidth && composer.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth; })()`, 'Large task lists scroll within a bounded panel and keep the composer on screen');
  await review.screenshot('pi-todo-narrow-long-list');

  await review.evaluate(`(() => { const f=window.__modelReview; f.emitAgent({ type:'extension-widgets', widgets:[], sessionId:'other-session', sessionPath:f.snapshot.sessionPath }); })()`);
  await review.assert('Boolean(document.querySelector("[data-extension-widget=pi-todo-widget]"))', 'An event from another session cannot clear the visible Todo list');
  await review.evaluate('window.__updateWidgets([])');
  await review.waitFor('!document.querySelector(".pd-extension-widgets")');
  await review.assert('Boolean(document.querySelector(".pd-composer-shell"))', 'Clearing the plugin widget leaves the composer usable');

  await review.evaluate(`(() => { const f=window.__modelReview; window.__updateWidgets([{key:'pi-todo-widget',placement:'aboveEditor',lines:['Todo 0/1 completed','○ Old session task']}]); f.emitAgent({...structuredClone(f.snapshot),type:'ready',sessionId:'new-session',sessionPath:f.snapshot.sessionPath+'.new',messages:[],historyTotal:0}); })()`);
  await review.waitFor('!document.querySelector(".pd-extension-widgets")');
  await review.screenshot('pi-todo-cleared-on-session-switch');
}
