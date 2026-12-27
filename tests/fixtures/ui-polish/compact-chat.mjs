// node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-polish/compact-chat.mjs --theme=light
function installConversation() {
  // Pin the former default split to exercise the original 360px stress case.
  for (const [panel, width] of [['sidebar', '274'], ['workbench', '420']]) {
    localStorage.setItem('pi-desktop.' + panel + '-width', width);
    localStorage.setItem('pi-desktop.' + panel + '-width.fixed', 'true');
  }
  const { snapshot } = window.__modelReview;
  const now = Date.now(), title = '首页加载速度';
  const answer = [
    '首页加载从 **2.4 秒** 降到 **1.6 秒**，主要收益来自图片和脚本。',
    '',
    '| 优化项 | 节省 | 具体做法 |',
    '| --- | ---: | --- |',
    '| 首屏图片 | 480 ms | 将首屏大图压缩为 WebP，并按窗口尺寸选择合适的分辨率，避免下载原图。 |',
    '| 图表脚本 | 260 ms | 只在用户打开统计面板时加载图表库。 |',
    '| 字体 | 60 ms | 预加载正文使用的常规字重。 |',
    '',
    '建议再用慢速网络试一次，检查图片加载时页面是否跳动。',
  ].join('\n');
  window.piDesktop.listSessions = async () => [{
    id: snapshot.sessionId, path: snapshot.sessionPath, name: title, firstMessage: title,
    modified: new Date(now).toISOString(), messageCount: 2,
  }];
  Object.assign(snapshot, {
    historyTotal: 2,
    runs: [{ id: 'speed', status: 'completed', startedAt: now - 9000, finishedAt: now - 1000 }],
    messages: [
      { id: 'q', runId: 'speed', order: 0, role: 'user', status: 'done', text: '这次首页为什么变快了？' },
      { id: 'a', runId: 'speed', order: 1, role: 'assistant', status: 'done', text: answer },
    ],
  });
  // Check what is copied without touching the system clipboard.
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.__copied = text; } } });
}

function measure() {
  const q = s => document.querySelector(s);
  const table = q('.pd-md-table-scroll');
  const bar = q('.pd-md-table-actions');
  const level = q('.pd-composer-thinking-trigger');
  const send = q('.pd-composer-actions > .pd-send-button');
  const label = q('.pd-composer-thinking-trigger .pd-composer-choice-label > span');
  const button = send.getBoundingClientRect();
  const hit = document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2);
  return {
    available: table.clientWidth, content: table.scrollWidth,
    overlap: Math.max(0, bar.getBoundingClientRect().bottom - q('.pd-md-table th').getBoundingClientRect().top),
    level: level.innerText.trim(), uncut: label.scrollWidth <= label.clientWidth + 1,
    canSend: level.getBoundingClientRect().right <= button.left && send.contains(hit),
    font: getComputedStyle(q('.pd-composer-shell > textarea')).fontSize,
  };
}

export default async function compactChat(review) {
  await review.waitFor('window.__modelReview?.ready && !!document.querySelector(".pd-empty-state")');
  await review.reducedMotion(true);
  await review.viewport(1234, 800);
  await review.assert(`(() => {
    const buttons = ['新建对话', '新建分组', '新建项目', '新建临时会话'].map(name =>
      document.querySelector('.pd-top-bar-new-session[aria-label="' + name + '"], .pd-sidebar-region button[aria-label="' + name + '"]'));
    return buttons.every(b => b && !b.textContent.trim() && b.querySelector('svg'))
      && new Set(buttons.map(b => b.querySelector('svg').innerHTML)).size === 4;
  })()`, 'Navigation actions have distinct icons, accessible names and no visible labels');
  await review.screenshot('start-icons');
  await review.reloadWithFixture(`(${installConversation.toString()})()`);
  await review.waitFor('!!document.querySelector(".pd-md-table th")');
  await review.click('.pd-conversation-tabs-btn');
  await review.waitFor('!!document.querySelector(".pd-workbench-tabstrip") && document.querySelector(".pd-chat-view-host").clientWidth < 525');
  await review.mouseMove(20, 380);
  const layout = `(${measure.toString()})()`;
  await review.record('compact table and input', layout);
  await review.screenshot('compact-table');
  await review.assert(`(() => { const m = ${layout}; return !m.overlap && m.available >= m.content - 1 && m.font === '15px' && m.level === '中' && m.uncut && m.canSend; })()`, 'Descriptions wrap without obscuring headers, effort or send');
  // At 1100px and below the workbench overlays the conversation.
  await review.viewport(1104, 800);
  await review.waitFor('document.querySelector(".pd-chat-view-host").clientWidth <= 360');
  await review.record('narrow toolbar', layout);
  await review.screenshot('narrow-toolbar');
  await review.assert(`(() => { const m = ${layout}; return !m.overlap && m.level === '中' && m.uncut && m.canSend; })()`, 'The narrow pane keeps the thinking level and send action visible');
  await review.clickText('.pd-md-table-actions button', '复制 CSV');
  await review.assert('window.__copied.split("\\r\\n").length === 4 && window.__copied.includes("480 ms,将首屏大图压缩为 WebP，并按窗口尺寸选择合适的分辨率，避免下载原图。")', 'Soft wrapping does not split exported values');
}
