import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compilePanel } from './helpers/settings-panel.mjs';
import * as metrics from '../packages/ui/src/conversationMetrics.ts';
import * as balance from '../packages/ui/src/usageDisplay.ts';
import * as quota from '../packages/ui/src/agentQuotaDisplay.ts';

const flush = () => new Promise(resolve => setImmediate(resolve));
const modules = {
  '../focusStore': { useFocusAwarePoll() {} },
  '../conversationMetricsPreferences': { useConversationMetricsPreferences: () => [{ tokens: true }] },
  '../usageDisplay': balance, '../agentQuotaDisplay': quota, '../conversationMetrics': metrics,
};
const mountDock = compilePanel('ConversationMetrics');
const mountBalance = compilePanel('ConversationMetrics', 'ProviderBalance');
const mountQuota = compilePanel('ConversationMetrics', 'AgentQuotaMetric');

test('the metrics dock drops previous host totals and responses for the wrong session', async () => {
  const sample = { sessionId: 'same', tokens: { input: 123, output: 1, total: 124 } };
  const state = { bridge: { getSessionStats: async () => sample }, sessionId: 'same', cwd: '/workspace',
    messages: [{}], runs: [], status: 'idle', modelProviders: [] };
  const render = mountDock(state, modules);
  const visible = () => render().some(node => node.props.className === 'pd-metrics-trigger');
  render(); await flush();
  assert.equal(visible(), true);
  const pending = Promise.withResolvers();
  state.bridge = { getSessionStats: () => pending.promise };
  assert.equal(visible(), false);
  pending.resolve(sample); await flush();
  assert.equal(visible(), true);
  state.bridge.getSessionStats = async () => ({ ...sample, sessionId: 'another' });
  state.status = 'busy';
  render(); await flush();
  assert.equal(visible(), false);
});

test('editing a balance query under the same provider ID retires the previous reading and request', async () => {
  const calls = [];
  const result = remaining => ({ ok: true, data: [{ remaining, unit: 'USD' }], queriedAt: 1000 });
  const source = userId => [{ provider: 'p', usageQuery: { enabled: true, template: 'newapi', userId } }];
  const state = { modelProvider: 'p', modelProviders: source('one'),
    bridge: { queryProviderUsage() { const call = Promise.withResolvers(); calls.push(call); return call.promise; } } };
  const render = mountBalance(state, modules);
  const button = () => render()[0].props;
  render(); calls[0].resolve(result(42)); await flush();
  assert.equal(button().children, '$42.00');
  state.modelProviders = source('one');
  button().onClick();
  render();
  assert.equal(calls.length, 2);
  state.modelProviders = source('two');
  const pending = button();
  assert.notEqual(pending.children, '$42.00');
  assert.doesNotMatch(pending.title, /42\.00/);
  assert.equal(calls.length, 3);
  calls[2].resolve(result(17)); await flush();
  calls[1].resolve(result(99)); await flush();
  assert.equal(button().children, '$17.00');
});

test('failed agent quota reads can only reuse a measurement from the same host', async () => {
  const state = { bridge: { readAgentQuota: async () => ({ ok: true, windows: [{ kind: 'weekly', usedPercent: 10 }], queriedAt: 1000 }) } };
  const render = mountQuota(state, modules);
  const button = () => render({ agentId: 'agent' })[0].props;
  button(); await flush();
  assert.match(button().title, /agentQuota.weekly/);
  state.bridge = { readAgentQuota: async () => { throw new Error('offline'); } };
  button(); await flush();
  assert.doesNotMatch(button().title, /agentQuota.weekly/);
});
