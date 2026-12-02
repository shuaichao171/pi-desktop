import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runUsageScriptQuery } from '../packages/agent/src/providerUsageQuery.ts';

const query = script => runUsageScriptQuery({ config: { enabled: true, template: 'custom', script }, baseUrl: 'https://example.com', apiKey: 'test-key' });
const config = extractor => `({ request: { url: 'https://example.com/balance', method: 'GET' }, extractor: ${extractor} })`;

test('usage scripts cannot reach host process through global or response constructors', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{"balance":7}', { headers: { 'content-type': 'application/json' } }));
  await assert.rejects(query(`this.constructor.constructor('return typeof process')() && ${config('r => ({ remaining: r.balance })')}`), /脚本/);
  await assert.rejects(query(config(`r => ({ extra: r.constructor.constructor('return typeof process')() })`)), /extractor/);
  assert.deepEqual(await query(config('r => ({ remaining: r.balance })')), [{ remaining: 7 }]);
});

test('request and extractor getters are evaluated under the script timeout', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  await assert.rejects(query(`({ get request() { while (true) {} }, extractor: r => r })`), /request.*超时/);
  await assert.rejects(query(config(`r => ({ get remaining() { while (true) {} } })`)), /extractor.*超时/);
});

test('script-defined exceptions are not coerced in the host or echoed with secrets', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  await assert.rejects(query(`(() => { throw { toString() { while (true) {} } }; })()`), /脚本/);
  await assert.rejects(query(config(`r => { throw new Error('test-key'); }`)), error => !error.message.includes('test-key') && /extractor/.test(error.message));
  await assert.rejects(query(config(`r => ({ remaining: NaN })`)), /extractor/);
});

test('script-defined global setters are never invoked by host bookkeeping', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{"balance":9}'));
  const result = await query(`(() => {
    for (const key of ['__pdConfig', '__pdResponseJson']) Object.defineProperty(globalThis, key, { configurable: true, set() { while (true) {} } });
    return ${config('r => ({ remaining: r.balance })')};
  })()`);
  assert.deepEqual(result, [{ remaining: 9 }]);
  await assert.rejects(query(`Object.defineProperty(globalThis, '__pdConfig', { set() { while (true) {} } }); ${config('r => r')}`), /内部配置/);
});

test('script completion values support trailing semicolons and preparatory declarations', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{"balance":9}'));
  assert.deepEqual(await query(`${config('r => ({ remaining: r.balance })')};`), [{ remaining: 9 }]);
  assert.deepEqual(await query(`const divisor = 3; ${config('r => ({ remaining: r.balance / divisor })')};`), [{ remaining: 3 }]);
});
