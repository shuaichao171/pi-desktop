import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compilePanel } from './helpers/settings-panel.mjs';

const mountPanel = compilePanel('ModelSettingsPanel');
const flush = () => new Promise(resolve => setImmediate(resolve));
const provider = id => ({
  provider: id, name: id, custom: false, configured: true, resettable: true, editable: false,
  modelsEditable: true, configModelIds: ['shared'], baseUrl: 'https://example.invalid/' + id, api: 'openai-completions',
  models: ['shared', 'second'].map(model => ({ id: model, provider: id, name: model, contextWindow: 16000, maxTokens: 1024, reasoning: false, input: ['text'] })),
});

// Render the real settings actions with an in-memory catalog and no network or credentials.
function mount() {
  const writes = [], cancellations = [], tests = [];
  const state = {
    bridge: {
      testProviderModel({ requestId }) {
        const test = Promise.withResolvers();
        tests.push({ ...test, requestId });
        return test.promise;
      },
      async cancelProviderModelTest(id) { cancellations.push(id); },
    },
    status: 'idle', cwd: '/project', modelProvider: 'original', model: 'second',
    modelProviders: [provider('original'), provider('other')], models: [], availableThinkingLevels: [], providerAuth: [],
    async refreshModelProviders() {}, async refreshModels() {}, async refreshProviderAuth() {},
    async resetProvider(id) { writes.push(['reset', id]); },
    async saveProviderModels(request) { writes.push([request.remove ? 'remove' : 'save', request.provider, request.remove?.[0] ?? request.upsert[0].id]); },
  };
  const render = mountPanel(state, { '../providerMark': { providerMarkStyle: () => ({}), providerInitial: name => name[0] } });
  const click = action => {
    const button = render().find(node => node.props['data-action'] === action);
    assert.ok(button && !button.props.disabled, action);
    button.props.onClick();
  };
  return { state, click, writes, render, tests, cancellations };
}

for (const [action, expected] of [['reset-provider', ['reset', 'original']], ['remove-model', ['remove', 'original', 'shared']]]) {
  test(`${action} stays bound to the provider that opened the dialog when the active model changes`, async () => {
    const app = mount();
    app.click(action);
    app.state.modelProvider = 'other';
    app.click('confirm-remove');
    await flush();
    assert.deepEqual(app.writes, [expected]);
  });
}

test('a disappearing provider cannot redirect deletion to a matching model in the fallback catalog', async () => {
  const app = mount();
  app.click('remove-model');
  app.state.modelProviders = [provider('other')];
  app.click('confirm-remove');
  await flush();
  assert.deepEqual(app.writes, []);
  assert.ok(app.render().some(node => node.props.children === 'settings.modelCatalogChanged'));
});

test('a stale model editor keeps the draft instead of overwriting the refreshed model', async () => {
  const app = mount();
  app.click('edit-model');
  const original = app.state.modelProviders[0];
  const updated = provider('original');
  updated.models[0].maxTokens = 8192;
  app.state.modelProviders = [updated];
  const editor = () => app.render().find(node => node.type?.name === 'ModelEditor');
  assert.equal(await editor().props.onSave({ ...original.models[0], name: 'draft' }), false);
  assert.deepEqual(app.writes, []);
  assert.equal(editor().props.model, original.models[0]);
  app.state.modelProviders = [provider('original')];
  assert.equal(await editor().props.onSave({ ...original.models[0], name: 'draft' }), true);
  assert.deepEqual(app.writes, [['save', 'original', 'shared']]);
});

test('discovered models are not imported into a replacement connection using the same provider id', async () => {
  const app = mount();
  app.click('discover-models');
  app.state.modelProviders = [{ ...provider('original'), baseUrl: 'https://replacement.invalid/' }];
  const editor = app.render().find(node => node.type?.name === 'ProviderEditor');
  assert.equal(await editor.props.onSave({ models: [{ id: 'from-first-server' }] }), false);
  assert.deepEqual(app.writes, []);
});

test('a delayed inference result cannot validate the replacement connection or supersede its test', async () => {
  const app = mount();
  app.click('test-model');
  const updated = { ...app.state.modelProviders[0], baseUrl: 'https://replacement.invalid/' };
  app.state.modelProviders = [updated];
  app.render();
  assert.deepEqual(app.cancellations, [app.tests[0].requestId]);
  app.click('test-model');
  app.tests[0].resolve({ ok: true, elapsedMs: 10 });
  await flush();
  assert.ok(app.render().some(node => node.props.children === 'settings.modelTestRunning'));
  app.tests[1].resolve({ ok: false, error: 'new endpoint unavailable' });
  await flush();
  assert.ok(app.render().some(node => node.props.children === 'new endpoint unavailable'));
});

test('replacing the host cancels inference on its original bridge and discards a late failure', async () => {
  const app = mount();
  app.click('test-model');
  const foreign = [];
  app.state.bridge = { async cancelProviderModelTest(id) { foreign.push(id); } };
  app.render();
  assert.deepEqual(foreign, []);
  assert.deepEqual(app.cancellations, [app.tests[0].requestId]);
  app.tests[0].reject(new Error('obsolete failure'));
  await flush();
  assert.ok(!app.render().some(node => node.props.className?.includes('pd-model-settings-model-test')));
});
