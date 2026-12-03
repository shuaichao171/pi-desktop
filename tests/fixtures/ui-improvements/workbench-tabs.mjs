// Run after build: node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-improvements/workbench-tabs.mjs
// Built renderer, isolated fixture and same-origin static preview only; no model or workspace writes.
function installTabsFixture() {
  localStorage.removeItem('pi-desktop.workbench-tabs.v1');
  localStorage.setItem('pi-desktop.workbench-width', '420');
  const f = window.__modelReview;
  window.piDesktop.listSlashCommands = async () => [{ name: 'subagents-inspect-rpc', description: 'Inspect fixture agent', source: 'extension' }];
  window.piDesktop.executeSlashCommand = async ({ name, args }) => {
    if (name !== 'subagents-inspect-rpc') throw new Error(`Unexpected fixture control: ${name}`);
    const [requestId, asyncId] = args.split(' ');
    f.emitAgent({ type: 'subagent-inspect', reply: { requestId, asyncId, task: '检查多个侧栏页面的独立状态。', messages: [{ role: 'assistant', text: '**标签页检查**：页面草稿和网页浏览状态均应保留。' }] } });
  };
  f.snapshot.messages = [{ id: 'tabs-prompt', order: 0, role: 'user', text: '侧栏可以打开多个标签，分别展示子代理、页面和网页。', status: 'done' }];
  f.snapshot.historyTotal = 1;
}

