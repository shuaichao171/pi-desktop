import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectBalanceProvider } from '../packages/agent/src/providerBalance.ts';

test('native balance detection matches the parsed provider host instead of arbitrary URL text', () => {
  for (const url of [
    'https://relay.example/api.deepseek.com/v1',
    'https://relay.example/?upstream=openrouter.ai',
    'https://api.siliconflow.cn.relay.example/v1',
    'https://api.stepfun.ai@relay.example/v1',
    'https://notopenrouter.ai/v1',
    'not-a-url/api.novita.ai',
    'file://api.deepseek.com/v1',
  ]) assert.equal(detectBalanceProvider(url), null, url);
  assert.equal(detectBalanceProvider('https://API.DEEPSEEK.COM/v1'), 'deepseek');
  assert.equal(detectBalanceProvider('https://openrouter.ai/api/v1'), 'openrouter');
});
