// Built renderer, owned headless browser and isolated bridge; no real projects or model calls.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../responsive-summary/workbench.mjs
function installSummaryWorkbenchFixture() {
  localStorage.removeItem('pi-desktop.workbench-tabs.v1');
  localStorage.setItem('pi-desktop.workbench-width', '420');
  const fixture = window.__modelReview, now = Date.now();
  fixture.snapshot.messages = Array.from({ length: 14 }, (_, index) => ({
    id: `summary-tabs-message-${index}`, order: index, role: index % 2 ? 'assistant' : 'user',
    status: 'done', timestamp: now - (14 - index) * 60000,
    text: `第 ${index + 1} 条标签页布局记录。\n\n` + '摘要和标签页应该共享右侧空间，开关面板时消息不应反复换行，已经关闭的摘要也不应自行展开。'.repeat(8),
  }));
  fixture.snapshot.historyTotal = fixture.snapshot.messages.length;
  fixture.snapshot.messages[0].text = '核对模型配置和切换流程';
  fixture.mcpServers = ['GitHub', '网页搜索'].map(name => ({ id: name, name, enabled: true, transport: 'http', scope: 'user', status: 'connected', tools: [] }));
  fixture.snapshot.subagentFleet = { source: 'codex', generatedAt: now, omittedRuns: 0, omittedChildren: 0,
    runs: ['complete', 'running', 'running', 'running'].map((state, i) => ({
      id: 'summary-tabs-agent-' + i, kind: 'subagent', label: 'Layout review ' + i, state,
      startedAt: now - 90000, ...(state === 'complete' ? { endedAt: now - 60000 } : {}),
    })) };
  window.piDesktop.getWorkspaceGitStatus = async () => ({ isRepository: true, branch: 'main', entries: [], ahead: 0, behind: 0, truncated: false });
  window.piDesktop.listSlashCommands = async () => [{ name: 'subagents-inspect-rpc', description: 'Inspect fixture agents', source: 'builtin' }];
}

// Keep actual frame samples: settled screenshots alone miss a summary releasing
// 300px halfway through the workbench's own width transition.
function installSummaryWorkbenchSampler() {
  window.__summaryTabsMotion?.stop();
  const startedAt = performance.now();
  const sample = () => {
    const surface = document.querySelector('.pd-conversation-surface')?.getBoundingClientRect();
    const list = document.querySelector('.pd-message-list')?.getBoundingClientRect();
    const transcript = document.querySelector('.pd-transcript')?.getBoundingClientRect();
    const card = document.querySelector('.pd-summary-dock:not([hidden]) .pd-summary-card')?.getBoundingClientRect();
    return {
      ms: performance.now() - startedAt,
      listWidth: list?.width ?? null,
      scrollbarDrift: surface && transcript ? Math.abs(surface.right - transcript.right) : null,
      coveredContent: Boolean(list && card && document.elementFromPoint(list.right - 2, card.top + 24)?.closest('.pd-summary-dock')),
      competingRails: Boolean(card && document.querySelector('.pd-workbench.is-open')),
      floatingSummary: Boolean(document.querySelector('.pd-summary-popover')),
      pageOverflow: document.documentElement.scrollWidth > innerWidth,
    };
  };
  let frame;
  const motion = window.__summaryTabsMotion = {
    samples: [sample()],
    stop() { cancelAnimationFrame(frame); },
    summary() {
      const samples = [...this.samples, sample()];
      let previous = null, direction = 0, reversals = 0;
      for (const entry of samples) {
        if (!Number.isFinite(entry.listWidth)) continue;
        if (previous !== null && Math.abs(entry.listWidth - previous) > 1) {
          const nextDirection = Math.sign(entry.listWidth - previous);
          if (direction && direction !== nextDirection) reversals++;
          direction = nextDirection;
        }
        previous = entry.listWidth;
      }
      return { frames: samples.length, elapsed: samples.at(-1).ms, reversals,
        coveredFrames: samples.filter(entry => entry.coveredContent).length,
        competingFrames: samples.filter(entry => entry.competingRails).length,
        floatingFrames: samples.filter(entry => entry.floatingSummary).length,
        overflowFrames: samples.filter(entry => entry.pageOverflow).length,
        scrollbarDrift: Math.max(...samples.map(entry => entry.scrollbarDrift ?? 0)), samples };
    },
  };
  const tick = () => { motion.samples.push(sample()); frame = requestAnimationFrame(tick); };
  frame = requestAnimationFrame(tick);
}

