// Owned renderer-only browser: no model calls, credentials or real projects.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../responsive-summary/file-review.mjs
function installFileReviewFixture() {
  const fixture = window.__modelReview, now = Date.now();
  const run = { id: 'summary-review-run', startedAt: now - 16000, finishedAt: now, status: 'completed' };
  const paths = ['src/engine.ts', 'src/layout.ts', 'src/sidebar.ts'];
  const items = paths.map(path => ({ path, kind: 'modified' }));
  const messages = Array.from({ length: 80 }, (_, index) => ({
    id: `summary-review-message-${index}`, order: index,
    role: index % 2 ? 'assistant' : 'user', status: 'done', timestamp: now - (80 - index) * 60000,
    ...(index >= 78 ? { runId: run.id } : {}),
    text: index === 78 ? '请检查这三个文件的变更。'
      : index === 79 ? '三个文件已完成修改，可以点击下方文件查看差异。\n\n' + '这段说明用于检查打开文件后消息换行和阅读位置是否稳定。'.repeat(8)
      : `第 ${index + 1} 条布局记录。\n\n` + '检查摘要和文件侧栏同时出现时，长会话保持稳定，不反复改变消息宽度和滚动位置。'.repeat(9),
  }));
  Object.assign(fixture.snapshot, {
    messages, runs: [run], activities: [], status: 'idle', historyTotal: messages.length,
    fileChanges: items, fileChangeTurns: [{ runId: run.id, items }], fileChangeActiveRunId: null,
    subagentFleet: { source: 'codex', generatedAt: now, omittedRuns: 0, omittedChildren: 0,
      runs: Array.from({ length: 5 }, (_, index) => ({ id: `summary-review-agent-${index}`, kind: 'subagent', label: `Layout task ${index + 1}`, state: 'complete', startedAt: now - 90000, endedAt: now - 60000 })) },
  });
  fixture.fileDiffs = paths.map(path => ({ path, diff: `--- a/${path}\n+++ b/${path}\n@@ -1,2 +1,2 @@\n context line\n-before\n+after ${path}\n` }));
  window.piDesktop.getWorkspaceGitStatus = async () => ({ isRepository: true, branch: 'main', entries: [], ahead: 0, behind: 0, truncated: false });
  window.piDesktop.listSlashCommands = async () => [{ name: 'subagents-inspect-rpc', description: 'Inspect', source: 'builtin' }];
}

// Keep the raw animation-frame series so a regression is visible even when both
// settled screenshots happen to look correct. Values are JSON data, never DOM.
function installReviewLayoutSampler() {
  window.__fileReviewMotion?.stop();
  const startedAt = performance.now();
  const sample = () => {
    const surface = document.querySelector('.pd-conversation-surface');
    const transcript = document.querySelector('.pd-transcript');
    const list = document.querySelector('.pd-message-list');
    const anchor = document.querySelector('.pd-conversation-changes');
    const answer = document.querySelector('[data-message-id="summary-review-message-79"]');
    const dock = document.querySelector('.pd-summary-dock');
    return {
      ms: Math.round((performance.now() - startedAt) * 10) / 10,
      surfaceWidth: surface?.getBoundingClientRect().width ?? null,
      listWidth: list?.getBoundingClientRect().width ?? null,
      summaryInset: surface ? parseFloat(getComputedStyle(surface).getPropertyValue('--pd-summary-inset')) : null,
      summaryVisible: !!dock && !dock.hidden,
      scrollTop: transcript?.scrollTop ?? null, scrollHeight: transcript?.scrollHeight ?? null,
      viewportHeight: transcript?.clientHeight ?? null,
      anchorTop: anchor?.getBoundingClientRect().top ?? null,
      answerTop: answer?.getBoundingClientRect().top ?? null,
    };
  };
  let frame;
  const motion = window.__fileReviewMotion = {
    samples: [sample()],
    stop() { cancelAnimationFrame(frame); },
    summary() {
      const samples = [...this.samples, sample()];
      const changes = key => {
        let previous = null, sign = 0, reversals = 0, changedFrames = 0, distance = 0;
        for (const entry of samples) {
          if (!Number.isFinite(entry[key])) continue;
          const value = entry[key];
          if (previous !== null && Math.abs(value - previous) > 0.5) {
            const direction = Math.sign(value - previous);
            if (sign && sign !== direction) reversals++;
            sign = direction; changedFrames++; distance += Math.abs(value - previous);
          }
          previous = value;
        }
        const values = samples.map(entry => entry[key]).filter(Number.isFinite);
        return { changedFrames, reversals, distance, range: values.length ? Math.max(...values) - Math.min(...values) : 0 };
      };
      return {
        first: samples[0], last: samples.at(-1), frames: samples.length,
        listWidth: changes('listWidth'), summaryInset: changes('summaryInset'),
        scrollTop: changes('scrollTop'), scrollHeight: changes('scrollHeight'),
        anchorTop: changes('anchorTop'), answerTop: changes('answerTop'), samples,
      };
    },
  };
  const tick = () => { motion.samples.push(sample()); frame = requestAnimationFrame(tick); };
  frame = requestAnimationFrame(tick);
}

