// node tests/fixtures/model-settings/run.mjs --run --scenario=../window-resize/auto-width.mjs
function installConversation(reset) {
  const f = window.__modelReview;
  const cwd = 'C:/demo/Nimbus';
  const now = Date.now();
  const rows = ['首页加载速度', '优化站内搜索', '统一暗色模式下的工具栏图标', '整理发布说明', '表单自动保存', '检查无障碍标签'].map((name, i) => ({
    id: 'demo-' + i, path: cwd + '/chat-' + i + '.jsonl', name, firstMessage: name,
    modified: new Date(now - [0, 17, 62, 131, 182, 245][i] * 60000).toISOString(), messageCount: 2,
  }));
  window.piDesktop.listWorkspaces = async () => [cwd];
  window.piDesktop.listConversationWorkspaces = async () => [];
  window.piDesktop.listSessions = async path => path === cwd ? structuredClone(rows) : [];
  window.piDesktop.getDefaultWorkspace = async () => cwd;
  window.piDesktop.getWorkspaceGitStatus = async () => ({
    isRepository: true, branch: 'main', entries: [{ path: 'src/home.ts', status: ' M' }, { path: 'src/styles.css', status: ' M' }], truncated: false,
  });
  const messages = [
    { id: 'question', order: 0, role: 'user', text: '这次首页为什么变快了？', status: 'done' },
    { id: 'answer', order: 1, role: 'assistant', status: 'done', text: [
      '首页加载从 **2.4 秒** 降到 **1.6 秒**，主要得益于图片和脚本优化。', '',
      '| 优化项 | 节省 | 具体做法 |', '| --- | ---: | --- |',
      '| 首屏图片 | 480 ms | 转为 WebP，按窗口尺寸加载合适的分辨率。 |',
      '| 图表脚本 | 260 ms | 只在打开数据面板时加载图表库。 |',
      '| 字体 | 60 ms | 只预加载正文用到的字重。 |', '',
      '建议再用慢速网络测试一次，检查图片加载时页面是否跳动。',
    ].join('\n') },
  ];
  Object.assign(f.snapshot, { cwd, sessionId: rows[0].id, sessionPath: rows[0].path, messages, historyTotal: 2, runs: [], activities: [] });
  localStorage.setItem('pi-desktop.workbench-open', 'true');
  if (reset) {
    // A previous release saved these widths on startup without any user action.
    localStorage.setItem('pi-desktop.sidebar-width', '274');
    localStorage.setItem('pi-desktop.workbench-width', '420');
    localStorage.removeItem('pi-desktop.sidebar-width.fixed');
    localStorage.removeItem('pi-desktop.workbench-width.fixed');
  }
}

export default async function autoWidth(review) {
  const measure = async (left, center, right) => {
    const sizes = await review.evaluate(`['.pd-sidebar', '.pd-chat-view-host', '.pd-workbench'].map(s => Math.round(document.querySelector(s).getBoundingClientRect().width))`);
    if (sizes.join() !== [left, center, right].join()) throw new Error(`Unexpected pane widths: ${sizes} instead of ${left},${center},${right}`);
    await review.assert(`Number(document.querySelector('.pd-sidebar-resize').getAttribute('aria-valuenow')) === ${left}
      && Number(document.querySelector('.pd-workbench-resize').getAttribute('aria-valuenow')) === ${right}
      && document.documentElement.scrollWidth <= innerWidth`, 'Both accessible separators track the displayed widths');
  };
  const load = async reset => {
    await review.reloadWithFixture(`(${installConversation.toString()})(${reset})`);
    await review.waitFor('!!document.querySelector(".pd-md-table table") && !!document.querySelector(".pd-workbench-launcher-list")');
    await review.mouseMove(530, 15);
    await review.settle();
  };
  await review.reducedMotion(true);
  await review.viewport(1160, 768);
  await load(true);
  await measure(232, 558, 320);
  await review.screenshot('auto-three-columns');
  await review.viewport(1440, 900);
  await measure(274, 696, 420);
  await review.screenshot('wide-three-columns');
  await review.viewport(1160, 768);
  await review.click('.pd-workbench-close');
  await review.waitFor('document.querySelector(".pd-sidebar").getBoundingClientRect().width === 274');
  await review.click('.pd-conversation-tabs-btn');
  await measure(232, 558, 320);
  // Drag from the displayed size, not the preferred wide-window size.
  for (const [selector, delta] of [['.pd-sidebar-resize', 42], ['.pd-workbench-resize', -100]]) {
    const x = await review.evaluate(`(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return r.x + r.width/2; })()`);
    await review.mouseDown(x, 210);
    await review.mouseMove(x + delta, 210, 3);
    await review.mouseUp();
  }
  await measure(274, 416, 420);
  await load(false);
  await measure(274, 416, 420);
  await review.evaluate("document.querySelector('.pd-sidebar-resize').focus()");
  await review.key('Enter');
  await measure(232, 458, 420);
  await review.key('ArrowRight');
  await measure(248, 442, 420);
  await review.key('Enter');
  await review.evaluate("document.querySelector('.pd-workbench-resize').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))");
  await measure(232, 558, 320);
  await load(false);
  await measure(232, 558, 320);
}
