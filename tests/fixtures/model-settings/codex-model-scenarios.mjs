// Prepare: node tests/fixtures/model-settings/codex-model-scenarios.mjs --check
// Run after build: node tests/fixtures/model-settings/run.mjs --run --scenario=codex-model-scenarios.mjs
// Renderer fixtures only: no real model requests or user browser sessions.

function installCodexModelFixture() {
  const fixture = window.__modelReview;
  const agent = {
    id: 'codex', kind: 'acp', displayName: 'Codex', accentColor: '#10A37F',
    capabilities: {
      streamsThinking: true, interrupt: true, steer: true, thinkingLevels: false,
      slashCommands: true, extensions: false, images: true,
      session: { branch: false, fork: false, editUserMessage: false, rewind: false },
    },
    models: [
      { id: 'gpt-review-sol', name: 'GPT Review Sol' },
      { id: 'gpt-review-astra', name: 'GPT Review Astra' },
      ...Array.from({ length: 12 }, (_, index) => ({ id: `review-model-${index}`, name: `Review Model ${index + 1}` })),
    ],
    currentModelId: 'gpt-review-sol',
    options: [
      { id: '__desktop_approval', name: 'Approval', category: 'approval', currentValue: 'bypass', values: [{ value: 'bypass', name: 'Bypass' }, { value: 'agent', name: 'Agent default' }] },
      { id: 'review_reasoning', name: 'Reasoning effort', category: 'thought_level', currentValue: 'xhigh', values: [
        { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra high' },
      ] },
      { id: 'review_speed', name: 'Speed', category: 'speed', currentValue: 'off', values: [
        { value: 'off', name: 'Standard', description: 'Standard processing speed' },
        { value: 'on', name: 'Fast', description: 'Faster processing with increased usage' },
      ] },
    ],
  };
  Object.assign(fixture.agents.find(item => item.id === 'codex'), { readiness: 'ready', version: 'review', message: undefined });
  Object.assign(fixture.snapshot, {
    agent, model: agent.currentModelId, modelName: agent.models[0].name,
    modelProvider: 'acp:codex', thinkingLevel: 'off', availableThinkingLevels: ['off'],
  });
  const saved = structuredClone(fixture.snapshot);
  window.__codexModelReview = {
    publish() {
      const s = fixture.snapshot;
      fixture.emitAgent({ type: 'model', agent: s.agent, model: s.model, modelName: s.modelName,
        modelProvider: s.modelProvider, thinkingLevel: s.thinkingLevel, availableThinkingLevels: s.availableThinkingLevels, contextUsage: null });
    },
    switchSession(id, speed) {
      Object.assign(fixture.snapshot, structuredClone(saved), {
        sessionId: id, sessionPath: `${saved.sessionPath}-${id}`,
      });
      fixture.snapshot.agent.options.find(option => option.category === 'speed').currentValue = speed;
      fixture.emitAgent({ ...structuredClone(fixture.snapshot), type: 'ready' });
    },
  };
}

export default async function codexModelScenarios(review) {
  const trigger = '.pd-composer-model-trigger';
  const panel = '.pd-model-control-panel';
  const popup = '.pd-composer-config-popover.is-model-controls';
  const speed = `${panel} [data-model-speed]`;
  const slider = `${panel} .pd-reasoning-slider`;
  const fixture = 'window.__modelReview';
  const helper = 'window.__codexModelReview';
  const selectedSpeed = `${fixture}.snapshot.agent.options.find(option => option.category === 'speed').currentValue`;
  const selectedEffort = `${fixture}.snapshot.agent.options.find(option => option.category === 'thought_level').currentValue`;
  const optionCalls = `${fixture}.calls.filter(call => call.name === 'setAgentOption')`;
  const visiblePanel = `Boolean(document.querySelector('${panel} [data-model-model]'))`;
  const withinViewport = `(() => { const r = document.querySelector('${popup}').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; })()`;

  await review.reloadWithFixture(`(${installCodexModelFixture.toString()})()`);
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  await review.waitFor(`document.querySelector('${trigger}')?.textContent.includes('GPT Review Sol')`);
  await review.click(trigger);
  await review.waitFor(visiblePanel);
  await review.assert(`document.querySelector('${speed}').getAttribute('aria-pressed') === 'false'
    && document.querySelector('${slider}').getAttribute('role') === 'slider'
    && document.querySelector('${panel}').textContent.includes('极高')`,
    'The compact Codex panel shows localized effort, the shared slider and inactive Fast control');
  await review.assert(`(() => { const a = document.querySelector('${speed}').getBoundingClientRect(); const b = document.querySelector('${panel} [data-model-model]').getBoundingClientRect(); const c = document.querySelector('${slider}').getBoundingClientRect(); return a.left < b.left && a.top < c.top && b.top < c.top; })()`,
    'Fast sits to the left of the model choice, above the reasoning slider');
  await review.screenshot('codex-model-panel-dark');

  await review.click(speed);
  await review.waitFor(`Boolean(document.querySelector('${popup} [data-option-value=on]'))`);
  await review.assert(`document.querySelector('${popup} [data-option-value=off]').getAttribute('aria-checked') === 'true'`,
    'The speed subview reflects the agent-provided current option');
  await review.click(`${popup} [data-option-value=on]`);
  await review.waitFor(`${visiblePanel} && document.querySelector('${speed}').getAttribute('aria-pressed') === 'true'`);
  await review.assert(`${selectedSpeed} === 'on' && ${optionCalls}.at(-1).args[0] === 'review_speed'
    && ${optionCalls}.at(-1).args[1] === 'on' && Boolean(document.querySelector('${trigger} .pd-model-fast-indicator'))`,
    'Fast uses the dynamic option id, returns to the panel and appears in the trigger');
  await review.screenshot('codex-model-panel-fast');

  await review.evaluate(`document.querySelector('${slider}').focus()`);
  await review.key('ArrowLeft');
  await review.waitFor(`${selectedEffort} === 'high'`);
  await review.assert(`${visiblePanel} && document.querySelector('${panel}').textContent.includes('高')
    && ${optionCalls}.at(-1).args[0] === 'review_reasoning' && ${optionCalls}.at(-1).args[1] === 'high'`,
    'The slider arrow key selects the previous real effort without closing the panel');
  await review.evaluate(`document.querySelector('${slider}').focus()`);
  await review.key('Home');
  await review.waitFor(`${selectedEffort} === 'low'`);
  await review.evaluate(`document.querySelector('${slider}').focus()`);
  await review.key('End');
  await review.waitFor(`${selectedEffort} === 'xhigh'`);
  await review.click(slider);
  await review.waitFor(`${selectedEffort} === 'high'`);
  await review.assert(`${optionCalls}.at(-1).args[1] === 'high' && document.activeElement === document.querySelector('${slider}')`,
    'Clicking the reasoning track commits on pointer release and keeps slider focus');
  await review.key('End');
  await review.waitFor(`${selectedEffort} === 'xhigh'`);

  await review.click(`${panel} [data-model-model]`);
  await review.waitFor(`Boolean(document.querySelector('${popup} [data-model-id=gpt-review-astra]'))`);
  await review.assert(`document.querySelector('${popup} [data-model-id=gpt-review-sol]').getAttribute('aria-checked') === 'true'`,
    'The model list marks the current model');
  await review.screenshot('codex-model-list-dark');
  await review.click(`${popup} [data-model-id=gpt-review-astra]`);
  await review.waitFor(`${visiblePanel} && document.querySelector('${trigger}').textContent.includes('GPT Review Astra')`);
  await review.assert(`${fixture}.calls.some(call => call.name === 'setModel' && call.args[0] === 'acp:codex' && call.args[1] === 'gpt-review-astra')
    && ${selectedSpeed} === 'on' && document.querySelector('${speed}').getAttribute('aria-pressed') === 'true'`,
    'Choosing a model returns to the compact panel and preserves Fast');

  await review.click(speed);
  await review.assert(`document.activeElement === document.querySelector('${popup} [data-option-value=on]')`,
    'Opening speed focuses the selected Fast choice rather than the first choice');
  await review.click(`${popup} [data-model-back]`);
  await review.waitFor(visiblePanel);
  await review.click(speed);
  await review.evaluate(`${fixture}.failures.setAgentOption = '模拟速度保存失败'`);
  await review.click(`${popup} [data-option-value=off]`);
  await review.waitFor(`document.querySelector('${popup}')?.textContent.includes('模拟速度保存失败')`);
  await review.assert(`${selectedSpeed} === 'on' && Boolean(document.querySelector('${trigger} .pd-model-fast-indicator'))
    && document.querySelector('${popup} [data-option-value=on]').getAttribute('aria-checked') === 'true'`,
    'A failed speed save retains the acknowledged value and keeps its error visible for retry');
  await review.evaluate(`delete ${fixture}.failures.setAgentOption`);
  await review.click(`${popup} [data-option-value=off]`);
  await review.waitFor(`${visiblePanel} && document.querySelector('${speed}').getAttribute('aria-pressed') === 'false'`);
  await review.assert(`${selectedSpeed} === 'off' && !document.querySelector('${trigger} .pd-model-fast-indicator')
    && !document.querySelector('${popup}').textContent.includes('模拟速度保存失败')`,
    'Retry disables Fast and clears the previous error');

  await review.click(`${panel} [data-model-close]`);
  await review.waitFor(`!document.querySelector('${popup}')`);
  await review.click('.pd-composer-agent-options-trigger');
  await review.waitFor('Boolean(document.querySelector(".is-agentOptions [data-option-id=__desktop_approval]"))');
  await review.assert('!document.querySelector(".is-agentOptions [data-option-id=review_speed]")',
    'The separate agent options retain approval settings without duplicating speed');
  await review.key('Escape');
  await review.click(trigger);
  await review.waitFor(visiblePanel);
  await review.evaluate(`${helper}.switchSession('codex-fast-session', 'on')`);
  await review.waitFor(`!document.querySelector('${popup}') && Boolean(document.querySelector('${trigger} .pd-model-fast-indicator'))`);
  await review.click(trigger);
  await review.waitFor(`${visiblePanel} && document.querySelector('${speed}').getAttribute('aria-pressed') === 'true'`);
  await review.evaluate(`${helper}.switchSession('codex-standard-session', 'off')`);
  await review.waitFor(`!document.querySelector('${popup}') && !document.querySelector('${trigger} .pd-model-fast-indicator')`);
  await review.click(trigger);
  await review.waitFor(`${visiblePanel} && document.querySelector('${speed}').getAttribute('aria-pressed') === 'false'`);
  await review.assert('true', 'Switching sessions closes the picker and refreshes Fast from the active session');

  await review.viewport(520, 620);
  await review.assert(withinViewport, 'The compact model panel stays inside a narrow viewport');
  await review.screenshot('codex-model-panel-narrow-dark');
  await review.evaluate(`document.documentElement.dataset.theme = 'light'`);
  await review.screenshot('codex-model-panel-narrow-light');
  await review.click(`${panel} [data-model-model]`);
  await review.waitFor(`Boolean(document.querySelector('${popup} [data-model-id=review-model-11]'))`);
  await review.assert(withinViewport, 'The scrollable model list stays inside a narrow viewport');
  await review.screenshot('codex-model-list-narrow-light');
  await review.click(`${popup} [data-model-id=review-model-11]`);
  await review.waitFor(`${visiblePanel} && document.querySelector('${trigger}').textContent.includes('Review Model 12')`);
  await review.click(`${panel} [data-model-model]`);
  await review.assert(`(() => { const selected = document.querySelector('${popup} [data-model-id=review-model-11]'); const box = selected.getBoundingClientRect(); const list = selected.parentElement.getBoundingClientRect(); return document.activeElement === selected && box.top >= list.top && box.bottom <= list.bottom; })()`,
    'Reopening the model list focuses and scrolls to the selected model near the end');
  await review.click(`${popup} [data-model-back]`);

  await review.click(`${panel} [data-model-close]`);
  await review.evaluate(`(() => { const s = ${fixture}.snapshot; s.agent.options = s.agent.options.filter(option => option.category === 'approval'); ${helper}.publish(); })()`);
  await review.click(trigger);
  await review.waitFor(visiblePanel);
  await review.assert(`!document.querySelector('${speed}') && !document.querySelector('${slider}')`,
    'Unsupported speed and effort controls are absent');
  await review.click(`${panel} [data-model-model]`);
  await review.click(`${popup} [data-model-id=gpt-review-sol]`);
  await review.waitFor(`${visiblePanel} && document.querySelector('${trigger}').textContent.includes('GPT Review Sol')`);
  await review.screenshot('codex-model-panel-model-only');
  await review.key('Escape');
  await review.waitFor(`!document.querySelector('${popup}')`);
  await review.assert(`document.activeElement === document.querySelector('${trigger}')`, 'Escape returns focus to the model trigger');
}

if (process.argv.includes('--check')) {
  let count = 0;
  const compile = expression => { new Function(expression); count++; };
  const noop = async () => {};
  await codexModelScenarios({
    evaluate: async value => compile(value), reloadWithFixture: async value => compile(value),
    waitFor: async value => compile(value), assert: async value => compile(value),
    reducedMotion: noop, viewport: noop, click: noop, key: noop, screenshot: noop,
  });
  console.log(`Prepared ${count} Codex model expressions; no browser launched.`);
}
