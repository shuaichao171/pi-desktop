// Prepare: node tests/fixtures/model-settings/reasoning-layout-scenarios.mjs --check
// Run after build: node tests/fixtures/model-settings/run.mjs --run --scenario=reasoning-layout-scenarios.mjs
// Uses the runner's isolated browser and simulated bridge; no real model calls.

function installCodexLayoutFixture() {
  const fixture = window.__modelReview;
  const agent = {
    id: 'codex', kind: 'acp', displayName: 'Codex', accentColor: '#10A37F',
    capabilities: { streamsThinking: true, interrupt: true, steer: true, thinkingLevels: false,
      slashCommands: true, extensions: false, images: true,
      session: { branch: false, fork: false, editUserMessage: false, rewind: false } },
    models: [{ id: 'gpt-6-astra', name: '6 Astra' }], currentModelId: 'gpt-6-astra',
    options: [{ id: 'layout_reasoning', name: 'Reasoning effort', category: 'thought_level', currentValue: 'ultra', values: [
      { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra high' },
      { value: 'max', name: 'Max' }, { value: 'ultra', name: 'Ultra' },
    ] }],
  };
  Object.assign(fixture.agents.find(item => item.id === 'codex'), { readiness: 'ready', version: 'review', message: undefined });
  Object.assign(fixture.snapshot, { agent, model: agent.currentModelId, modelName: '6 Astra',
    modelProvider: 'acp:codex', thinkingLevel: 'off', availableThinkingLevels: ['off'] });
}

// Sample every animation frame: checking only the final rectangle misses a
// transient move between pointer release, bridge acknowledgement and React paint.
function installLayoutSampler(triggerSelector, popupSelector, sliderSelector) {
  window.__reasoningLayout?.stop();
  const rect = selector => {
    const r = document.querySelector(selector).getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  const sample = () => ({ trigger: rect(triggerSelector), popup: rect(popupSelector),
    slider: rect(sliderSelector), rail: rect(`${sliderSelector} .pd-reasoning-slider-rail`),
    label: document.querySelector(triggerSelector).textContent.trim(),
    value: document.querySelector(sliderSelector).getAttribute('aria-valuetext'),
    dragging: document.querySelector(sliderSelector).dataset.dragging === 'true' });
  let frame;
  const helper = window.__reasoningLayout = {
    baseline: sample(), samples: [],
    stop() { cancelAnimationFrame(frame); },
    point(index, count) {
      const rail = document.querySelector(`${sliderSelector} .pd-reasoning-slider-rail`).getBoundingClientRect();
      const thumb = document.querySelector(`${sliderSelector} [data-slider-thumb]`).getBoundingClientRect();
      return { x: thumb.left + thumb.width / 2, y: thumb.top + thumb.height / 2,
        targetX: rail.left + 13 + index / (count - 1) * (rail.width - 26) };
    },
    summary() {
      const samples = [...this.samples, sample()];
      const delta = {};
      for (const part of ['trigger', 'popup', 'slider', 'rail']) {
        delta[part] = {};
        for (const key of ['x', 'y', 'width', 'height']) {
          delta[part][key] = Math.max(...samples.map(s => Math.abs(s[part][key] - this.baseline[part][key])));
        }
      }
      return { baseline: this.baseline, last: samples.at(-1), frames: samples.length,
        draggingFrames: samples.filter(s => s.dragging).length, delta,
        stable: Object.values(delta).every(part => Object.values(part).every(value => value <= 1)) };
    },
  };
  const tick = () => { helper.samples.push(sample()); frame = requestAnimationFrame(tick); };
  frame = requestAnimationFrame(tick);
}

export default async function reasoningLayoutScenarios(review) {
  const f = 'window.__modelReview';
  const helper = 'window.__reasoningLayout';
  const codex = { trigger: '.pd-composer-model-trigger', popup: '.pd-composer-config-popover.is-model-controls',
    slider: '.is-model-controls .pd-reasoning-slider',
    current: `${f}.snapshot.agent.options.find(option => option.id === 'layout_reasoning').currentValue`,
    calls: `${f}.calls.filter(call => call.name === 'setAgentOption' && call.args[0] === 'layout_reasoning')`,
    values: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], labels: ['低', '中', '高', '极高', '最高', 'Ultra'] };
  const pi = { trigger: '.pd-composer-thinking-trigger', popup: '.pd-composer-config-popover.is-thinking',
    slider: '.is-thinking .pd-reasoning-slider', current: `${f}.snapshot.thinkingLevel`,
    calls: `${f}.calls.filter(call => call.name === 'setThinkingLevel')`,
    values: ['off', 'low', 'medium', 'high'], labels: ['关闭', '低', '中', '高'] };
  const begin = async config => {
    await review.settle();
    await review.evaluate(`(${installLayoutSampler.toString()})(${JSON.stringify(config.trigger)}, ${JSON.stringify(config.popup)}, ${JSON.stringify(config.slider)})`);
  };
  const stable = async name => {
    await review.record(name, `${helper}.summary()`);
    await review.assert(`${helper}.summary().stable`, `${name}: popup, slider, rail and trigger keep their position and size`);
  };
  const saved = async (config, index, before) => {
    const value = JSON.stringify(config.values[index]);
    const label = JSON.stringify(config.labels[index]);
    await review.waitFor(`${config.current} === ${value} && document.querySelector('${config.slider}')?.getAttribute('aria-valuenow') === '${index}'`);
    await review.assert(`${config.calls}.length === ${before + 1} && ${config.calls}.at(-1).args.at(-1) === ${value}
      && document.querySelector('${config.trigger}').getAttribute('aria-label').endsWith(${label})
      && document.querySelector('${config.trigger}').textContent.includes(${label})`,
    `Saving ${config.values[index]} updates the actual visible trigger text and commits the advertised option exactly once`);
  };
  const dragAll = async (config, name) => {
    for (let index = 0; index < config.values.length; index++) {
      const before = await review.evaluate(`${config.calls}.length`);
      const point = await review.evaluate(`${helper}.point(${index}, ${config.values.length})`);
      await review.mouseDown(point.x, point.y);
      await review.mouseMove(point.targetX, point.y, 3);
      await review.assert(`${config.calls}.length === ${before}
        && document.querySelector('${config.slider}').getAttribute('aria-valuenow') === '${index}'
        && document.querySelector('${config.slider}').getAttribute('aria-valuetext') === ${JSON.stringify(config.labels[index])}`,
      `Dragging to ${config.values[index]} previews the real label without saving early`);
      await stable(`${name}-drag-${config.values[index]}`);
      await review.mouseUp();
      await saved(config, index, before);
      // Preserve the first release screenshot even when running against the old
      // renderer, so its failing geometry record has a visual counterpart.
      if (index === 0) await review.screenshot(`${name}-first-release`);
      await stable(`${name}-release-${config.values[index]}`);
    }
  };
  const keyboardAll = async (config, name) => {
    for (let index = 0; index < config.values.length; index++) {
      const before = await review.evaluate(`${config.calls}.length`);
      await review.evaluate(`document.querySelector('${config.slider}').focus({ preventScroll: true })`);
      await review.key(index === 0 ? 'Home' : 'ArrowRight');
      await saved(config, index, before);
      await stable(`${name}-key-${config.values[index]}`);
    }
  };

  await review.reducedMotion(true);
  for (const width of [1440, 680]) {
    await review.viewport(width, width === 1440 ? 1000 : 720);
    await review.reloadWithFixture(`(${installCodexLayoutFixture.toString()})()`);
    await review.waitFor(`document.querySelector('${codex.trigger}')?.textContent.includes('6 Astra')`);
    await review.click(codex.trigger);
    await review.waitFor(`Boolean(document.querySelector('${codex.slider}'))`);
    await review.assert(`getComputedStyle(document.querySelector('.pd-composer-model-effort')).display !== 'none'`,
      `The ${width}px Codex case measures a visible effort label`);
    await begin(codex);
    await dragAll(codex, `reasoning-layout-codex-${width}`);
    await keyboardAll(codex, `reasoning-layout-codex-${width}`);
    await review.assert(`${helper}.summary().draggingFrames > 0`, 'Geometry includes samples taken while the pointer is held down');
    await review.screenshot(`reasoning-layout-codex-${width}-ultra`);
    await review.evaluate(`${helper}.stop()`);

    // Real window changes must still reposition the popup. Small containers
    // intentionally hide some trigger labels; they must not overflow the window.
    for (const resizeWidth of [520, 400]) {
      await review.viewport(resizeWidth, 620);
      await review.assert(`(() => {
        const r = document.querySelector('${codex.popup}').getBoundingClientRect();
        const t = document.querySelector('${codex.trigger}').getBoundingClientRect();
        return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight
          && Math.abs(r.bottom - (t.top - 6)) <= 1;
      })()`, `At ${resizeWidth}px the popup follows its resized trigger and stays within the viewport`);
      await begin(codex);
      await keyboardAll(codex, `reasoning-layout-codex-resize-${width}-${resizeWidth}`);
      await review.evaluate(`${helper}.stop()`);
      await review.screenshot(`reasoning-layout-codex-${width}-resize-${resizeWidth}`);
    }
    await review.key('Escape');
  }

  // Pi has a separate thinking trigger, but its width must obey the same rule.
  for (const width of [1440, 680]) {
    await review.viewport(width, width === 1440 ? 1000 : 720);
    await review.reloadWithFixture('window.__reasoningLayoutPi = true');
    await review.click(pi.trigger);
    await review.waitFor(`Boolean(document.querySelector('${pi.slider}'))`);
    await review.evaluate(`document.querySelector('${pi.slider}').focus({ preventScroll: true })`);
    await review.key('End');
    await review.waitFor(`${pi.current} === 'high'`);
    await begin(pi);
    await dragAll(pi, `reasoning-layout-pi-${width}`);
    await keyboardAll(pi, `reasoning-layout-pi-${width}`);
    await review.screenshot(`reasoning-layout-pi-${width}-high`);
    await review.evaluate(`${helper}.stop()`);
    await review.key('Escape');
  }
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; };
  const noop = async () => {};
  await reasoningLayoutScenarios({
    evaluate: async expression => { compile(expression); return expression.includes('.point(') ? { x: 150, y: 100, targetX: 200 } : 0; },
    reloadWithFixture: async expression => compile(expression), waitFor: async expression => compile(expression),
    assert: async expression => compile(expression), record: async (_name, expression) => compile(expression),
    reducedMotion: noop, viewport: noop, click: noop, key: noop, screenshot: noop, settle: noop,
    mouseDown: noop, mouseMove: noop, mouseUp: noop,
  });
  console.log(`Prepared ${count} reasoning-layout expressions; no browser launched.`);
}