export default async function workbenchTabsScenario(review) {
  await review.reloadWithFixture(`(${installTabsFixture.toString()})()`);
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  const activeKind = kind => `document.querySelector('.pd-workbench-tab.is-active')?.dataset.tabKind === ${JSON.stringify(kind)}`;
  const newTab = async () => {
    await review.click('.pd-workbench-tab-add');
    await review.waitFor(activeKind('launcher'));
  };
  const createPage = async (id, title, content = '') => {
    await review.clickText('.pd-workbench-launcher-card', '新建页面');
    await review.waitFor(activeKind('page'));
    await review.evaluate(`(() => {
      document.querySelector('.pd-workbench-tab.is-active').dataset.reviewTab = ${JSON.stringify(id)};
      [...document.querySelectorAll('.pd-workbench-page')].find(e => e.getClientRects().length).dataset.reviewPage = ${JSON.stringify(id)};
    })()`);
    if (title) await review.fill(`[data-review-page="${id}"] .pd-workbench-page-title`, title);
    if (content) await review.fill(`[data-review-page="${id}"] .pd-workbench-page-editor`, content);
  };
  const selectPage = id => review.click(`[data-review-tab="${id}"] .pd-workbench-tab-main`);

  await review.click('.pd-conversation-tabs-btn');
  await review.waitFor(activeKind('launcher'));
  await review.assert('Boolean(document.querySelector(".pd-workbench-tab-add"))', 'New-tab action is available even with a single launcher');
  const firstDraft = '# 页面甲\n\n' + Array.from({ length: 70 }, (_, i) => `第 ${i + 1} 行：保留页面的内容与阅读位置。`).join('\n\n');
  await createPage('a', '页面甲.md', firstDraft);
  await review.clickText('[data-review-page="a"] .pd-workbench-page-mode button', '预览');
  await review.evaluate('window.__tabsPageA = document.querySelector("[data-review-page=a]"); document.querySelector("[data-review-page=a] .pd-workbench-page-preview").scrollTop = 220');
  await newTab();
  await createPage('b', '页面乙.md', '# 页面乙\n\n独立的第二份草稿。');
  await review.evaluate('void (window.__tabsEditorB = document.querySelector("[data-review-page=b] .pd-workbench-page-editor"))');
  await review.assert('document.querySelectorAll(".pd-workbench-tab[data-tab-kind=page]").length === 2', 'Two distinct page tabs stay open together');
  await selectPage('a');
  await review.assert('window.__tabsPageA === document.querySelector("[data-review-page=a]") && Boolean(window.__tabsPageA.querySelector(".pd-workbench-page-preview"))', 'Switching tabs keeps the first page mounted in preview mode');
  await review.assert('document.querySelector("[data-review-page=a] .pd-workbench-page-preview").scrollTop >= 200', 'Switching tabs preserves the page reading position');
  await selectPage('b');
  await review.assert('window.__tabsEditorB === document.querySelector("[data-review-page=b] .pd-workbench-page-editor") && window.__tabsEditorB.value.includes("独立的第二份草稿")', 'The second page retains its own editor and draft');

  await newTab();
  // A built CSS file is an inert same-origin document; no second app, network service or fixture is started.
  const previewUrl = await review.evaluate('document.querySelector("link[rel=stylesheet]").href');
  await review.fill('.pd-workbench-launcher-search input', previewUrl);
  await review.key('Enter');
  await review.waitFor(activeKind('web'));
  await review.waitFor('Boolean(document.querySelector(".pd-workbench-web-frame"))');
  await review.evaluate('window.__tabsFrame = document.querySelector(".pd-workbench-web-frame"); void (window.__tabsWebInput = document.querySelector(".pd-workbench-web-form input"))');
  await review.fill('.pd-workbench-web-form input', `${previewUrl}#unsubmitted-address`);
  await selectPage('b');
  await review.assert('window.__tabsFrame.isConnected && window.__tabsFrame.getClientRects().length === 0', 'A background web tab remains mounted and hidden');
  await review.click('[data-tab-kind="web"] .pd-workbench-tab-main');
  await review.assert('window.__tabsFrame === document.querySelector(".pd-workbench-web-frame") && window.__tabsWebInput.value.endsWith("#unsubmitted-address")', 'Returning to a web tab preserves the iframe and unfinished address edit');

  await newTab();
  await review.clickText('.pd-workbench-launcher-card', '子代理');
  await review.waitFor(activeKind('subagents'));
  await review.waitFor('Boolean(document.querySelector(".pd-workbench .pd-fleet-sidepanel"))');
  await review.assert('document.querySelectorAll(".pd-workbench .pd-fleet-group").length === 2 && document.querySelectorAll(".pd-fleet-node-row").length === 0', 'The subagents tab displays both empty groups before any agents run');
  await review.evaluate(`(() => {
    const f = window.__modelReview, now = Date.now();
    f.snapshot.subagentFleet = { generatedAt: now, omittedRuns: 0, omittedChildren: 0, runs: [
      { id: 'tabs-review', kind: 'subagent', label: 'Tab interaction review', state: 'running', startedAt: now - 45000, activity: { currentTool: 'read', turnCount: 2, toolCount: 4 } },
      ...Array.from({ length: 13 }, (_, i) => ({ id: 'tabs-done-' + i, kind: 'subagent', label: ['Layout verification', 'Page draft review', 'Web preview check', 'Narrow pane review'][i % 4] + ' ' + (i + 1), state: 'complete', startedAt: now - 86460000 - i * 1000, endedAt: now - 86400000 - i * 1000 })),
    ] };
    f.emitAgent({ type: 'subagent-fleet', fleet: f.snapshot.subagentFleet });
  })()`);
  await review.waitFor('Boolean(document.querySelector(".pd-fleet-node-row[data-subagent-id=tabs-review]"))');
  await review.assert('document.querySelectorAll(".pd-fleet-sidepanel").length === 1 && Boolean(document.querySelector(".pd-workbench .pd-fleet-sidepanel"))', 'Subagents share the tabbed workbench instead of opening a second side panel');
  await review.assert('document.querySelectorAll(".pd-workbench-tab[data-tab-kind=page]").length === 2 && document.querySelectorAll(".pd-workbench-tab[data-tab-kind=web]").length === 1', 'Opening subagents preserves the existing page and web tabs');
  await review.assert('(() => { const tab = document.querySelector(".pd-workbench-tab.is-active").getBoundingClientRect(), strip = document.querySelector(".pd-workbench-tabstrip").getBoundingClientRect(); return tab.left >= strip.left - 1 && tab.right <= strip.right + 1; })()', 'Selecting subagents reveals the entire tab including its close button');
  await review.screenshot('workbench-tabs-subagents');
  await review.click('.pd-fleet-node-row[data-subagent-id=tabs-review]');
  await review.waitFor('Boolean(document.querySelector(".pd-workbench .pd-fleet-inspect-task"))');
  await selectPage('a');
  await review.click('[data-tab-kind="subagents"] .pd-workbench-tab-main');
  await review.assert('document.querySelector(".pd-fleet-detail-heading h4")?.textContent === "Tab interaction review" && document.querySelector(".pd-fleet-inspect-task")?.textContent.includes("独立状态")', 'Returning to subagents retains the selected agent and its inspected conversation');
  await review.evaluate('document.querySelector("[data-tab-kind=subagents] .pd-workbench-tab-main").focus()');
  await review.key('ArrowLeft');
  await review.key('ArrowRight');
  await review.assert('document.activeElement.matches("[data-tab-kind=subagents] .pd-workbench-tab-main")', 'Selecting subagents with arrow keys keeps focus in the tab strip');
  await review.click('[data-fleet-back]');

  // Add enough independent empty pages to force overflow without discarding user drafts.
  for (let i = 0; i < 5; i++) {
    await newTab();
    await createPage(`empty-${i}`);
  }
  await review.evaluate('document.querySelector(".pd-workbench-resize").focus()');
  await review.key('Home');
  await review.assert('document.querySelector(".pd-workbench-resize").getAttribute("aria-valuenow") === "320"', 'The workbench can be reduced to its supported minimum width');
  await review.assert('Math.abs(document.querySelector(".pd-workbench").getBoundingClientRect().width - 320) <= 2', 'Changing the width updates the rendered pane, not just its saved preference');
  await review.click('.pd-workbench-tabbar-btn[aria-pressed]');
  await review.assert('document.querySelector(".pd-workbench").getBoundingClientRect().width > 500', 'Expand enlarges the tabbed sidebar');
  await review.click('.pd-workbench-tabbar-btn[aria-pressed]');
  await review.assert('Math.abs(document.querySelector(".pd-workbench").getBoundingClientRect().width - 320) <= 2', 'Restore returns to the chosen sidebar width');
  await review.assert('(() => { const strip = document.querySelector(".pd-workbench-tabstrip"); return strip.scrollWidth > strip.clientWidth; })()', 'Multiple readable tabs overflow into a horizontal strip');
  await review.assert('(() => { const add = document.querySelector(".pd-workbench-tab-add"), pane = document.querySelector(".pd-workbench"), a = add.getBoundingClientRect(), p = pane.getBoundingClientRect(); return !add.closest(".pd-workbench-tabstrip") && a.width >= 20 && a.left >= p.left && a.right <= p.right && document.elementFromPoint(a.x + a.width / 2, a.y + a.height / 2)?.closest(".pd-workbench-tab-add") === add; })()', 'The add button stays visible and clickable outside the scrolling tabs at 320px');
  await review.evaluate('document.querySelector(".pd-workbench-tab.is-active .pd-workbench-tab-main").focus()');
  await review.key('Home');
  await review.assert('document.querySelector(".pd-workbench-tab.is-active")?.dataset.reviewTab === "a" && document.activeElement.matches(".pd-workbench-tab.is-active .pd-workbench-tab-main")', 'Home activates and focuses the first tab');
  await review.key('ArrowRight');
  await review.assert('document.querySelector(".pd-workbench-tab.is-active")?.dataset.reviewTab === "b"', 'ArrowRight activates the neighboring page tab');
  await review.key('ArrowLeft');
  await review.assert('document.querySelector(".pd-workbench-tab.is-active")?.dataset.reviewTab === "a"', 'ArrowLeft returns to the previous tab');
  await review.key('End');
  await review.assert('document.querySelector(".pd-workbench-tab.is-active")?.dataset.reviewTab === "empty-4" && document.activeElement.matches(".pd-workbench-tab.is-active .pd-workbench-tab-main")', 'End activates and focuses the last tab');
  await review.assert('(() => { const tab = document.querySelector(".pd-workbench-tab.is-active").getBoundingClientRect(), strip = document.querySelector(".pd-workbench-tabstrip").getBoundingClientRect(); return tab.left >= strip.left - 1 && tab.right <= strip.right + 1; })()', 'The active tab automatically scrolls into view');
  await review.screenshot('workbench-tabs-overflow-320');
  await review.click('.pd-workbench-tab.is-active .pd-workbench-tab-close');
  await review.assert('document.querySelector(".pd-workbench-tab.is-active")?.dataset.reviewTab === "empty-3" && document.activeElement.matches(".pd-workbench-tab.is-active .pd-workbench-tab-main")', 'Closing the active empty page selects and focuses its neighbor');
  const count = await review.evaluate('document.querySelectorAll(".pd-workbench-tab").length');
  await review.click('.pd-workbench-close');
  await review.assert('!document.querySelector(".pd-workbench").classList.contains("is-open")', 'The pane control folds the complete tabbed sidebar');
  await review.click('.pd-conversation-tabs-btn');
  await review.assert(`document.querySelectorAll('.pd-workbench-tab').length === ${count} && window.__tabsFrame.isConnected && window.__tabsEditorB.value.includes('独立的第二份草稿')`, 'Reopening the sidebar restores its tabs, web frame and drafts');
  await review.click('[data-tab-kind="subagents"] .pd-workbench-tab-main');
  await review.viewport(680, 900);
  await review.assert('document.querySelector(".pd-workbench").getAttribute("aria-modal") === "true" && document.querySelector(".pd-workbench .pd-fleet-sidepanel").getBoundingClientRect().right <= innerWidth', 'The tabbed subagent page fits within the narrow overlay');
  await review.evaluate('document.querySelector(".pd-fleet-show-more").focus()');
  await review.key('Tab');
  await review.assert('document.activeElement.matches(".pd-workbench-resize")', 'Tab from the portaled subagent page wraps within the narrow modal');
  await review.screenshot('workbench-tabs-narrow');

  // A separate clean fixture validates closing the last tab without throwing away the drafts above.
  await review.reloadWithFixture(`(${installTabsFixture.toString()})()`);
  await review.viewport(1440, 1000);
  await review.click('.pd-conversation-tabs-btn');
  await review.waitFor(activeKind('launcher'));
  await review.click('.pd-workbench-tab-close');
  await review.assert('!document.querySelector(".pd-workbench").classList.contains("is-open")', 'Closing the sole launcher folds the sidebar immediately');
  await review.click('.pd-conversation-tabs-btn');
  await review.waitFor(activeKind('launcher'));
  await createPage('last-empty');
  await review.click('.pd-workbench-tab-close');
  await review.assert('!document.querySelector(".pd-workbench").classList.contains("is-open")', 'Closing the last content page folds the sidebar immediately');
  await review.click('.pd-conversation-tabs-btn');
  await review.assert('document.querySelector(".pd-workbench").classList.contains("is-open") && document.querySelectorAll(".pd-workbench-tab").length === 1 && document.querySelector(".pd-workbench-tab.is-active")?.dataset.tabKind === "launcher"', 'Explicitly reopening starts with a fresh launcher instead of the closed page');
}