export default async function summaryFileReview(review) {
  const file = path => `.pd-conversation-changes .pd-composer-changes-file[title=${JSON.stringify(path)}]`;
  const finishMotion = async (name, stationary = false) => {
    await review.evaluate('new Promise(resolve => setTimeout(resolve, 800))');
    await review.evaluate('window.__fileReviewMotion.stop()');
    await review.record(name, 'window.__fileReviewMotion.summary()');
    await review.assert('window.__fileReviewMotion.summary().frames >= 10 && window.__fileReviewMotion.summary().last.ms >= 600', `${name}: records real motion frames for at least 600 ms`);
    if (stationary) {
      await review.assert(`(() => {
        const motion=window.__fileReviewMotion.summary();
        return ['listWidth','summaryInset','scrollTop','scrollHeight','anchorTop','answerTop'].every(key => motion[key].changedFrames === 0 && motion[key].range <= 0.5)
          && motion.samples.every(sample => sample.surfaceWidth === motion.first.surfaceWidth && sample.viewportHeight === motion.first.viewportHeight);
      })()`, `${name}: switching files leaves conversation geometry and scroll position unchanged`);
    } else {
      await review.assert(`(() => {
        const motion=window.__fileReviewMotion.summary();
        return motion.listWidth.changedFrames <= 1 && motion.listWidth.reversals === 0
          && motion.summaryInset.changedFrames <= 1 && motion.summaryInset.reversals === 0;
      })()`, `${name}: file review changes width and summary reservation in one layout step`);
      await review.assert(`(() => {
        const motion=window.__fileReviewMotion.summary();
        return motion.scrollTop.reversals === 0
          && motion.scrollTop.distance <= Math.abs(motion.last.scrollTop-motion.first.scrollTop)+1;
      })()`, `${name}: scroll correction reaches the final position without bouncing`);
    }
  };
  const prepareTarget = async selector => {
    await review.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center' })`);
    await review.settle();
    await review.evaluate('new Promise(resolve => setTimeout(resolve, 400))');
  };
  const beginMotion = () => review.evaluate(`(${installReviewLayoutSampler.toString()})()`);

  await review.viewport(1800, 1000);
  await review.reducedMotion(false);
  await review.reloadWithFixture(`(${installFileReviewFixture.toString()})()`);
  await review.waitFor('Boolean(document.querySelector(".pd-virtual-row")) && Boolean(document.querySelector(".pd-summary-dock:not([hidden]) .pd-summary-card")) && Boolean(document.querySelector(".pd-conversation-changes"))');
  await review.assert('!matchMedia("(prefers-reduced-motion: reduce)").matches', 'The jitter regression runs with layout animations enabled');
  await prepareTarget(file('src/engine.ts'));
  await review.screenshot('summary-file-before');

  await beginMotion();
  await review.click(file('src/engine.ts'));
  await finishMotion('summary-file-open-motion');
  await review.assert('Boolean(document.querySelector(".pd-changes-panel .pd-changes-code"))', 'The file opens in the change panel');
  await review.screenshot('summary-file-open');

  await prepareTarget(file('src/layout.ts'));
  await beginMotion();
  await review.click(file('src/layout.ts'));
  await finishMotion('summary-file-switch-motion', true);
  await review.assert('document.querySelector(".pd-changes-file.is-selected")?.title === "src/layout.ts"', 'Switching files selects the requested diff');
  await review.screenshot('summary-file-switched');

  await beginMotion();
  await review.click('.pd-changes-panel header button[aria-label]');
  await finishMotion('summary-file-close-motion');
  await review.assert('!document.querySelector(".pd-changes-panel") && Boolean(document.querySelector(".pd-summary-dock:not([hidden]) .pd-summary-card"))', 'Closing file review restores the available summary dock');
  await review.screenshot('summary-file-closed');

  // Explicit summary toggles animate. Their remembered animation preference
  // must not leak into the next automatic resize caused by file review.
  const finishSummaryToggle = async () => {
    await review.evaluate('Promise.race([Promise.allSettled(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity).map(animation => animation.finished)), new Promise(resolve => setTimeout(resolve, 1500))])');
    await review.settle();
  };
  await review.click('.pd-conversation-summary-btn');
  await review.waitFor('document.querySelector(".pd-summary-dock").hidden');
  await finishSummaryToggle();
  await review.click('.pd-conversation-summary-btn');
  await review.waitFor('Boolean(document.querySelector(".pd-summary-dock:not([hidden]) .pd-summary-card"))');
  await finishSummaryToggle();
  await prepareTarget(file('src/engine.ts'));

  await beginMotion();
  await review.click(file('src/engine.ts'));
  await finishMotion('summary-file-open-after-toggle-motion');
  await review.assert('Boolean(document.querySelector(".pd-changes-panel .pd-changes-code"))', 'File review still opens after manually toggling the summary');
  await beginMotion();
  await review.click('.pd-changes-panel header button[aria-label]');
  await finishMotion('summary-file-close-after-toggle-motion');
  await review.assert('!document.querySelector(".pd-changes-panel") && Boolean(document.querySelector(".pd-summary-dock:not([hidden]) .pd-summary-card"))', 'Closing review after manual toggles restores the summary without a second resize animation');
  await review.screenshot('summary-file-after-manual-toggle');

  await review.viewport(2700, 1000);
  await prepareTarget(file('src/engine.ts'));
  await review.click(file('src/engine.ts'));
  await review.waitFor('Boolean(document.querySelector(".pd-changes-panel")) && !document.querySelector(".pd-summary-dock").hidden');
  await review.assert(`(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const toolbar = rect('.pd-summary-toolbar.is-docked');
    return Math.abs(toolbar.left - rect('.pd-summary-dock').left) <= 1
      && Math.abs(toolbar.right - rect('.pd-changes-panel').left) <= 1;
  })()`, 'When both panels fit, the summary toolbar stays over the rail and clear of file review');
  await review.screenshot('summary-file-ultrawide');
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; };
  const noop = async () => {};
  await summaryFileReview({ evaluate: async value => compile(value), waitFor: async value => compile(value), assert: async value => compile(value), record: async (_name, value) => compile(value), reloadWithFixture: async value => compile(value), reducedMotion: noop, viewport: noop, click: noop, screenshot: noop, settle: noop });
  console.log(`Prepared ${count} summary file-review expressions; no browser launched.`);
}
