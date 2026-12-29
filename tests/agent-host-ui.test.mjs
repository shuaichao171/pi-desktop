import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Exercise the actual utility process entry, including the parent port's message handler.
const stubs = {
  '@pidesktop/agent': `
    export function configureAgentSystemProxy() {}
    export function configureProviderNetwork() {}
    export class AgentService {
      constructor(trust, dialog) {
        globalThis.__hostDialog = dialog;
        return new Proxy(this, { get: (_, name) => name === 'init' ? () => { throw Object.create(null); } : () => {} });
      }
    }`,
  '@earendil-works/pi-coding-agent': 'export function getAgentDir() {}',
  './searchService': [
    'readSessionContext', 'readSessionPreview', 'searchSessions', 'searchWorkspaceFiles', 'searchSessionsPage',
    'searchProjectFiles', 'rebuildSearchIndex', 'cancelDataSearch', 'getProjectSearchRules', 'setProjectSearchRules',
  ].map(name => `export function ${name}() {}`).join('\n'),
};

test('UI requests settle and release their abort listeners even if the Electron port fails', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('/agentHostImpl.ts')) {
        if (Object.hasOwn(stubs, specifier)) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]) };
        if (specifier === './agentHostProtocol') return next(specifier + '.ts', context);
      }
      return next(specifier, context);
    },
  });
  const parent = new EventEmitter();
  const messages = [];
  parent.postMessage = message => messages.push(message);
  process.parentPort = parent;
  t.after(() => {
    hooks.deregister();
    delete process.parentPort;
    delete globalThis.__hostDialog;
  });
  await import('../packages/desktop/src/main/agentHostImpl.ts');
  assert.deepEqual(messages.pop(), { kind: 'ready' });
  const ask = globalThis.__hostDialog;
  const signal = new AbortController().signal;
  const closed = () => { throw new Error('port closed'); };
  parent.postMessage = closed;
  for (let i = 0; i < 100; i++) await assert.rejects(ask({}, signal), /port closed/);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  parent.postMessage = message => messages.push(message);
  const canceled = new AbortController();
  const first = ask({}, canceled.signal);
  const second = ask({}, signal);
  const [{ id: firstId }, { id: secondId }] = messages;
  parent.postMessage = closed;
  canceled.abort();
  assert.equal(await first, null);
  parent.emit('message', { data: { kind: 'ui-reply', id: firstId, value: true } });
  parent.emit('message', { data: { kind: 'ui-error', id: secondId, message: { toString: false } } });
  await assert.rejects(second, /invalid error/);
  assert.equal(getEventListeners(signal, 'abort').length, 0);

  parent.postMessage = message => messages.push(message);
  parent.emit('message', { data: { kind: 'call', id: 10, method: 'init', args: [] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(messages.at(-1), { kind: 'error', id: 10, message: 'Pi agent operation failed' });
  parent.postMessage = closed;
  parent.emit('message', { data: { kind: 'call', id: 11, method: 'init', args: [] } });
  await new Promise(resolve => setImmediate(resolve));
});
