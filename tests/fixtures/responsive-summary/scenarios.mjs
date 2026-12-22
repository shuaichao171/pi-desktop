// Owned renderer-only browser: no model calls, credentials or real projects.
function installSummaryFixture(messageCount = 12) {
    const f = window.__modelReview, now = Date.now();
    f.snapshot.messages = Array.from({ length: messageCount }, (_, index) => ({
      id: index === messageCount - 2 ? 'summary-user' : index === messageCount - 1 ? 'summary-answer' : `summary-message-${index}`,
      order: index, role: index % 2 ? 'assistant' : 'user', status: 'done', timestamp: now - (messageCount - index) * 60000,
      text: index === messageCount - 1 ? '已完成 13 项任务。你可以从摘要查看子智能体的历史记录。'
        : `第 ${index + 1} 条布局记录。\n\n` + '检查摘要展开和关闭时，消息内容平滑让出空间，滚动条仍然留在聊天窗格的右边。'.repeat(9),
    }));
    f.snapshot.historyTotal = messageCount;
    f.snapshot.subagentFleet = { source: 'codex', generatedAt: now, omittedRuns: 0, omittedChildren: 0,
      runs: Array.from({length:13}, (_, i) => ({ id: 'summary-agent-' + i, kind: 'subagent', label: 'Review task ' + (i + 1), state: 'complete', startedAt: now - 90000000, endedAt: now - 86400000 })) };
    window.piDesktop.getWorkspaceGitStatus = async () => ({ isRepository: true, branch: 'main', entries: [], ahead: 0, behind: 0, truncated: false });
    window.piDesktop.listSlashCommands = async () => [{ name: 'subagents-inspect-rpc', description: 'Inspect', source: 'builtin' }];
}

function installLayoutSampler() {
  window.__summaryLayout?.stop();
  const rect = selector => {
    const box = document.querySelector(selector)?.getBoundingClientRect();
    return box ? { left: box.left, right: box.right, width: box.width, height: box.height } : null;
  };
  const sample = () => {
    const list = rect('.pd-message-list');
    const card = document.querySelector('.pd-summary-dock .pd-summary-card')?.getBoundingClientRect();
    const coveredContent = list && card && Boolean(document.elementFromPoint(list.right - 2, card.top + 24)?.closest('.pd-summary-dock'));
    return {
      surface: rect('.pd-conversation-surface'), transcript: rect('.pd-transcript'),
      list, footer: rect('.pd-conversation-footer'),
      composer: rect('.pd-composer-shell'), card: rect('.pd-summary-dock .pd-summary-card'), coveredContent,
    };
  };
  let frame;
  const helper = window.__summaryLayout = {
    samples: [sample()],
    stop() { cancelAnimationFrame(frame); },
    summary() {
      const samples = [...this.samples, sample()];
      const first = samples[0], last = samples.at(-1);
      const intermediates = (part, metric = box => box.width) => {
        if (!first[part] || !last[part]) return 0;
        const min = Math.min(metric(first[part]), metric(last[part])), max = Math.max(metric(first[part]), metric(last[part]));
        return samples.filter(entry => entry[part] && metric(entry[part]) > min + 1 && metric(entry[part]) < max - 1).length;
      };
      return { first, last, frames: samples.length,
        scrollbarEdgeDrift: Math.max(...samples.map(entry => Math.abs(entry.transcript.right - entry.surface.right))),
        coveredContentFrames: samples.filter(entry => entry.coveredContent).length,
        listIntermediateFrames: intermediates('list'), composerIntermediateFrames: intermediates('composer', box => (box.left + box.right) / 2) };
    },
  };
  const tick = () => { helper.samples.push(sample()); frame = requestAnimationFrame(tick); };
  frame = requestAnimationFrame(tick);
}

