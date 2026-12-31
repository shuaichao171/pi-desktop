import { openWorkbenchTool } from './open-workbench-tool.mjs';

export default async function largeDirectory(review) {
  await review.reducedMotion(true);
  await review.waitFor('window.__modelReview?.ready===true');
  await review.viewport(1270, 820);
  await review.evaluate(`(() => {
    const items = Array.from({ length: 6400 }, (_, i) => {
      const name = 'source-' + String(i).padStart(4, '0') + '.ts';
      return { name, path: name, kind: 'file', size: i + 5 };
    });
    window.__folder = { items, offsets: [] };
    window.piDesktop.listWorkspaceEntriesPage = async (dir, offset) => {
      window.__folder.offsets.push(offset);
      return { entries: items.slice(offset, offset + 400), nextOffset: offset + 400 < items.length ? offset + 400 : null, total: items.length };
    };
  })()`);
  await openWorkbenchTool(review, 'files');
  await review.waitFor('document.querySelector(".pd-workbench-file-list .pd-workbench-empty")?.textContent.includes("2000")');
  await review.assert('window.__folder.offsets.join() === "0,400,800,1200,1600"', 'Fetch five pages and stop at the limit');
  await review.assert('document.querySelectorAll("[data-file-path]").length < 100', 'Mount only a viewport of rows');
  await review.evaluate('document.querySelector("[data-file-path]").focus()');
  await review.key('End');
  await review.waitFor('document.activeElement?.dataset.filePath === "source-1999.ts"');
  await review.screenshot('large-directory-end');
  await review.key('ArrowUp');
  await review.key('F10', { shift: true });
  await review.waitFor('document.querySelector(".pd-workbench-file-menu")?.textContent.includes("source-1998.ts")');
  await review.key('Escape');
  await review.assert('document.activeElement?.dataset.filePath === "source-1998.ts"', 'Menu restores the original trigger');
  await review.key('Home');
  await review.assert('document.activeElement?.dataset.filePath === "source-0000.ts"', 'Home reaches the first row');
  await review.evaluate('document.querySelector(".pd-workbench-file-list").scrollTop = 25000');
  await review.waitFor('Boolean(document.querySelector(\'[data-file-path="source-0840.ts"]\'))');
  await review.assert('document.activeElement?.dataset.filePath === "source-0000.ts"', 'Scrolling keeps the keyboard anchor mounted');
  await review.assert(`(() => {
    const transfer = new DataTransfer();
    const row = document.querySelector('[data-file-path="source-0840.ts"]');
    row.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: transfer }));
    const data = JSON.parse(transfer.getData('application/x-pi-desktop-workspace-entry'));
    return data.path === 'source-0840.ts' && data.workspace === __modelReview.snapshot.cwd && data.kind === 'file';
  })()`, 'The dragged row retains the actual path and workspace');
  await review.key('ArrowDown');
  await review.waitFor('document.activeElement?.dataset.filePath === "source-0001.ts" && document.querySelector(".pd-workbench-file-list").scrollTop < 60');
  await review.evaluate(`(() => {
    window.__folder.items[1].size = 2048;
    window.__modelReview.emit('onWorkspaceChanged', { cwd: window.__modelReview.snapshot.cwd, files: true, git: false });
  })()`);
  await review.waitFor('window.__folder.offsets.length === 10 && document.activeElement?.querySelector("small")?.textContent.includes("KB")');
  await review.assert('document.activeElement?.dataset.filePath === "source-0001.ts"', 'Quiet refresh rechecks file size without losing focus');
  await review.screenshot('large-directory-refresh');
  for (const count of [120, 121, 120]) {
    await review.evaluate(`(() => {
      const items = window.__folder.items;
      items.length = 120;
      if (${count} === 121) items.push({ name: 'tail.ts', path: 'tail.ts', kind: 'file', size: 1 });
      items[1].size = ${count};
      window.__modelReview.emit('onWorkspaceChanged', { cwd: window.__modelReview.snapshot.cwd, files: true, git: false });
    })()`);
    await review.waitFor(`document.querySelector('[data-file-path="source-0001.ts"] small')?.textContent === "${count} B"`);
    await review.assert('document.activeElement?.dataset.filePath === "source-0001.ts"', 'Keep focus when switching between short and virtual lists');
  }
}
