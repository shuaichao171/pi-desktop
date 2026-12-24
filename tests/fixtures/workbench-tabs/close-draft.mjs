// Exercise a real close click without saving any workspace file.
export default async function closeDraft(review) {
  await review.reloadWithFixture(`
    localStorage.removeItem('pi-desktop.workbench-tabs.v1');
    localStorage.setItem('pi-desktop.workbench-open','false');
  `);
  await review.reducedMotion(true);
  await review.viewport(680, 900);
  await review.click('.pd-conversation-tabs-btn');
  await review.clickText('.pd-workbench-launcher-card', '新建页面');
  await review.fill('.pd-workbench-page-title', '计划.md');
  await review.fill('.pd-workbench-page-editor', '下次继续编辑');
  const cached = "localStorage.getItem('pi-desktop.workbench-tabs.v1')?.includes('下次继续编辑')";
  const dialog = 'dialog.pd-page-close-confirm[open]';
  await review.waitFor(cached);
  await review.click('.pd-workbench-tab.is-active .pd-workbench-tab-close');
  await review.assert(cached, 'Closing a dirty page cannot immediately erase its persisted draft');
  await review.waitFor(`document.querySelector('${dialog}')?.textContent.includes('计划.md')`);
  await review.assert(`document.activeElement === document.querySelector('${dialog} button:not(.is-danger)')`, 'Keep editing is the safe default');
  await review.screenshot('close-dirty-page');
  await review.key('Escape');
  await review.waitFor(`!document.querySelector('${dialog}')`);
  await review.assert(`document.querySelector('.pd-workbench.is-open .pd-workbench-page-editor')?.value === '下次继续编辑' && ${cached}`, 'Escape preserves both editor and storage in the narrow pane');
  await review.viewport(1440, 1000);
  await review.click('.pd-workbench-tab-add');
  const close = '.pd-workbench-tab[data-tab-kind=page] .pd-workbench-tab-close';
  await review.click(close);
  await review.click(dialog + ' button:not(.is-danger)');
  await review.assert(cached, 'Cancel preserves an inactive tab');
  await review.click(close);
  await review.click(dialog + ' .is-danger');
  await review.waitFor(`!document.querySelector('.pd-workbench-tab[data-tab-kind=page]') && !(${cached})`);
  await review.assert('document.querySelector(".pd-workbench-tab.is-active")?.dataset.tabKind === "launcher"', 'Only the confirmed page closes');
}
