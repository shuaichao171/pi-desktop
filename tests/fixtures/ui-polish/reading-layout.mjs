// Renderer-only layout checks. Run in each theme with --theme=light or --theme=dark.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-polish/reading-layout.mjs
function installReadingFixture(withMessages, large = false) {
  const fixture = window.__modelReview;
  fixture.mcpServers = fixture.mcpServers.filter(server => server.status === 'connected');
  window.piDesktop.getWorkspaceGitStatus = async () => ({ isRepository: true, branch: 'main', entries: [], truncated: false });
  if (large) {
    localStorage.setItem('pi-desktop.ui-font-size.v1', '18');
    localStorage.setItem('pi-desktop.code-font-size.v1', '16');
  }
  if (!withMessages) return;
  const { snapshot } = fixture;
  const title = '待办列表的筛选逻辑';
  const now = Date.now();
  window.piDesktop.listSessions = async () => [{
    id: snapshot.sessionId, path: snapshot.sessionPath, name: title, firstMessage: title,
    modified: new Date(now).toISOString(), messageCount: 2,
  }];
  const answer = [
    '可以保留完整的任务列表，只在显示时筛选。这样切换视图时，**已完成的任务仍会保留**。',
    '',
    '## 筛选规则',
    '',
    '1. 默认显示全部任务，保持原来的顺序。',
    '2. 切到「待完成」时，隐藏 `done` 为真的项目。',
    '',
    '```ts',
    'const visibleTasks = showAll',
    '  ? tasks',
    '  : tasks.filter(task => !task.done);',
    '```',
    '',
    '| 任务 | 状态 | 待完成视图 |',
    '| --- | --- | --- |',
    '| 整理需求 | 已完成 | 隐藏 |',
    '| 绘制界面 | 待完成 | 显示 |',
  ].join('\n');
  Object.assign(snapshot, {
    historyTotal: 2,
    runs: [{ id: 'reading', status: 'completed', startedAt: now - 9000, finishedAt: now - 1000 }],
    messages: [
      { id: 'question', runId: 'reading', order: 0, role: 'user', status: 'done', text: '待办列表怎么切换「全部」和「待完成」？给我一个简单的例子。' },
      { id: 'answer', runId: 'reading', order: 1, role: 'assistant', status: 'done', text: answer },
    ],
  });
}

function measureLayout() {
  const rect = selector => document.querySelector(selector)?.getBoundingClientRect();
  const size = selector => {
    const node = document.querySelector(selector);
    return node ? parseFloat(getComputedStyle(node).fontSize) : null;
  };
  const surface = rect('.pd-conversation-surface');
  const mark = rect('.pd-empty-mark');
  const title = rect('.pd-empty-state h1');
  const composer = rect('.pd-composer-shell');
  const dock = rect('.pd-summary-dock:not([hidden])');
  const transcript = document.querySelector('.pd-transcript');
  return {
    pageFits: document.documentElement.scrollWidth <= innerWidth && transcript.scrollWidth <= transcript.clientWidth + 1,
    composerFits: composer.top >= surface.top && composer.bottom <= surface.bottom + 1
      && composer.left >= surface.left && composer.right <= (dock?.left ?? surface.right) + 1,
    centered: Math.abs(composer.left + composer.right - surface.left - surface.right) <= 3,
    markAbove: Boolean(mark && title && mark.height > 0 && mark.top >= surface.top
      && mark.bottom <= title.top && title.bottom <= composer.top),
    docked: Boolean(dock?.width),
    prose: size('.pd-markdown p'), user: size('.pd-user-bubble p'),
    heading: size('.pd-markdown h2'), code: size('.pd-code-block-body code'),
  };
}

export default async function readingLayout(review) {
  const measure = `(${measureLayout.toString()})()`;
  const trigger = '.pd-conversation-summary-btn';
  await review.waitFor('window.__modelReview?.ready === true && Boolean(document.querySelector(".pd-activity-bar"))');
  await review.reducedMotion(true);
  async function capture(name, condition) {
    await review.settle();
    await review.record(name, measure);
    await review.screenshot(name);
    await review.assert(`(() => { const m = ${measure}; return m.pageFits && m.composerFits && (${condition}); })()`, name + ' keeps content and input visible at the expected sizes');
  }

  await review.viewport(1440, 900);
  await review.reloadWithFixture(`(${installReadingFixture.toString()})(false)`);
  await review.waitFor('Boolean(document.querySelector(".pd-empty-mark") && document.querySelector(".pd-composer-shell textarea:enabled"))');
  const empty = 'm.markAbove && m.centered && !m.docked';
  await capture('reading-empty-wide', empty);
  await review.viewport(680, 520);
  await capture('reading-empty-small', empty);
  await review.viewport(1440, 900);
  await review.click(trigger);
  await review.waitFor(`document.querySelector('${trigger}').getAttribute('aria-expanded') === 'true' && Boolean(document.querySelector('.pd-summary-card'))`);
  await review.mouseMove(20, 380);
  await capture('reading-empty-summary', 'm.markAbove');

  const loadAnswer = async large => {
    await review.reloadWithFixture(`(${installReadingFixture.toString()})(true, ${large})`);
    await review.waitFor('Boolean(document.querySelector(".pd-user-bubble p") && document.querySelector(".pd-markdown li") && document.querySelector(".pd-markdown table") && document.querySelector(".pd-code-block-body code"))');
  };
  const normal = 'm.prose === 15 && m.user === 15 && m.heading > m.prose && m.code === 12';
  await loadAnswer(false);
  await review.waitFor('Boolean(document.querySelector(".pd-summary-dock .pd-summary-card"))');
  await capture('reading-answer-wide', normal + ' && m.docked');
  await review.viewport(680, 520);
  await review.evaluate('void (document.querySelector(".pd-transcript").scrollTop = 0)');
  await capture('reading-answer-small', normal + ' && !m.docked');
  await loadAnswer(true);
  await capture('reading-answer-large-font', 'm.prose > 15 && m.user > 15 && m.code === 16 && !m.docked');
}
