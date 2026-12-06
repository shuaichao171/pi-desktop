// Real renderer and trusted mouse/key events for project-group drag reordering.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../sidebar-projects/group-order.mjs
function installSidebarGroupOrderFixture(initialGroups) {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const clone = value => structuredClone(value);
  const defaultWorkspace = fixture.snapshot.cwd;
  const names = ['Alpha', 'Bravo', 'Charlie'];
  const paths = Object.fromEntries(names.map(name => [name, 'C:\\sidebar-groups\\' + name]));
  const rows = Object.fromEntries(names.map(name => [paths[name], [{ id: name, path: paths[name] + '\\conversation.jsonl', name: name + ' 会话', firstMessage: name + ' prompt', modified: '2026-09-27T00:00:00Z', messageCount: 2 }]]));
  if (initialGroups) localStorage.setItem('pi-desktop.project-groups.v1', JSON.stringify(initialGroups));
  const state = { paths, rows, workspaces: names.map(name => paths[name]), pointers: [] };
  bridge.getDefaultWorkspace = async () => defaultWorkspace;
  bridge.listConversationWorkspaces = async () => [defaultWorkspace];
  bridge.listWorkspaces = async () => clone(state.workspaces);
  bridge.listSessions = async cwd => clone(state.rows[cwd] ?? []);
  bridge.listSessionsPage = async (cwd, offset, limit) => {
    const entries = state.rows[cwd] ?? [];
    return { sessions: clone(entries.slice(offset, offset + limit)), total: entries.length, hasMore: offset + limit < entries.length, revision: 1 };
  };
  bridge.listSessionGroups = async () => [];
  bridge.listPinnedWorkspaces = async () => [];
  bridge.setPinnedWorkspaces = async paths => clone(paths);
  for (const type of ['pointerdown', 'pointermove', 'pointerup']) document.addEventListener(type, event => {
    if (!(event.target instanceof Element) || (!event.target.closest('.pd-sidebar') && event.buttons !== 1)) return;
    state.pointers.push({ type, trusted: event.isTrusted, buttons: event.buttons, pointerId: event.pointerId });
  }, true);
  Object.assign(fixture.snapshot, { cwd: paths.Alpha, sessionId: 'Alpha', sessionPath: rows[paths.Alpha][0].path, status: 'idle', messages: [], activities: [], runs: [], error: null });
  fixture.emitAgent({ ...clone(fixture.snapshot), type: 'ready' });
  fixture.emitAgent({ type: 'status', status: 'idle' });
  window.__sidebarGroupOrderReview = state;
}

