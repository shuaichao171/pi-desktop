import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { preloadableLazy } from '../packages/ui/src/preloadableLazy.ts';

const uiRequire = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const { createElement, Suspense } = uiRequire('react');
const { renderToString } = uiRequire('react-dom/server');
const render = Component => renderToString(createElement(Suspense, { fallback: 'loading' }, createElement(Component, { name: 'settings' })));
const module = { Page: ({ name }) => createElement('p', null, name) };

test('a surface loaded ahead of time renders without a fallback', async () => {
  let imports = 0;
  const { load, Component } = preloadableLazy(async () => { imports++; return module; }, value => value.Page);
  assert.equal(await load(), module);
  assert.match(render(Component), /<p>settings<\/p>/);
  assert.doesNotMatch(render(Component), /loading/);
  assert.equal(imports, 1);
});

test('a surface that is not loaded yet shows the fallback, then its content', async () => {
  const { Component } = preloadableLazy(async () => module, value => value.Page);
  assert.match(render(Component), /loading/);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(render(Component), /<p>settings<\/p>/);
});

test('a failed preload leaves the surface loadable when it is opened', async () => {
  let attempts = 0;
  const { load, Component } = preloadableLazy(async () => { if (++attempts === 1) throw new Error('offline'); return module; }, value => value.Page);
  await assert.rejects(load(), /offline/);
  assert.match(render(Component), /loading/);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(render(Component), /<p>settings<\/p>/);
  assert.equal(attempts, 2);
});
