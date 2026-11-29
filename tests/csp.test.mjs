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