export default async function sidebarGroupOrderScenarios(review) {
  const q = JSON.stringify, groupsKey = 'pi-desktop.project-groups.v1', state = 'window.__sidebarGroupOrderReview';
  await review.waitFor('window.__modelReview?.ready === true && Boolean(document.querySelector(".pd-activity-bar"))');
  await review.viewport(1440, 1000);
  await review.reducedMotion(true);
  const seed = [
    { id: 'group-a', name: '前端项目', projects: ['C:\\sidebar-groups\\Alpha'] },
    { id: 'group-b', name: '后端服务', projects: ['C:\\sidebar-groups\\Bravo'] },
    { id: 'group-c', name: '空分组', projects: [] },
  ];
  await review.reloadWithFixture(`(${installSidebarGroupOrderFixture.toString()})(${q(seed)});`);
  await review.waitFor(`document.querySelectorAll('.pd-sidebar-project-subgroup').length === 3`);

  const container = id => `.pd-sidebar-project-subgroup[data-project-group-container=${q(id)}]`;
  const heading = id => `${container(id)} > .pd-sidebar-group-heading`;
  const toggle = id => `${heading(id)} > .pd-sidebar-group-toggle`;
  const order = `Array.from(document.querySelectorAll('.pd-sidebar-project-subgroup')).map(node => node.dataset.projectGroupContainer)`;
  const persisted = `JSON.parse(localStorage.getItem(${q(groupsKey)})).map(group => group.id)`;
  const expanded = id => `document.querySelector(${q(toggle(id))}).getAttribute('aria-expanded') === 'true'`;

  async function point(selector, fraction = 0.5) {
    return review.evaluate(`(() => { const node = document.querySelector(${q(selector)}); if (!node) throw new Error('Missing pointer target: ' + ${q(selector)}); node.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const rect = node.getBoundingClientRect(), x = rect.left + Math.min(rect.width * 0.45, 95), y = rect.top + rect.height * ${fraction}; const hit = document.elementFromPoint(x, y); if (!rect.width || !rect.height || !(hit === node || node.contains(hit))) throw new Error('Pointer target obscured'); return { x, y }; })()`);
  }

  // Short movement below threshold behaves like a normal click and does not reorder.
  const startShort = await point(toggle('group-a'));
  const expandedBeforeShort = await review.evaluate(expanded('group-a'));
  await review.mouseDown(startShort.x, startShort.y);
  await review.mouseMove(startShort.x + 3, startShort.y);
  await review.assert(`!document.querySelector('.pd-sidebar-drag-ghost')`, 'Movement below threshold does not start project-group drag');
  await review.mouseUp();
  await review.assert(`${expanded('group-a')} === ${!expandedBeforeShort} && JSON.stringify(${order}) === '["group-a","group-b","group-c"]'`, 'Releasing a short press toggles group expansion without changing order');

  // Re-expand group-a so drag works cleanly with both expanded and collapsed groups.
  if (!(await review.evaluate(expanded('group-a')))) {
    const p = await point(toggle('group-a'));
    await review.mouseDown(p.x, p.y);
    await review.mouseUp();
  }

  let beforeDrag;
  async function beginDrag(id) {
    beforeDrag = await review.evaluate(`({ order: ${order}, expanded: ${expanded(id)} })`);
    const p = await point(toggle(id));
    await review.mouseDown(p.x, p.y);
    await review.mouseMove(p.x + 10, p.y);
    await review.waitFor(`Boolean(document.querySelector('.pd-sidebar-drag-ghost')) && document.querySelector(${q(container(id))}).classList.contains('is-project-group-drag-source')`);
  }
  async function aim(id, side) {
    const target = await point(heading(id), side === 'before' ? 0.2 : 0.8);
    await review.mouseMove(target.x, target.y, 4);
    await review.waitFor(`document.querySelector(${q(container(id))}).dataset.projectGroupDrop === ${q(side)}`);
  }

  // Drag first group after last group.
  await beginDrag('group-a');
  await aim('group-c', 'after');
  await review.assert(`JSON.stringify(${persisted}) === '["group-a","group-b","group-c"]'`, 'Dragging preview does not persist until drop');
  await review.mouseUp();
  await review.waitFor(`!document.querySelector('.pd-sidebar-drag-ghost') && JSON.stringify(${order}) === '["group-b","group-c","group-a"]'`);
  await review.assert(`${expanded('group-a')} === ${beforeDrag.expanded} && JSON.stringify(${persisted}) === '["group-b","group-c","group-a"]'`, 'Dropping group-a after group-c persists new order without toggling expansion');
  await review.assert(`JSON.parse(localStorage.getItem(${q(groupsKey)})).find(g => g.id === 'group-a').projects[0] === ${q(seed[0].projects[0])}`, 'Reordering groups preserves member projects');

  // Drag last group before first group (tests :first-child top indicator and upward move).
  await beginDrag('group-a');
  await aim('group-b', 'before');
  await review.mouseUp();
  await review.waitFor(`!document.querySelector('.pd-sidebar-drag-ghost') && JSON.stringify(${order}) === '["group-a","group-b","group-c"]'`);
  await review.assert(`JSON.stringify(${persisted}) === '["group-a","group-b","group-c"]'`, 'Dragging group-a back before group-b restores top position');

  // Dragging outside the Groups region (into Ungrouped) clears the drop target and leaves order intact.
  await beginDrag('group-a');
  const outside = await point('.pd-sidebar-region[data-region-id="ungrouped-projects"] .pd-sidebar-region-heading');
  await review.mouseMove(outside.x, outside.y, 4);
  await review.waitFor(`!document.querySelector('.pd-sidebar-project-subgroup[data-project-group-drop]')`);
  await review.mouseUp();
  await review.assert(`!document.querySelector('.pd-sidebar-drag-ghost') && JSON.stringify(${order}) === '["group-a","group-b","group-c"]'`, 'Dropping a project group outside the Groups region leaves order unchanged');

  // Drag middle group after last group, then cancel with Escape and synthetic pointercancel/blur.
  await beginDrag('group-b');
  await aim('group-c', 'after');
  await review.key('Escape');
  await review.mouseUp();
  await review.assert(`!document.querySelector('.pd-sidebar-drag-ghost') && JSON.stringify(${order}) === '["group-a","group-b","group-c"]' && ${expanded('group-b')} === ${beforeDrag.expanded}`, 'Escape cancels project-group drag without changing order or toggling expansion');

  for (const lifecycle of ['pointercancel', 'blur']) {
    await beginDrag('group-b');
    await aim('group-c', 'after');
    await review.evaluate(lifecycle === 'pointercancel'
      ? `window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: ${state}.pointers.findLast(event => event.type === 'pointerdown').pointerId, pointerType: 'mouse', bubbles: true, buttons: 0 }))`
      : `window.dispatchEvent(new Event('blur'))`);
    await review.mouseUp();
    await review.assert(`!document.querySelector('.pd-sidebar-drag-ghost') && JSON.stringify(${order}) === '["group-a","group-b","group-c"]' && ${expanded('group-b')} === ${beforeDrag.expanded}`, lifecycle + ' cancels project-group drag without persisting or toggling');
  }

  // Drag group-c before group-b, verify trusted pointer events, then verify reload persistence.
  await beginDrag('group-c');
  await aim('group-b', 'before');
  await review.mouseUp();
  await review.waitFor(`!document.querySelector('.pd-sidebar-drag-ghost') && JSON.stringify(${order}) === '["group-a","group-c","group-b"]'`);
  await review.assert(`${state}.pointers.some(event => event.type === 'pointermove' && event.buttons === 1) && ${state}.pointers.every(event => event.trusted)`, 'Project-group drag interactions used trusted pointer events');

  await review.reloadWithFixture(`(${installSidebarGroupOrderFixture.toString()})(null);`);
  await review.waitFor(`document.querySelectorAll('.pd-sidebar-project-subgroup').length === 3`);
  await review.assert(`JSON.stringify(${order}) === '["group-a","group-c","group-b"]'`, 'Renderer reload preserves the manually dragged project-group order');

  // Renaming uses the same menu from either the group heading or its more button.
  const savedGroups = `JSON.parse(localStorage.getItem(${q(groupsKey)}))`;
  async function openRename(id) {
    await review.click(`${heading(id)} .pd-group-more`);
    await review.clickText('[role="menuitem"]', '重命名分组');
    await review.waitFor(`document.activeElement?.id === 'pd-project-group-name'`);
  }
  const beforeRename = await review.evaluate(`${savedGroups}`);
  await openRename('group-a');
  await review.assert(`document.querySelector('#pd-project-group-name').value === '前端项目' && document.activeElement.selectionStart === 0 && document.activeElement.selectionEnd === 4`, 'Rename pre-fills and selects the current project-group name');
  await review.fill('#pd-project-group-name', '   ');
  await review.assert(`document.querySelector('#pd-project-group-name').form.querySelector('[type="submit"]').disabled`, 'Blank project-group names cannot be saved');
  await review.fill('#pd-project-group-name', '不保存的名称');
  await review.clickText('.pd-sidebar-form-actions button', '取消');
  await review.assert(`JSON.stringify(${savedGroups}) === ${q(JSON.stringify(beforeRename))}`, 'Cancelling rename leaves all project groups unchanged');

  await openRename('group-a');
  await review.fill('#pd-project-group-name', '  前端与工具 🛠  ');
  await review.key('Enter');
  await review.waitFor(`!document.querySelector('#pd-project-group-name') && document.querySelector(${q(toggle('group-a'))}).textContent.includes('前端与工具 🛠')`);
  const expectedRename = beforeRename.map(group => group.id === 'group-a' ? { ...group, name: '前端与工具 🛠' } : group);
  await review.assert(`JSON.stringify(${savedGroups}) === ${q(JSON.stringify(expectedRename))}`, 'Rename trims the name and preserves group IDs, member projects and group order');

  await openRename('group-c');
  await review.fill('#pd-project-group-name', '空组改名');
  await review.clickText('.pd-sidebar-form-actions button', '保存');
  await review.assert(`${savedGroups}.find(group => group.id === 'group-c').name === '空组改名' && ${savedGroups}.find(group => group.id === 'group-c').projects.length === 0`, 'Empty project groups can also be renamed');
  await openRename('group-a');
  await review.fill('#pd-project-group-name', 'Escape 不保存');
  await review.key('Escape');
  await review.waitFor(`!document.querySelector('#pd-project-group-name')`);
  await review.assert(`${savedGroups}.find(group => group.id === 'group-a').name === '前端与工具 🛠'`, 'Escape cancels rename without changing the saved name');

  await review.reloadWithFixture(`(${installSidebarGroupOrderFixture.toString()})(null);`);
  await review.waitFor(`document.querySelectorAll('.pd-sidebar-project-subgroup').length === 3`);
  await review.assert(`document.querySelector(${q(toggle('group-a'))}).textContent.includes('前端与工具 🛠') && document.querySelector(${q(toggle('group-c'))}).textContent.includes('空组改名')`, 'Renamed project groups survive renderer reload');

  // Single group does not advertise drag affordance or start a drag.
  await review.reloadWithFixture(`(${installSidebarGroupOrderFixture.toString()})(${q([seed[0]])});`);
  await review.waitFor(`document.querySelectorAll('.pd-sidebar-project-subgroup').length === 1`);
  await review.assert(`!document.querySelector(${q(toggle('group-a'))}).classList.contains('is-project-group-draggable')`, 'A single project group does not expose drag affordance');
  const only = await point(toggle('group-a'));
  await review.mouseDown(only.x, only.y);
  await review.mouseMove(only.x + 12, only.y);
  await review.assert(`!document.querySelector('.pd-sidebar-drag-ghost')`, 'A single project group cannot enter drag state');
  await review.mouseUp();
}
