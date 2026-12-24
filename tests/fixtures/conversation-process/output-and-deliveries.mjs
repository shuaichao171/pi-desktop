// Built-renderer only: node tests/fixtures/model-settings/run.mjs --run --scenario=../conversation-process/output-and-deliveries.mjs
export default async function outputAndDeliveries(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.viewport(1360, 960);
  await review.evaluate(`(() => {
    const fixture = window.__modelReview;
    const state = window.__deliveryTest = { calls: [] };
    window.piDesktop.revealResultFile = async target => { state.calls.push({ action: 'reveal', target }); };
    window.piDesktop.previewResultFile = async target => {
      state.calls.push({ action: 'preview', target });
      return { kind: 'text', size: 12, path: target.cwd + '/out/report.md', name: 'report.md', text: '# 测试报告' };
    };
    const files = [{ path: 'out/report.md', description: '验证结果与修复建议' }, { path: 'out/timing.csv', description: '耗时明细' }];
    state.ready = (long = false, crossTools = false, moved = false) => {
      const runs = [], activities = [], messages = [];
      for (let i = 0; i <= (long ? 150 : crossTools ? 8 : 0); i++) {
        const runId = 'delivery-run-' + i, order = i * 5;
        runs.push({ id: runId, status: 'completed', startedAt: 1000, finishedAt: 5000 });
        messages.push({ id: 'user-' + i, role: 'user', status: 'done', runId, order, text: i ? '继续检查' : '检查测试结果，整理报告和耗时明细。' });
        if (i === 0 && crossTools) {
          for (let step = 1; step <= 2; step++) activities.push({
            id: 'step-' + step, tool: 'bash', title: 'bash', command: 'check ' + step, runId, order: order + step, status: 'done',
            detail: 'Checking files…\\n'.repeat(850) + 'cross-output ' + step + '\\n' + 'Done\\n'.repeat(50)
          });
        } else if (i === 0) activities.push(
          { id: 'compile', tool: 'bash', title: 'bash', command: 'pnpm typecheck', runId, order: order + 1, status: 'error',
            detailTruncated: true, detail: 'TS2322 first\\n' + 'Checking packages/agent/src/index.ts…\\n'.repeat(390) + 'src/main.ts:18:7  TS2322 second\\n' },
          { id: 'deliver', tool: 'present', title: 'present', runId, order: order + 2, status: 'done', presentedFiles: moved ? files.map(file => ({ ...file, moved: true })) : files }
        );
        messages.push({ id: 'assistant-' + i, role: 'assistant', status: 'done', runId, order: order + 3, text: i ? '已检查。' : '发现两处类型不匹配。报告里列出了受影响的文件、行号和修复建议。' });
      }
      const sessionId = 'test-delivery-' + (crossTools ? 'cross-tools' : moved ? 'moved' : long);
      Object.assign(fixture.snapshot, { sessionId, sessionPath: fixture.snapshot.cwd + '/' + sessionId + '.jsonl', status: 'idle', error: null, messages, runs, activities, historyTotal: messages.length + activities.length });
      fixture.emitAgent({ ...structuredClone(fixture.snapshot), type: 'ready' });
      fixture.emitAgent({ type: 'status', status: 'idle' });
    };
    state.visible = () => {
      const mark = document.querySelector('[data-find-output-active]');
      if (!mark || mark.closest('[inert]')) return false;
      const rect = mark.getBoundingClientRect();
      return ['.pd-activity-output', '.pd-transcript'].every(selector => {
        const viewport = mark.closest(selector).getBoundingClientRect();
        return rect.top >= viewport.top - 1 && rect.bottom <= viewport.bottom + 1;
      });
    };
    state.ready();
  })()`);
  const input = '.pd-transcript-find-input';
  const count = 'document.querySelector(".pd-transcript-find-count")?.textContent';
  await review.waitFor('document.querySelectorAll(".pd-presented-preview").length === 2');
  await review.assert('!document.querySelector(".pd-turn-changes")', 'Deliverables are distinct from recorded file changes');
  await review.screenshot('deliveries');
  await review.key('f', { ctrl: true });
  await review.fill(input, 'TS2322');
  await review.assert('document.querySelector(".pd-transcript-find-count").classList.contains("is-empty")', 'Default find excludes command output');
  await review.click('.pd-transcript-find-scopes button:nth-child(2)');
  await review.waitFor(count + ' === "1/2" && window.__deliveryTest.visible()');
  await review.assert('document.querySelector(".pd-transcript-find-scope").textContent.includes("截断")', 'The scope explains truncation');
  await review.key('Enter');
  await review.waitFor(count + ' === "2/2" && window.__deliveryTest.visible()');
  await review.assert('document.querySelector("[data-find-output-active]").nextSibling.textContent.includes("second")', 'Second match is visible beyond the long preview');
  await review.screenshot('tool-output');
  await review.key('Enter', { shift: true });
  await review.waitFor(count + ' === "1/2" && window.__deliveryTest.visible()');
  await review.key('Escape');
  await review.waitFor('document.querySelector(".pd-turn-summary")?.getAttribute("aria-expanded") === "false"');
  await review.viewport(680, 940);
  await review.assert('document.documentElement.scrollWidth <= innerWidth && document.querySelector(".pd-presented-item").getBoundingClientRect().right <= innerWidth', 'Cards fit a narrow window');
  await review.screenshot('deliveries-narrow');
  await review.evaluate('window.__deliveryTest.ready(false, false, true)');
  await review.waitFor('document.querySelectorAll(".pd-presented-item button:disabled").length === 4');
  await review.assert('document.querySelector(".pd-presented-preview small").textContent.includes("转移")', 'Cards explain why files from another workspace cannot be opened');
  await review.screenshot('deliveries-moved');
  await review.viewport(1060, 680);
  await review.reducedMotion(false);
  await review.evaluate('window.__deliveryTest.ready(false, true)');
  await review.waitFor('document.querySelectorAll(".pd-conversation-turn").length === 9');
  await review.settle();
  await review.key('f', { ctrl: true });
  await review.click('.pd-transcript-find-scopes button:nth-child(2)');
  await review.fill(input, 'cross-output');
  await review.waitFor(count + ' === "1/2" && window.__deliveryTest.visible()');
  for (const backward of [false, true]) {
    await review.key('Enter', { shift: backward });
    await review.waitFor(count + (backward ? ' === "1/2"' : ' === "2/2"'));
    await review.evaluate('Promise.allSettled(document.getAnimations().filter(a => a.effect?.target?.matches(".pd-activity-disclosure")).map(a => a.finished)).then(() => true)');
    await review.assert('window.__deliveryTest.visible()', 'The selected hit stays visible after the previous long output folds');
  }
  await review.key('Escape');
  await review.evaluate('window.__deliveryTest.ready()');
  await review.waitFor('document.querySelectorAll(".pd-presented-preview").length === 2');
  await review.viewport(1360, 960);
  await review.click('.pd-presented-item .pd-icon-button');
  await review.assert('window.__deliveryTest.calls.some(call => call.action === "reveal" && call.target.presented && call.target.path === "out/report.md")', 'Reveal carries the exact workspace file');
  await review.click('.pd-presented-preview');
  await review.waitFor('window.__deliveryTest.calls.some(call => call.action === "preview" && call.target.presented && call.target.path === "out/report.md")');
  await review.evaluate('window.__deliveryTest.ready(true)');
  await review.waitFor('document.querySelector(".pd-virtual-row") && !document.querySelector(".pd-presented-preview")');
  await review.key('f', { ctrl: true });
  await review.click('.pd-transcript-find-scopes button:nth-child(2)');
  await review.fill(input, 'TS2322');
  await review.waitFor(count + ' === "1/2" && window.__deliveryTest.visible()');
  await review.assert('!!document.querySelector("[data-run-id=delivery-run-0] [data-find-output-active]")', 'Search re-mounts an offscreen virtual row and expands only its matched tool');
}
