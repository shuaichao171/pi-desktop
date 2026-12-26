// Built renderer with in-memory files; exercises candidate resolution across conversations.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-improvements/file-tab-identity.mjs
function installFileTabIdentity(restore = false) {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  if (!restore) localStorage.removeItem('pi-desktop.workbench-tabs.v1');
  localStorage.setItem('pi-desktop.workbench-open', restore ? 'true' : 'false');
  localStorage.setItem('pi-desktop.workbench-width', '560');
  const state = window.__fileIdentity = {
    reads: [], actions: [],
    paths: { A: 'D:/identity-fixture/session-a/report.md', B: 'D:/identity-fixture/session-b/report.md' },
  };
  state.switchSession = (name, emit = true) => {
    Object.assign(fixture.snapshot, {
      sessionId: 'file-identity-' + name,
      sessionPath: 'D:/identity-fixture/sessions/' + name + '.jsonl',
      status: 'idle', runs: [], activities: [], historyTotal: 1,
      messages: [{ id: 'identity-links', role: 'assistant', order: 0, status: 'done', text: `Session ${name}: saved in \`${state.paths[name]}\`. [Open report](report.md)` }],
    });
    if (emit) fixture.emitAgent({ ...structuredClone(fixture.snapshot), type: 'ready' });
  };
  state.showAbsoluteLink = () => {
    fixture.snapshot.messages = [{ id: 'identity-links', role: 'assistant', order: 0, status: 'done', text: `[Direct A](${state.paths.A})` }];
    fixture.emitAgent({ ...structuredClone(fixture.snapshot), type: 'ready' });
  };
  bridge.previewResultFile = async target => {
    state.reads.push(structuredClone(target));
    const path = /^[a-z]:[\\/]/i.test(target.path) ? target.path : target.candidates?.[0];
    const name = Object.keys(state.paths).find(name => state.paths[name] === path);
    if (!name) throw new Error('Fixture expected an absolute file or matching conversation candidate');
    const text = `# Report ${name}\n\nThis is the retained report from session ${name}.\n\nResolved file: ${path}`;
    return { path, name: 'report.md', kind: 'text', text, size: text.length, truncated: false };
  };
  bridge.openResultFile = async target => state.actions.push({ action: 'open', target });
  bridge.revealResultFile = async target => state.actions.push({ action: 'reveal', target });
  state.switchSession('A', false);
}

