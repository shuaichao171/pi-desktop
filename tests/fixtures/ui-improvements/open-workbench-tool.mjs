// Use a tab already opened for this workspace or launch the tool from New Tab.
export async function openWorkbenchTool(review, kind) {
  const tab = `.pd-workbench-tab[data-tab-kind="${kind}"] .pd-workbench-tab-main`;
  if (!await review.evaluate('Boolean(document.querySelector(".pd-workbench.is-open"))')) {
    await review.click('.pd-conversation-tabs-btn');
  }
  await review.waitFor('Boolean(document.querySelector(".pd-workbench.is-open .pd-workbench-tab.is-active"))');
  if (await review.evaluate(`Boolean(document.querySelector(${JSON.stringify(tab)}))`)) {
    await review.click(tab);
  } else {
    if (!await review.evaluate('Boolean(document.querySelector(".pd-workbench-tab.is-active[data-tab-kind=launcher]"))')) {
      await review.click('.pd-workbench-tab-add');
    }
    if (kind === 'command') {
      await review.click('.pd-workbench [aria-label="更多工具"]');
      await review.clickText('.pd-context-menu [role=menuitem]', '运行命令');
    } else {
      await review.clickText('.pd-workbench-launcher-card-title', { files: '文件浏览器', git: '变更', terminal: '终端' }[kind]);
    }
  }
  await review.waitFor(`document.querySelector(".pd-workbench-tab.is-active")?.dataset.tabKind === ${JSON.stringify(kind)}`);
}