export default async function responsiveSummary(review) {
  const scrollEdge = `(() => { const surface=document.querySelector('.pd-conversation-surface').getBoundingClientRect(); const scroller=document.querySelector('.pd-conversation-body.is-empty') ?? document.querySelector('.pd-transcript'); return Math.abs(surface.right-scroller.getBoundingClientRect().right)<=1; })()`;
  const noOverlap = `(() => {
    const card=document.querySelector('.pd-summary-dock .pd-summary-card').getBoundingClientRect();
    const content=document.querySelector('.pd-message-list') ?? document.querySelector('.pd-empty-state');
    const composer=document.querySelector('.pd-composer-shell').getBoundingClientRect();
    return content.getBoundingClientRect().right<=card.left+1 && composer.right<=card.left+1;
  })()`;
  const alignedDock = `(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const toolbar = rect('.pd-summary-toolbar.is-docked'), dock = rect('.pd-summary-dock');
    return Math.abs(toolbar.left - dock.left) <= 1 && Math.abs(toolbar.bottom - dock.top) <= 1
      && Math.abs(dock.bottom - rect('.pd-conversation-surface').bottom) <= 1
      && Math.abs(rect('.pd-summary-title').left - rect('.pd-summary-heading > span').left) <= 1;
  })()`;
  const finishMotion = async () => {
    await review.evaluate('Promise.race([Promise.allSettled(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished)), new Promise(resolve => setTimeout(resolve, 1500))])');
    await review.settle();
  };
  const checkLayout = async name => {
    await review.assert(scrollEdge, `${name}: the native conversation scrollbar stays at the pane's right edge`);
    await review.assert(noOverlap, `${name}: message and composer content leave room for the summary`);
    await review.assert(alignedDock, `${name}: the summary header and full-height rail share one left edge`);
    await review.assert('document.documentElement.scrollWidth <= innerWidth', `${name}: no horizontal page overflow`);
  };
  const checkAnimation = async name => {
    await finishMotion();
    await review.evaluate('window.__summaryLayout.stop()');
    await review.record(name, 'window.__summaryLayout.summary()');
    await review.assert('window.__summaryLayout.summary().scrollbarEdgeDrift <= 1', `${name}: the scrollbar does not drift during motion`);
    await review.assert('window.__summaryLayout.summary().coveredContentFrames === 0', `${name}: the appearing summary never intercepts the moving conversation`);
    await review.assert('window.__summaryLayout.summary().listIntermediateFrames >= 2 && window.__summaryLayout.summary().composerIntermediateFrames >= 2', `${name}: messages resize and the composer moves through intermediate frames`);
  };

  await review.reloadWithFixture(`(${installSummaryFixture.toString()})()`);
  await review.reducedMotion(true);
  await review.viewport(1800, 1000);
  await review.waitFor('Boolean(document.querySelector(".pd-summary-dock:not([hidden]) .pd-summary-card"))');
  await review.assert('document.querySelector(".pd-summary-dock").textContent.includes("13 完成")', 'Completed agents remain in the embedded summary');
  await review.assert('!document.querySelector(".pd-summary-popover")', 'Wide layout mounts only the embedded summary');
  await review.assert(`(() => { const transcript=document.querySelector('.pd-transcript'); return transcript.scrollHeight>transcript.clientHeight+100; })()`, 'The fixture has real overflowing conversation content');
  await checkLayout('Wide summary');
  await review.screenshot('summary-wide');
  await review.click('.pd-summary-disclosure');
  await review.assert('!document.querySelector(".pd-summary-subagents-trigger")', 'The subagent summary collapses independently');
  await review.click('.pd-summary-disclosure');
  await review.click('.pd-summary-subagents-trigger');
  await review.waitFor('Boolean(document.querySelector(".pd-fleet-sidepanel:not([aria-hidden=true])"))');
  await review.assert('!document.querySelector(".pd-summary-popover")', 'Navigating from the summary into a detail tab leaves the summary closed');
  await review.assert('document.querySelector("[data-fleet-group=active]").textContent.includes("0")', 'The active group retains its empty state');
  await review.assert('document.querySelectorAll("[data-fleet-group=finished] .pd-fleet-node-row").length === 10', 'History initially shows ten agents');
  await review.screenshot('summary-subagents');
  await review.click('.pd-fleet-show-more');
  await review.assert('document.querySelectorAll("[data-fleet-group=finished] .pd-fleet-node-row").length === 13', 'Show more reveals the remaining history');
  await review.evaluate('document.querySelector(".pd-fleet-sidepanel").focus()');
  await review.key('Escape');
  await review.assert(scrollEdge, 'The scrollbar remains at the pane edge after closing the subagent panel');
  await review.viewport(1000, 800);
  await review.waitFor('document.querySelector(".pd-summary-dock").hidden && !document.querySelector(".pd-summary-popover")');
  await review.assert(scrollEdge, 'The narrow layout keeps the transcript scrollbar at the pane edge');
  await review.click('.pd-conversation-summary-btn');
  await review.waitFor('Boolean(document.querySelector(".pd-summary-popover"))');
  await review.assert('!document.querySelector(".pd-summary-dock .pd-summary-card")', 'Narrow layout mounts only the requested popover');
  await review.assert('!document.querySelector(".pd-summary-title")', 'The dock heading does not displace narrow header controls');
  await review.screenshot('summary-narrow');
  await review.key('Escape');
  await review.viewport(1800, 1000);
  await review.waitFor('Boolean(document.querySelector(".pd-summary-dock:not([hidden]) .pd-summary-card"))');
  await checkLayout('Restored wide summary');
  const rect = await review.evaluate(`(() => { const r=document.querySelector('[data-message-id="summary-answer"]').getBoundingClientRect(); return {x:r.left+40,y:r.top+20}; })()`);
  await review.mouseMove(rect.x, rect.y);
  await review.assert('Boolean(document.querySelector("[data-message-id=summary-answer] time[datetime]"))', 'The message exposes its actual timestamp');
  await review.screenshot('message-hover-time');

  // Record real animation frames instead of checking only the settled endpoints.
  await review.reducedMotion(false);
  await review.evaluate(`(${installLayoutSampler.toString()})()`);
  await review.click('.pd-conversation-summary-btn');
  await checkAnimation('summary-close-motion');
  await review.assert('document.querySelector(".pd-conversation-summary-btn").getAttribute("aria-expanded") === "false"', 'Closing the summary restores the full conversation width');
  await review.evaluate(`(${installLayoutSampler.toString()})()`);
  await review.click('.pd-conversation-summary-btn');
  await checkAnimation('summary-open-motion');
  await checkLayout('Animated open summary');
  await review.screenshot('summary-animated-open');

  // A long history renders absolute virtual rows, which must inherit the same
  // content width while keeping the original native scroll element.
  await review.reducedMotion(true);
  await review.reloadWithFixture(`(${installSummaryFixture.toString()})(80)`);
  await review.waitFor('Boolean(document.querySelector(".pd-virtual-row")) && Boolean(document.querySelector(".pd-summary-dock .pd-summary-card"))');
  await checkLayout('Virtualized history');
  await review.assert(`(() => { const card=document.querySelector('.pd-summary-dock .pd-summary-card').getBoundingClientRect(); return [...document.querySelectorAll('.pd-virtual-row')].every(row=>row.getBoundingClientRect().right<=card.left+1); })()`, 'Virtual rows cannot extend underneath the summary');
  await review.click('.pd-conversation-summary-btn');
  await review.assert(scrollEdge, 'Virtualized history keeps its scrollbar position when the summary closes');
  await review.click('.pd-conversation-summary-btn');
  await checkLayout('Virtualized history reopened');
  await review.screenshot('summary-virtualized');

  // Empty drafts scroll their body instead of their transcript in short windows.
  await review.viewport(1800, 400);
  await review.reloadWithFixture(`(${installSummaryFixture.toString()})(0)`);
  await review.waitFor('Boolean(document.querySelector(".pd-conversation-body.is-empty")) && Boolean(document.querySelector(".pd-summary-dock .pd-summary-card"))');
  await checkLayout('Short empty conversation');
  await review.assert(`(() => { const body=document.querySelector('.pd-conversation-body'), surface=document.querySelector('.pd-conversation-surface'); return Math.abs(body.getBoundingClientRect().right-surface.getBoundingClientRect().right)<=1; })()`, 'The empty draft body also keeps its scrollbar at the pane edge');
  await review.screenshot('summary-empty-short');
  await review.viewport(1000, 600);
  await review.waitFor('document.querySelector(".pd-summary-dock").hidden');
  await review.assert(scrollEdge, 'Resizing an empty conversation removes the reserved width without moving its scrollbar');

  await review.viewport(1480, 820);
  await review.reloadWithFixture(`(() => {
    (${installSummaryFixture.toString()})(2);
    const f = window.__modelReview;
    f.snapshot.messages[0].text = '分析模型配置与切换流程';
    f.snapshot.messages[1].text = '已核对模型列表、配置迁移、上下文窗口和切换后的请求参数。';
    f.snapshot.subagentFleet.runs.length = 4;
    f.mcpServers = ['GitHub', '网页搜索'].map(name => ({ id: name, name, enabled: true, transport: 'http', scope: 'user', status: 'connected', tools: [] }));
    window.piDesktop.getWorkspaceGitStatus = async () => ({ isRepository: false, entries: [] });
  })()`);
  await review.waitFor('document.querySelector(".pd-summary-dock .pd-summary-repository-trigger")?.textContent === "project未使用 Git" && document.querySelectorAll(".pd-summary-source").length === 2');
  await checkLayout('Project without a Git branch');
  await review.assert('document.querySelector(".pd-summary-new-side-chat").textContent === "新建侧边聊天"', 'A new conversation offers to start a side chat');
  await review.assert('[...document.querySelectorAll(".pd-summary-source")].every(row => row.querySelector("svg") && row.title.includes("已连接"))', 'Source icons keep the connection status available on hover');
  await review.screenshot('summary-sections');
  await review.viewport(960, 700);
  await review.click('.pd-conversation-summary-btn');
  await review.click('.pd-summary-popover .pd-summary-new-side-chat');
  await review.waitFor(`!document.querySelector('.pd-summary-popover') && window.__modelReview.paneBounds?.[123]?.width > 250`);
  await review.assert(`(() => {
    const f = window.__modelReview, [owner] = f.calls.find(c => c.name === 'openSideChat').args;
    return owner.cwd === f.snapshot.cwd && owner.sessionId === f.snapshot.sessionId
      && !document.querySelector('.pd-split-pane-host') && Boolean(document.querySelector('.pd-workbench .pd-workbench-body [data-side-chat-pane="123"]'));
  })()`, 'The side chat opens inside the workbench for the current parent, never as an extra split column');
  await review.viewport(1480, 820);
  await review.evaluate(`(() => {
    const f = window.__modelReview; f.sideChats[0].title = '分析模型配置与切换流程'; f.sideChats[0].busy = true; f.emitSideChatChanged();
  })()`);
  await review.waitFor(`document.querySelector('[data-tab-kind="sidechat"] .pd-workbench-tab-label')?.textContent === '分析模型配置与切换流程'`);
  await review.click('.pd-conversation-summary-btn');
  await review.waitFor(`Boolean(document.querySelector('[data-side-chat-id="123"] .pd-session-spinner'))`);
  await review.click('.pd-summary-popover .pd-summary-new-side-chat');
  await review.waitFor(`window.__modelReview.paneBounds[123].width === 0 && window.__modelReview.paneBounds[124]?.width > 250`);
  await review.click('.pd-conversation-summary-btn');
  await review.click('[data-side-chat-id="123"]');
  await review.waitFor('window.__modelReview.paneBounds[123].width > 250 && window.__modelReview.paneBounds[124].width === 0');
  await review.assert('document.querySelectorAll(\'[data-tab-kind="sidechat"]\').length === 2', 'Selecting an existing side chat reuses its tab and hides the other native view');
  await review.click('.pd-workbench-tab.is-active .pd-workbench-tab-close');
  await review.waitFor('window.__modelReview.paneBounds[123].width === 0');
  await review.click('.pd-workbench-close');
  await review.waitFor(`document.querySelectorAll('.pd-summary-dock .pd-summary-side-chat').length === 2`);
  await review.mouseMove(450, 310);
  await review.settle(300);
  await review.screenshot('side-chats-summary');
  await review.click('[data-side-chat-id="123"]');
  await review.waitFor('window.__modelReview.paneBounds[123].width > 250');
  await review.assert('window.__modelReview.sideChats.length === 2', 'Closing and reopening a tab keeps both child histories');

  await review.viewport(460, 720);
  await review.reloadWithFixture(`(() => {
    const getInfo = window.piDesktop.getAppInfo;
    window.piDesktop.getAppInfo = async () => ({ ...await getInfo(), windowMode: 'pane', sideChat: true });
  })()`);
  await review.waitFor('Boolean(document.querySelector(".is-side-chat .pd-side-chat-empty"))');
  await review.assert('!document.querySelector(".pd-conversation-header") && document.querySelector(".pd-composer-shell").getBoundingClientRect().bottom > 600', 'The child has a bottom composer and uses the tab bar as its header');
  await review.screenshot('side-chat-child');
}

if (process.argv.includes('--check')) {
  let expressions = 0;
  const compile = source => { new Function(source); expressions++; };
  const noop = async () => {};
  await responsiveSummary({
    reloadWithFixture: async source => compile(source), waitFor: async source => compile(source),
    evaluate: async source => { compile(source); return { x: 100, y: 100 }; },
    assert: async source => compile(source), record: async (_name, source) => compile(source),
    reducedMotion: noop, viewport: noop, screenshot: noop, click: noop, key: noop, mouseMove: noop, settle: noop,
  });
  console.log(`Prepared ${expressions} responsive-summary expressions; no browser launched.`);
}