export default async function fileTabIdentity(review) {
  const active = '.pd-workbench-file-tab:not([hidden])';
  const activeReport = name => `document.querySelector('${active} .pd-result-file-preview-markdown h1')?.textContent === 'Report ${name}'`;
  const link = label => review.clickText('[data-message-id=identity-links] .pd-result-file-link', label);
  await review.reloadWithFixture(`(${installFileTabIdentity.toString()})()`);
  await review.viewport(1440, 1000);
  await review.reducedMotion(true);
  await link('Open report');
  await review.waitFor(activeReport('A'));
  await review.assert('window.__fileIdentity.reads[0].path === "report.md" && window.__fileIdentity.reads[0].candidates[0] === window.__fileIdentity.paths.A', 'The first short link resolves through conversation A candidates');
  await review.click('.pd-workbench-tab.is-active .pd-workbench-tab-pin');
  await review.assert('!document.querySelector(".pd-workbench-tab-directory")', 'A unique filename stays on one line');
  await review.evaluate(`window.__fileIdentity.tabA=document.querySelector('.pd-workbench-tab.is-active');window.__fileIdentity.viewA=document.querySelector('${active}');window.__fileIdentity.switchSession('B');`);
  await review.waitFor('document.querySelector("[data-message-id=identity-links]")?.textContent.includes("Session B")');
  await link('Open report');
  await review.waitFor(activeReport('B'));
  await review.assert('document.querySelectorAll(".pd-workbench-tab[data-tab-kind=file]").length === 2 && window.__fileIdentity.tabA.isConnected && window.__fileIdentity.tabA !== document.querySelector(".pd-workbench-tab.is-active") && !window.__fileIdentity.tabA.classList.contains("is-preview")', 'A second conversation opens a separate same-name file without replacing the pinned tab');
  await review.assert('window.__fileIdentity.viewA.querySelector(".pd-result-file-preview-markdown h1").textContent === "Report A" && window.__fileIdentity.reads.at(-1).candidates[0] === window.__fileIdentity.paths.B', 'The retained report keeps A content while the new link resolves B');
  await review.click('.pd-workbench-tab.is-active .pd-workbench-tab-pin');
  await review.assert(`['session-a', 'session-b'].every(name => [...document.querySelectorAll('.pd-workbench-tab-directory')].some(node =>
    node.innerText === name && node.clientHeight > 0 && node.scrollWidth <= node.clientWidth + 1 &&
    node.closest('[role=tab]').getAttribute('aria-label')?.includes(name)))`, 'Both report tabs show and announce their distinct directories');
  await review.screenshot('file-identity-distinct-pinned-reports');

  await review.evaluate('window.__fileIdentity.tabA.querySelector(".pd-workbench-tab-main").click()');
  await review.waitFor(activeReport('A'));
  await review.evaluate('window.__fileIdentity.beforeRefresh=window.__fileIdentity.reads.length');
  await review.click(active + ' .pd-result-file-preview-refresh');
  await review.waitFor('window.__fileIdentity.reads.length > window.__fileIdentity.beforeRefresh');
  await review.waitFor(activeReport('A'));
  await review.assert('window.__fileIdentity.reads.at(-1).path === window.__fileIdentity.paths.A && !window.__fileIdentity.reads.at(-1).candidates', 'Refreshing a pinned file reads its bound absolute path without mutable conversation hints');
  await review.assert(`(() => { const heading=document.querySelector('${active} .pd-result-file-preview-markdown h1'), r=heading.getBoundingClientRect(); return r.height>0 && document.elementFromPoint(r.left+10,r.top+10)===heading && [...document.querySelectorAll('.pd-workbench-file-tab[hidden]')].every(e=>e.getClientRects().length===0); })()`, 'Only the retained A report is visible after refresh; background content cannot cover it');
  await review.waitFor(`(() => { const tabs=JSON.parse(localStorage.getItem('pi-desktop.workbench-tabs.v1')).flatMap(([,state])=>state.tabs).filter(tab=>tab.kind==='file');return tabs.length===2&&tabs.every(tab=>Object.values(window.__fileIdentity.paths).includes(tab.target.path)&&!tab.target.candidates); })()`);
  await review.screenshot('file-identity-original-report-after-refresh');

  await review.evaluate('window.__fileIdentity.beforeAbsolute=window.__fileIdentity.reads.length;window.__fileIdentity.showAbsoluteLink()');
  await review.waitFor('document.querySelector("[data-message-id=identity-links]")?.textContent.includes("Direct A")');
  await link('Direct A');
  await review.waitFor(activeReport('A'));
  await review.assert('document.querySelectorAll(".pd-workbench-tab[data-tab-kind=file]").length === 2 && window.__fileIdentity.tabA === document.querySelector(".pd-workbench-tab.is-active") && window.__fileIdentity.reads.length === window.__fileIdentity.beforeAbsolute', 'An absolute link deduplicates to the resolved retained file without replacing or rereading it');

  await review.reloadWithFixture(`(${installFileTabIdentity.toString()})(true)`);
  await review.reducedMotion(true);
  await review.waitFor(activeReport('A'));
  await review.assert('document.querySelectorAll(".pd-workbench-tab[data-tab-kind=file]").length === 2 && window.__fileIdentity.reads.every(target=>Object.values(window.__fileIdentity.paths).includes(target.path)&&!target.candidates)', 'Reload restores both retained files from canonical paths without conversation candidates');
  await review.assert('window.__fileIdentity.actions.length === 0', 'File identity navigation never launches an external application');
  await review.screenshot('file-identity-canonical-restoration');

  // Keep the original relative target alive so clearing the preview can expose
  // accidental fallback to a newly created workspace namesake.
  await review.reloadWithFixture(`(${installFileTabIdentity.toString()})()`);
  await link('Open report');
  await review.waitFor(activeReport('A'));
  await review.click('.pd-workbench-tab.is-active .pd-workbench-tab-pin');
  await review.evaluate(`(() => {
    const state = window.__fileIdentity, bridge = window.piDesktop;
    state.dispatches = [];
    const resolve = target => {
      if (target.path === state.paths.A) throw new Error('Original report moved');
      return target.cwd + '/report.md';
    };
    bridge.previewResultFile = async target => {
      state.reads.push(structuredClone(target));
      return { path: resolve(target), name: 'report.md', kind: 'text', text: '# Workspace namesake', size: 20 };
    };
    for (const action of ['open', 'reveal']) bridge[action + 'ResultFile'] = async target => {
      state.actions.push({ action, target: structuredClone(target) });
      state.dispatches.push(resolve(target));
    };
  })()`);
  await review.click(active + ' .pd-result-file-preview-refresh');
  await review.waitFor(`document.querySelector('${active} .pd-result-file-preview-state[role=alert]')?.textContent.includes('Original report moved')`);
  for (const action of ['open', 'reveal']) {
    await review.click(active + ' .pd-result-file-preview-more summary');
    await review.click(active + ' .pd-result-file-preview-' + action);
    await review.waitFor(`document.querySelector('${active} .pd-result-file-preview-error')?.textContent.includes('Original report moved')`);
  }
  await review.assert('window.__fileIdentity.actions.length === 2 && window.__fileIdentity.actions.every(({target}) => target.path === window.__fileIdentity.paths.A && !target.candidates) && window.__fileIdentity.dispatches.length === 0', 'A failed refresh keeps both menu actions on the missing original, without opening the workspace namesake');
  await review.screenshot('file-identity-missing-original-actions');
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = value => { new Function(value); count++; };
  const noop = async () => {};
  await fileTabIdentity({ evaluate: compile, reloadWithFixture: compile, waitFor: compile, assert: compile, click: noop, clickText: noop, viewport: noop, reducedMotion: noop, screenshot: noop });
  console.log(`Prepared ${count} file identity expressions; no browser launched.`);
}
