import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import config from '../packages/desktop/electron.vite.config.ts';

test('development CSP allows React Refresh bootstrap without weakening packaged HTML', () => {
  const filename = fileURLToPath(new URL('../packages/desktop/src/renderer/index.html', import.meta.url));
  const html = readFileSync(filename, 'utf8');
  const plugin = config.renderer.plugins.find((candidate) => candidate?.name === 'development-content-security-policy');
  assert.equal(plugin?.apply, 'serve');
  assert.doesNotMatch(html, /script-src[^"\n]*unsafe-inline/);
  const developmentHtml = plugin.transformIndexHtml(html, { filename });
  assert.match(developmentHtml, /script-src 'self' 'unsafe-inline'/);
  assert.match(developmentHtml, /connect-src 'self' ws: wss:/);
});

test('development CSP preserves the WebRTC host loopback bridge', () => {
  const filename = fileURLToPath(new URL('../packages/desktop/src/renderer/webrtc.html', import.meta.url));
  const html = readFileSync(filename, 'utf8');
  const plugin = config.renderer.plugins.find((candidate) => candidate?.name === 'development-content-security-policy');
  assert.doesNotMatch(html, /script-src[^"\n]*unsafe-inline/);
  const developmentHtml = plugin.transformIndexHtml(html, { filename });
  assert.match(developmentHtml, /default-src 'none'/);
  assert.match(developmentHtml, /connect-src 'self' ws: wss: http:\/\/127\.0\.0\.1:\* ws:\/\/127\.0\.0\.1:\*/);
});

test('HTML preview keeps its own isolated policy in development and production', () => {
  const filename = fileURLToPath(new URL('../packages/desktop/src/renderer/html-preview.html', import.meta.url));
  const html = readFileSync(filename, 'utf8');
  const plugin = config.renderer.plugins.find(candidate => candidate?.name === 'development-content-security-policy');
  assert.equal(plugin.transformIndexHtml(html, { filename }), html, 'React Refresh policy must not replace the preview policy');
  const policy = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i)?.[1];
  assert.ok(policy);
  const directives = new Map(policy.split(';').map(value => value.trim().split(/\s+/)).filter(([name]) => name).map(([name, ...sources]) => [name, sources]));
  assert.deepEqual(directives.get('script-src'), ["'unsafe-inline'"], 'Allow inline animation scripts without app, remote, or eval privileges');
  assert.deepEqual(directives.get('style-src'), ["'unsafe-inline'"]);
  for (const name of ['default-src', 'connect-src', 'frame-src', 'object-src', 'base-uri', 'form-action']) {
    assert.deepEqual(directives.get(name), ["'none'"], `${name} must remain blocked`);
  }
  for (const name of ['img-src', 'media-src', 'font-src']) {
    assert.ok(directives.get(name)?.length);
    assert.ok(directives.get(name).every(source => source === 'data:' || source === 'blob:'), `${name} only allows embedded resources`);
  }
  assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<script'), 'Enforce the policy before bootstrap executes');
});

test('the packaged renderer includes the dedicated HTML preview document', () => {
  const entries = Object.values(config.renderer.build.rollupOptions.input).map(path => path.replaceAll('\\', '/'));
  assert.ok(entries.some(path => path.endsWith('/src/renderer/html-preview.html')));
  assert.ok(entries.some(path => path.endsWith('/src/renderer/index.html')), 'The main renderer remains a separate entry');
});
