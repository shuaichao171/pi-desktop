// Prepare: node tests/fixtures/model-settings/reasoning-slider-scenarios.mjs --check
// Run after build: node tests/fixtures/model-settings/run.mjs --run --scenario=reasoning-slider-scenarios.mjs
// Only a dedicated browser, simulated agent settings and real pointer / keyboard events.

function installReasoningFixture() {
  const f = window.__modelReview;
  const choices = [
    { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra high' },
  ];
  const capabilities = { streamsThinking: true, interrupt: true, steer: true, thinkingLevels: false,
    slashCommands: true, extensions: false, images: true,
    session: { branch: false, fork: false, editUserMessage: false, rewind: false } };
  const base = { id: 'claude-code', kind: 'acp', displayName: 'Claude Code', capabilities,
    models: [{ id: 'review-model', name: 'Review reasoning model' }], currentModelId: 'review-model',
    options: [{ id: 'dynamic-effort', name: 'Reasoning', category: 'thought_level', currentValue: 'xhigh', values: choices }] };
  Object.assign(f.snapshot, { agent: base, model: 'review-model', modelName: 'Review reasoning model',
    modelProvider: 'acp:claude-code', thinkingLevel: 'off', availableThinkingLevels: ['off'] });
  window.__reasoningReview = {
    choices,
    publish() {
      const s = f.snapshot;
      f.emitAgent({ type: 'model', agent: s.agent, model: s.model, modelName: s.modelName,
        modelProvider: s.modelProvider, thinkingLevel: s.thinkingLevel,
        availableThinkingLevels: s.availableThinkingLevels, contextUsage: null });
    },
    setChoices(values, currentValue) {
      f.snapshot.agent.options[0] = { ...f.snapshot.agent.options[0], values, currentValue };
      this.publish();
    },
    installOrchestrator() {
      const variants = name => choices.map(choice => ({ value: `${name} (${choice.name})`, effort: choice.value, effortName: choice.name }));
      const models = [{ name: 'Planner Alpha', variants: variants('Planner Alpha') },
        { name: 'Executor Beta', variants: variants('Executor Beta') }];
      const agent = { ...base, id: 'antigravity', displayName: 'Antigravity', options: [],
        orchestrator: { models,
          planner: { currentValue: models[0].variants[1].value, defaultValue: models[0].variants[1].value },
          executor: { currentValue: models[1].variants[2].value, defaultValue: models[1].variants[2].value } } };
      Object.assign(f.snapshot, { agent, modelProvider: 'acp:antigravity' });
      const original = window.piDesktop.setAgentOption;
      window.piDesktop.setAgentOption = async (id, value) => {
        if (id.startsWith('__antigravity_orchestrator_')) {
          f.calls.push({ name: 'setAgentOption', args: [id, value] });
          const role = id.endsWith('planner') ? 'planner' : 'executor';
          f.snapshot.agent.orchestrator[role].currentValue = value;
          this.publish();
          return;
        }
        return original(id, value);
      };
      this.publish();
    },
  };
}

export default async function reasoningSliderScenarios(review) {
  const slider = '.is-model-controls .pd-reasoning-slider';
  const trigger = '.pd-composer-model-trigger';
  const panel = '.pd-composer-config-popover.is-model-controls';
  const f = 'window.__modelReview';
  const helper = 'window.__reasoningReview';
  const calls = `${f}.calls.filter(call => call.name === 'setAgentOption')`;
  const current = `${f}.snapshot.agent.options[0].currentValue`;
  const point = async () => review.evaluate(`(() => {
    const root = document.querySelector('${slider}').getBoundingClientRect();
    const thumb = document.querySelector('${slider} [data-slider-thumb]').getBoundingClientRect();
    return { left: root.left, right: root.right, width: root.width, x: thumb.left + thumb.width / 2, y: thumb.top + thumb.height / 2 };
  })()`);
  const counts = async () => review.evaluate(`${calls}.length`);
  const focus = async () => review.evaluate(`document.querySelector('${slider}').focus()`);

  await review.reloadWithFixture(`(${installReasoningFixture.toString()})()`);
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  await review.click(trigger);
  await review.waitFor(`document.querySelector('${slider}')?.getAttribute('aria-valuenow') === '3'`);
  await review.assert(`document.querySelector('${slider}').getAttribute('aria-valuetext') === '极高'
    && !document.querySelector('${panel} [data-model-speed]')`, 'A non-Codex agent uses the shared discrete effort slider without inventing a speed capability');

  // Continuous visual drag must not issue one backend request per move.
  let before = await counts();
  let p = await point();
  await review.mouseDown(p.x, p.y);
  await review.mouseMove(p.left + p.width * .45, p.y, 6);
  await review.assert(`${calls}.length === ${before} && ${current} === 'xhigh'
    && document.querySelector('${slider}').dataset.dragging === 'true'`, 'Dragging only previews; the acknowledged effort and bridge call count stay unchanged');
  await review.assert(`(() => { const t = document.querySelector('${slider} [data-slider-thumb]').getBoundingClientRect(); return Math.abs(t.left + t.width / 2 - ${p.left + p.width * .45}) < 3; })()`, 'The visible thumb tracks a continuous position between discrete effort stops');
  await review.screenshot('reasoning-slider-drag-preview');
  await review.mouseMove(p.left + 14, p.y, 5);
  await review.mouseUp();
  await review.waitFor(`${current} === 'low'`);
  await review.assert(`${calls}.length === ${before + 1} && ${calls}.at(-1).args[0] === 'dynamic-effort'`, 'Releasing a drag commits the final real effort exactly once');

  // Grabbing the thumb away from its center preserves the pointer offset.
  p = await point();
  await review.mouseDown(p.x + 6, p.y);
  await review.assert(`(() => { const t = document.querySelector('${slider} [data-slider-thumb]').getBoundingClientRect(); return Math.abs(t.left + t.width / 2 - ${p.x}) < 2; })()`, 'Pressing the edge of the thumb does not jump it to the pointer');
  await review.mouseMove(p.x + 6 + 35, p.y, 3);
  await review.key('Escape');
  await review.mouseUp();
  await review.assert(`Boolean(document.querySelector('${panel}')) && ${current} === 'low' && ${calls}.length === ${before + 1}`, 'Escape cancels an active drag without submitting or closing the picker');

  p = await point();
  await review.evaluate(`document.querySelector('${slider}').addEventListener('pointerdown', event => { window.__reasoningPointer = event.pointerId; }, { once: true })`);
  await review.mouseDown(p.x, p.y);
  await review.mouseMove(p.right - 14, p.y, 3);
  await review.evaluate(`document.querySelector('${slider}').dispatchEvent(new PointerEvent('pointercancel', { pointerId: window.__reasoningPointer, bubbles: true }))`);
  await review.mouseUp();
  await review.assert(`${current} === 'low' && ${calls}.length === ${before + 1}
    && document.querySelector('${slider}').dataset.dragging !== 'true'`, 'Pointer cancellation restores the acknowledged effort and sends no request');

  await focus();
  await review.key('ArrowRight');
  await review.waitFor(`${current} === 'medium'`);
  await review.key('End');
  await review.waitFor(`${current} === 'xhigh'`);
  await review.key('Home');
  await review.waitFor(`${current} === 'low'`);
  p = await point();
  await review.wheel(p.x, p.y, -40);
  await review.waitFor(`${current} === 'medium'`);
  await review.wheel(p.x, p.y, 40);
  await review.waitFor(`${current} === 'low'`);
  await review.assert(`document.activeElement === document.querySelector('${slider}')`, 'Keyboard and wheel adjustment retain slider focus');

  // Pending and failed saves must not leave a displayed draft pretending to be committed.
  await review.evaluate(`${f}.delays.setAgentOption = 'defer'`);
  await focus();
  await review.key('ArrowRight');
  await review.waitFor(`Boolean(${f}.pending.setAgentOption)`);
  before = await counts();
  await review.assert(`document.querySelector('${slider}').getAttribute('aria-disabled') === 'true'`, 'An outstanding setting save disables the slider');
  await review.key('End');
  await review.assert(`${calls}.length === ${before}`, 'A pending save cannot send a duplicate change');
  await review.evaluate(`delete ${f}.delays.setAgentOption; ${f}.pending.setAgentOption.reject(new Error('模拟强度保存失败')); delete ${f}.pending.setAgentOption`);
  await review.waitFor(`document.querySelector('${panel}').textContent.includes('模拟强度保存失败') && document.querySelector('${slider}').getAttribute('aria-disabled') !== 'true'`);
  await review.assert(`${current} === 'low' && document.querySelector('${slider}').getAttribute('aria-valuenow') === '0'`, 'A failed effort save restores the acknowledged selection');
  await focus();
  await review.key('ArrowRight');
  await review.waitFor(`${current} === 'medium'`);
  await review.screenshot('reasoning-slider-shared-acp');

  await review.reducedMotion(false);
  p = await point();
  await review.mouseMove(p.x, p.y);
  await review.waitFor(`document.querySelector('${slider}').dataset.reducedMotion === 'false'
    && document.querySelector('${slider} [data-slider-thumb] > span').getBoundingClientRect().width > 31.5`);
  await review.record('reasoning-slider-layout-dimensions', `(() => { const thumb = document.querySelector('${slider} [data-slider-thumb]'); const track = document.querySelector('${slider} .pd-reasoning-slider-track'); return { thumbWidth: thumb.getBoundingClientRect().width, trackHeight: track.getBoundingClientRect().height, faceWidth: thumb.firstElementChild.getBoundingClientRect().width, computedThumbWidth: getComputedStyle(thumb).width, computedTrackHeight: getComputedStyle(track).height }; })()`);
  await review.assert(`(() => { const thumb = document.querySelector('${slider} [data-slider-thumb]'); const track = document.querySelector('${slider} .pd-reasoning-slider-track'); return Math.abs(thumb.getBoundingClientRect().width - 28) < .25 && Math.abs(track.getBoundingClientRect().height - 24) < .25 && getComputedStyle(thumb).width === '28px' && getComputedStyle(track).height === '24px'; })()`, 'The independent visual thumb keeps a 28px layout over a 24px track while its spring scales the face on hover');
  await review.screenshot('reasoning-slider-spring-hover');
  await review.reducedMotion(true);

  before = await counts();
  p = await point();
  await review.mouseDown(p.x, p.y);
  await review.mouseMove(p.right - 14, p.y, 3);
  await review.evaluate(`${helper}.setChoices([{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }], 'high')`);
  await review.mouseUp();
  await review.assert(`${calls}.length === ${before} && ${current} === 'high'
    && document.querySelector('${slider}').dataset.dragging !== 'true'
    && document.querySelector('${slider}').getAttribute('aria-valuenow') === '1'`, 'Changing the advertised efforts during a drag cancels its old draft without submitting an obsolete value');

  // A late acknowledgement belongs to the old session, never the new panel.
  await review.evaluate(`${f}.delays.setAgentOption = 'defer'`);
  await focus();
  await review.key('Home');
  await review.waitFor(`Boolean(${f}.pending.setAgentOption)`);
  await review.evaluate(`(() => {
    const s = ${f}.snapshot;
    s.agent = structuredClone(s.agent);
    s.sessionId = 'reasoning-new-session';
    s.sessionPath += '-reasoning-new';
    s.agent.options[0].currentValue = 'high';
    ${f}.emitAgent({ ...structuredClone(s), type: 'ready' });
  })()`);
  await review.waitFor(`!document.querySelector('${panel}')`);
  await review.click(trigger);
  await review.waitFor(`document.querySelector('${slider}')?.getAttribute('aria-valuenow') === '1'`);
  await review.evaluate(`delete ${f}.delays.setAgentOption; ${f}.pending.setAgentOption.resolve(); delete ${f}.pending.setAgentOption`);
  await review.assert(`${f}.snapshot.sessionId === 'reasoning-new-session' && ${current} === 'high'
    && document.querySelector('${slider}').getAttribute('aria-valuetext') === '高'
    && document.querySelector('${slider}').getAttribute('aria-disabled') !== 'true'
    && document.activeElement?.hasAttribute('data-model-model')`, 'Resolving an old-session save neither changes nor closes or refocuses the new model panel');

  before = await counts();
  await review.evaluate(`${helper}.setChoices([{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }], 'default')`);
  const recovery = `${panel} .pd-reasoning-recovery`;
  await review.waitFor(`Boolean(document.querySelector('${recovery} [data-reasoning-value=high]'))`);
  await review.assert(`${current} === 'default' && !document.querySelector('${slider}')
    && document.querySelector('${recovery}').getAttribute('aria-label').includes('default')
    && document.querySelector('${recovery}').getAttribute('aria-valuenow') === null
    && document.querySelectorAll('${recovery} [data-reasoning-value]').length === 2
    && !document.querySelector('${recovery} [aria-checked=true], ${recovery} [aria-pressed=true]')
    && ${calls}.length === ${before}`, 'An unlisted current value exposes the actual recovery choices without pretending the first effort is selected or sending a change');
  await review.screenshot('reasoning-slider-unknown-value-recovery');
  await review.click(`${recovery} [data-reasoning-value=high]`);
  await review.waitFor(`${current} === 'high' && document.querySelector('${slider}')?.getAttribute('aria-valuenow') === '1'`);
  await review.assert(`${calls}.length === ${before + 1} && ${calls}.at(-1).args[1] === 'high' && !document.querySelector('${recovery}')`, 'Choosing a real recovery value commits it and restores the normal shared slider');

  await review.evaluate(`${helper}.setChoices([{ value: 'high', name: 'High' }], 'high')`);
  await review.assert(`!document.querySelector('${slider}') || document.querySelector('${slider}').getAttribute('aria-disabled') === 'true'`, 'A single advertised effort exposes no actionable slider');
  await review.assert(`Boolean(document.querySelector('${panel} [data-model-model]'))`, 'A model with one effort remains selectable');
  await review.evaluate(`${helper}.setChoices([], '')`);
  await review.assert(`!document.querySelector('${slider}') || document.querySelector('${slider}').getAttribute('aria-disabled') === 'true'`, 'An empty effort list cannot manufacture selectable values');
  // Removing the focused slider leaves focus on the document. Return focus to
  // a surviving panel control so Escape is handled by this picker.
  await review.evaluate(`document.querySelector('${panel} [data-model-model]').focus()`);
  await review.key('Escape');
  await review.waitFor(`!document.querySelector('${panel}') && document.activeElement === document.querySelector('${trigger}')`);

  // Planner and executor variants configure inside the unified model panel with sliders and executor prev/next buttons.
  await review.evaluate(`${helper}.installOrchestrator()`);
  await review.waitFor(`Boolean(document.querySelector('${trigger} .pd-composer-model-orchestrator'))`);
  await review.click('.pd-composer-model-trigger');
  const planner = '.is-model-controls [data-orchestrator-role=planner] .pd-reasoning-slider';
  const executor = '.is-model-controls [data-orchestrator-role=executor] .pd-reasoning-slider';
  await review.waitFor(`Boolean(document.querySelector('${planner}')) && Boolean(document.querySelector('${executor}'))`);
  await review.evaluate(`document.querySelector('${planner}').focus()`);
  await review.key('End');
  await review.waitFor(`${f}.snapshot.agent.orchestrator.planner.currentValue === 'Planner Alpha (Extra high)'`);
  await review.assert(`${calls}.at(-1).args[0] === '__antigravity_orchestrator_planner'
    && ${f}.snapshot.agent.orchestrator.executor.currentValue === 'Executor Beta (High)'`, 'The planner slider submits its full variant without changing the executor');
  await review.evaluate(`document.querySelector('${executor}').focus()`);
  await review.key('Home');
  await review.waitFor(`${f}.snapshot.agent.orchestrator.executor.currentValue === 'Executor Beta (Low)'`);
  await review.click('.is-model-controls [data-orchestrator-executor-next]');
  await review.waitFor(`${f}.snapshot.agent.orchestrator.executor.currentValue === 'Planner Alpha (Low)'`);
  await review.assert(`${calls}.at(-1).args[0] === '__antigravity_orchestrator_executor' && Boolean(document.querySelector('${panel}'))`, 'Stepping the executor keeps the unified model panel open');
  await review.screenshot('reasoning-slider-orchestrator');
  await review.key('Escape');

  // Pi adjusts effort only in its own compact picker; the catalog stays focused on models.
  await review.reloadWithFixture('window.__reasoningPi = true');
  await review.click('.pd-composer-thinking-trigger');
  const piSlider = '.is-thinking .pd-reasoning-slider';
  const piPanel = '.pd-composer-config-popover.is-thinking';
  await review.waitFor(`Boolean(document.querySelector('${piSlider}'))`);
  await review.assert(`(() => {
    const popup = document.querySelector('${piPanel}');
    const heading = popup.querySelector('.pd-reasoning-control-heading');
    return popup.querySelector('.pd-composer-picker-head strong').textContent === '思考强度'
      && heading.textContent.includes('GPT Review') && !heading.textContent.includes('思考强度')
      && popup.querySelector('.pd-reasoning-control-description').textContent === '强度越高，思考通常越充分，响应可能更慢。'
      && Math.abs(popup.getBoundingClientRect().width - 280) < 1;
  })()`, 'The compact Pi picker names its model and explains effort without repeating the title');
  await review.evaluate(`document.querySelector('${piSlider}').focus()`);
  await review.key('End');
  await review.waitFor(`${f}.snapshot.thinkingLevel === 'high'`);
  await review.assert(`${f}.calls.some(call => call.name === 'setThinkingLevel' && call.args[0] === 'high')
    && document.querySelector('${piPanel} .pd-reasoning-control-heading strong').textContent === '高'`, 'Pi submits only its advertised thinking level and updates the visible selection');
  await review.screenshot('reasoning-slider-pi-thinking');
  await review.key('Home');
  await review.waitFor(`${f}.snapshot.thinkingLevel === 'off'`);
  await review.key('Escape');
  await review.assert(`document.activeElement === document.querySelector('.pd-composer-thinking-trigger')`, 'Closing the effort picker returns focus to its trigger');
  await review.click(trigger);
  await review.waitFor(`Boolean(document.querySelector('.pd-composer-provider-browser'))`);
  await review.assert(`!document.querySelector('.is-model .pd-reasoning-control, .is-model [role=slider]')
    && Boolean(document.querySelector('.pd-composer-picker-search'))
    && Boolean(document.querySelector('.is-model .pd-composer-model-actions'))
    && ${f}.snapshot.thinkingLevel === 'off'`, 'The Pi catalog keeps search, providers and management actions without a duplicate effort control');
  await review.screenshot('reasoning-slider-pi-catalog-dark');
  await review.viewport(520, 620);
  await review.evaluate("document.documentElement.dataset.theme = 'light'");
  await review.assert(`(() => { const r = document.querySelector('.pd-composer-config-popover').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; })()`, 'The Pi model catalog fits a narrow viewport');
  await review.screenshot('reasoning-slider-pi-catalog-narrow-light');
  await review.key('Escape');

  // Long model names and both translations must fit without pushing the level out of view.
  await review.viewport(400, 620);
  const longModelName = 'Review reasoning model with a deliberately long deployment name';
  for (const locale of ['zh-CN', 'en-US']) {
    const descriptionText = locale === 'zh-CN'
      ? '强度越高，思考通常越充分，响应可能更慢。'
      : 'Higher effort allows more reasoning, but may take longer.';
    await review.reloadWithFixture(`localStorage.setItem('pi-desktop.locale', '${locale}'); ${f}.snapshot.modelName = ${JSON.stringify(longModelName)};`);
    await review.click('.pd-composer-thinking-trigger');
    await review.waitFor(`Boolean(document.querySelector('${piSlider}'))`);
    await review.screenshot(`reasoning-slider-pi-thinking-narrow-${locale.toLowerCase()}`);
    await review.record(`reasoning-slider-pi-thinking-narrow-${locale.toLowerCase()}-layout`, `(() => {
      const popup = document.querySelector('${piPanel}');
      const heading = popup.querySelector('.pd-reasoning-control-heading');
      const description = popup.querySelector('.pd-reasoning-control-description');
      return {
        language: document.documentElement.lang,
        viewport: { width: innerWidth, height: innerHeight },
        popup: popup.getBoundingClientRect().toJSON(),
        popupWidth: { client: popup.clientWidth, scroll: popup.scrollWidth },
        heading: heading.textContent,
        modelName: heading.querySelector('span').title,
        selectedLevel: heading.querySelector('strong').getBoundingClientRect().toJSON(),
        description: description.textContent,
        descriptionWidth: { client: description.clientWidth, scroll: description.scrollWidth },
      };
    })()`);
    await review.assert(`(() => {
      const popup = document.querySelector('${piPanel}');
      const rect = popup.getBoundingClientRect();
      const heading = popup.querySelector('.pd-reasoning-control-heading');
      const level = heading.querySelector('strong').getBoundingClientRect();
      const description = popup.querySelector('.pd-reasoning-control-description');
      return document.documentElement.lang === '${locale}'
        && heading.textContent.includes(${JSON.stringify(longModelName)})
        && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
        && level.left >= rect.left && level.right <= rect.right
        && popup.scrollWidth <= popup.clientWidth && description.scrollWidth <= description.clientWidth
        && description.textContent === ${JSON.stringify(descriptionText)};
    })()`, 'A long model name keeps the selected effort and translated explanation visible in a narrow window');
    await review.key('Escape');
  }
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; };
  const noop = async () => {};
  await reasoningSliderScenarios({
    evaluate: async expression => { compile(expression); return expression.includes('getBoundingClientRect') ? { left: 0, right: 300, width: 300, x: 150, y: 100 } : 0; },
    reloadWithFixture: async expression => compile(expression), waitFor: async expression => compile(expression), assert: async expression => compile(expression),
    record: async (_name, expression) => compile(expression),
    reducedMotion: noop, viewport: noop, click: noop, key: noop, screenshot: noop, mouseDown: noop, mouseMove: noop, mouseUp: noop, wheel: noop,
  });
  console.log(`Prepared ${count} shared reasoning-slider expressions; no browser launched.`);
}