export default async function summaryWorkbench(review) {
  const docked = 'Boolean(document.querySelector(".pd-summary-dock:not([hidden]) .pd-summary-card"))';
  const tabsOpen = 'Boolean(document.querySelector(".pd-workbench.is-open"))';
  const popover = 'Boolean(document.querySelector(".pd-summary-popover:not(.is-closing)"))';
  const floatingInChat = `(() => {
    const rect = selector => document.querySelector(selector)?.getBoundingClientRect();
    const card = rect('.pd-summary-popover:not(.is-closing)'), chat = rect('.pd-conversation-surface');
    return card && !document.querySelector('.pd-summary-title') && card.left >= chat.left
      && Math.abs(chat.right - card.right - 10) <= 1 && Math.abs(card.top - chat.top - 8) <= 1
      && card.bottom <= chat.bottom && card.right < rect('.pd-workbench').left;
  })()`;
  const activeKind = kind => `document.querySelector('.pd-workbench-tab.is-active')?.dataset.tabKind === ${JSON.stringify(kind)}`;
  const finishMotion = async () => {
    await review.evaluate('Promise.race([Promise.allSettled(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity).map(animation => animation.finished)), new Promise(resolve => setTimeout(resolve, 1200))])');
    await review.settle();
  };
  const assertLayout = async label => {
    await review.assert('document.documentElement.scrollWidth <= innerWidth', `${label}: no horizontal page overflow`);
    await review.assert(`!(${tabsOpen}) || !(${docked})`, `${label}: tabs and the summary never reserve two right rails`);
    await review.assert(`(() => {
      const surface=document.querySelector('.pd-conversation-surface').getBoundingClientRect();
      const transcript=document.querySelector('.pd-transcript').getBoundingClientRect();
      return Math.abs(surface.right-transcript.right)<=1;
    })()`, `${label}: the native scrollbar remains at the chat edge`);
  };
  const measureToggle = async (selector, label) => {
    await finishMotion();
    await review.evaluate(`(${installSummaryWorkbenchSampler.toString()})()`);
    await review.click(selector);
    await review.evaluate('new Promise(resolve => setTimeout(resolve, 650))');
    await review.evaluate('window.__summaryTabsMotion.stop()');
    await review.record(label, 'window.__summaryTabsMotion.summary()');
    await review.assert(`(() => {
      const motion=window.__summaryTabsMotion.summary();
      return motion.frames >= 10 && motion.elapsed >= 600 && motion.reversals === 0
        && motion.coveredFrames === 0 && motion.competingFrames === 0 && motion.floatingFrames === 0
        && motion.overflowFrames === 0 && motion.scrollbarDrift <= 1;
    })()`, `${label}: actual frames have no width reversal, floating summary, overlapping rails or scrollbar drift`);
    await assertLayout(label);
  };
  const assertPopupGeometry = async label => {
    await review.evaluate(`window.__summaryTabsBefore = {
      pane: document.querySelector('.pd-workbench').getBoundingClientRect().width,
      chat: document.querySelector('.pd-message-list').getBoundingClientRect().width,
      active: document.querySelector('.pd-workbench-tab.is-active').dataset.tabKind,
    }`);
    await review.click('.pd-conversation-summary-btn');
    await review.waitFor(popover);
    await finishMotion();
    await review.assert(floatingInChat, `${label}: the card stays within the chat, clear of the tabs`);
    await review.assert(`(() => {
      const before=window.__summaryTabsBefore;
      return Boolean(document.querySelector('.pd-workbench.is-open'))
        && Math.abs(before.pane-document.querySelector('.pd-workbench').getBoundingClientRect().width)<=1
        && Math.abs(before.chat-document.querySelector('.pd-message-list').getBoundingClientRect().width)<=1
        && document.querySelector('.pd-workbench-tab.is-active').dataset.tabKind===before.active;
    })()`, `${label}: reading the summary preserves the active tab and both pane widths`);
    await assertLayout(label);
  };

  await review.viewport(1800, 1000);
  await review.reducedMotion(false);
  await review.reloadWithFixture(`(${installSummaryWorkbenchFixture.toString()})()`);
  await review.waitFor(docked);
  await review.assert('!matchMedia("(prefers-reduced-motion: reduce)").matches', 'Layout motion is enabled for this regression');
  await review.screenshot('summary-tabs-before');
  await measureToggle('.pd-conversation-tabs-btn', 'summary-tabs-open-motion');
  await review.waitFor(activeKind('launcher'));
  await review.assert(`!(${docked})`, 'Opening tabs explicitly releases the summary rail');
  await review.assert(`!(${popover}) && document.querySelector(".pd-conversation-summary-btn").getAttribute("aria-expanded") === "false"`, 'Opening tabs leaves messages unobstructed and the summary available on demand');
  await review.screenshot('summary-tabs-handoff');
  await assertPopupGeometry('Explicit summary beside the launcher');
  await review.assert('Boolean(document.activeElement.closest(".pd-summary-popover"))', 'Manually opening the summary moves keyboard focus into it');
  await review.viewport(1440, 820);
  await finishMotion();
  await review.assert(floatingInChat, 'The floating summary follows the resized conversation');
  await review.assert('document.querySelectorAll(".pd-summary-popover .pd-subagent-avatar").length === 3 && document.querySelector(".pd-summary-agent-counts").textContent.includes("1 完成")', 'Only active agent avatars appear next to the running count while a separate total shows completed work');
  await review.screenshot('summary-tabs-resized-popover');
  await review.viewport(1800, 1000);

  await review.clickText('.pd-workbench-launcher-card', '新建页面');
  await review.waitFor(activeKind('page'));
  await review.assert(`!(${popover})`, 'Interacting with the workbench dismisses the floating summary');
  await review.fill('.pd-workbench-page-title', '布局检查.md');
  await review.fill('.pd-workbench-page-editor', '# 保留草稿\n\n摘要与标签页切换不会重建这份草稿。');
  await review.evaluate('void (window.__summaryTabsEditor = document.querySelector(".pd-workbench-page-editor"))');
  await assertPopupGeometry('Summary beside an open page');
  await review.screenshot('summary-tabs-popover');
  await review.click('.pd-summary-popover .pd-summary-repository-trigger');
  await review.click('[data-summary-action="changes"]');
  await review.waitFor(activeKind('git'));
  await review.assert(`!(${popover}) && !(${docked})`, 'Summary changes opens the Git tab and closes the floating summary');
  await review.click('.pd-conversation-summary-btn');
  await review.waitFor(popover);
  await review.click('.pd-summary-popover .pd-summary-subagents-trigger');
  await review.waitFor(activeKind('subagents'));
  await review.assert(`!(${popover}) && !(${docked})`, 'Summary agents opens the agents tab without a second rail');
  await review.click('[data-tab-kind="page"] .pd-workbench-tab-main');
  await review.assert('window.__summaryTabsEditor === document.querySelector(".pd-workbench-page-editor") && window.__summaryTabsEditor.value.includes("不会重建这份草稿")', 'Summary navigation preserves the mounted page editor and its draft');
  await measureToggle('.pd-workbench-close', 'summary-tabs-close-motion');
  await review.waitFor(docked);

  // The old independent width check left both rails visible on very wide windows.
  await review.viewport(2200, 1000);
  await measureToggle('.pd-conversation-tabs-btn', 'summary-tabs-ultrawide-open');
  await review.assert('document.querySelector(".pd-conversation-surface").getBoundingClientRect().width >= 1096', 'The ultrawide chat can independently pass the old summary breakpoint');
  await review.assert(`!(${popover}) && (${tabsOpen})`, 'Even ultrawide windows keep the summary closed when tabs open');
  await assertPopupGeometry('Ultrawide summary popover');
  await review.screenshot('summary-tabs-ultrawide');
  await review.key('Escape');
  await review.waitFor(`!(${popover}) && (${tabsOpen})`);
  const grip = await review.evaluate(`(() => { const rect=document.querySelector('.pd-workbench-resize').getBoundingClientRect(); return { x:rect.left+rect.width/2, y:rect.top+rect.height/2 }; })()`);
  await review.mouseDown(grip.x, grip.y);
  await review.mouseMove(grip.x - 160, grip.y, 8);
  await review.mouseUp();
  await finishMotion();
  await review.assert(`!(${docked}) && document.querySelector('.pd-workbench-resize').getAttribute('aria-valuenow') === '580'`, 'Dragging the tabs wider keeps the summary rail suppressed');
  await review.click('.pd-workbench-close');
  await finishMotion();
  await review.waitFor(docked);

  // A user dismissal is an explicit preference, not a temporary breakpoint state.
  await review.click('.pd-conversation-summary-btn');
  await finishMotion();
  await review.assert(`!(${docked})`, 'The user can hide the automatic summary');
  for (const width of [1800, 1440]) {
    await review.viewport(width, 1000);
    await measureToggle('.pd-conversation-tabs-btn', `summary-tabs-dismissed-open-${width}`);
    await review.assert(`!(${popover})`, 'A manually dismissed rail cannot leave an automatic card');
    await measureToggle('.pd-workbench-close', `summary-tabs-dismissed-close-${width}`);
    await review.assert(`!(${docked}) && !(${popover})`, `At ${width}px, closing tabs does not resurrect a dismissed summary`);
  }
  await review.viewport(1000, 800);
  await review.click('.pd-conversation-summary-btn');
  await review.waitFor(popover);
  await review.click('.pd-conversation-tabs-btn');
  await review.waitFor(tabsOpen);
  await finishMotion();
  await review.assert(`!(${popover}) && !(${docked})`, 'Opening overlay tabs closes a previously open narrow summary');
  await assertLayout('Narrow overlay tabs');
  await review.screenshot('summary-tabs-narrow');
  await review.click('.pd-workbench-close');
  await finishMotion();
  await review.viewport(1800, 1000);
  await finishMotion();
  await review.assert(`!(${docked}) && !(${popover})`, 'Narrow-to-wide resizing also preserves the explicit summary dismissal');
  await review.click('.pd-conversation-summary-btn');
  await finishMotion();
  await review.waitFor(docked);
  await assertLayout('Explicitly restored summary');
  await review.screenshot('summary-tabs-restored');
}

if (process.argv.includes('--check')) {
  let expressions = 0;
  const compile = source => { new Function(source); expressions++; };
  const noop = async () => {};
  await summaryWorkbench({
    reloadWithFixture: async source => compile(source), waitFor: async source => compile(source),
    evaluate: async source => { compile(source); return { x: 100, y: 100 }; },
    assert: async source => compile(source), record: async (_name, source) => compile(source),
    reducedMotion: noop, viewport: noop, screenshot: noop, click: noop, clickText: noop,
    fill: noop, key: noop, mouseDown: noop, mouseMove: noop, mouseUp: noop, settle: noop,
  });
  console.log(`Prepared ${expressions} summary/workbench expressions; no browser launched.`);
}
