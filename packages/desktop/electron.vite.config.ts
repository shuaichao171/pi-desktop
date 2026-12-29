import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { normalizeWebRtcSignalingUrl } from '../shared/src/remoteWebRtc.ts';
import { normalizeRelayUrl } from '../shared/src/remoteRelay.ts';
import { parseDirectoryOriginUrl } from '../shared/src/remoteDirectoryRoute.ts';

const defaultWebRtcUrl = process.env.PI_DESKTOP_DEFAULT_WEBRTC_URL?.trim();
const defaultRelayUrl = process.env.PI_DESKTOP_DEFAULT_RELAY_URL?.trim();
const defaultDirectoryUrl = process.env.PI_DESKTOP_DEFAULT_DIRECTORY_URL?.trim();
const directoryOrigin = defaultDirectoryUrl ? parseDirectoryOriginUrl(defaultDirectoryUrl) : null;
if (directoryOrigin && directoryOrigin.protocol !== 'https:') throw new Error('Default directory URL must use HTTPS');

// React Refresh injects an inline bootstrap script only while Vite serves the UI.
// Keep the packaged HTML's stricter CSP unchanged.
const developmentCsp = {
	name: 'development-content-security-policy',
	apply: 'serve' as const,
	transformIndexHtml(html: string, context: { filename: string }): string {
		// This sandboxed document has its own policy in both dev and production.
		if (context.filename.endsWith('html-preview.html')) return html;
		if (context.filename.endsWith('webrtc.html')) {
			return html.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'").replace("connect-src 'self' wss:", "connect-src 'self' ws: wss:");
		}
		return html.replace(
			/(<meta\s+http-equiv="Content-Security-Policy"\s+content=")[^"]+("\s*\/?>)/,
			(_match, before: string, after: string) => `${before}default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'self' data: http: https:; connect-src 'self' ws: wss:${after}`,
		);
	},
};

/**
 * Build layout (ESM everywhere — the pi SDK is ESM-only and needs a recent
 * bundled Node, which Electron 44 provides):
 *
 *   main    → out/main/index.js     (lightweight Electron window + IPC host)
 *   agent   → out/main/agentHost.js (Pi SDK in an Electron utility process)
 *   preload → out/preload/index.mjs (bundles @pidesktop/shared source)
 *   renderer→ out/renderer          (React app via Vite, bundles everything)
 */
export default defineConfig({
	main: {
		define: {
			'process.env.PI_DESKTOP_RELEASE_ANDROID': JSON.stringify(process.env.PI_DESKTOP_RELEASE_ANDROID ?? ''),
			'process.env.PI_DESKTOP_DEFAULT_WEBRTC_URL': JSON.stringify(defaultWebRtcUrl ? normalizeWebRtcSignalingUrl(defaultWebRtcUrl) : ''),
			'process.env.PI_DESKTOP_DEFAULT_RELAY_URL': JSON.stringify(defaultRelayUrl ? normalizeRelayUrl(defaultRelayUrl) : ''),
			'process.env.PI_DESKTOP_DEFAULT_DIRECTORY_URL': JSON.stringify(directoryOrigin?.origin ?? ''),
		},
		plugins: [
			externalizeDepsPlugin({ exclude: ['@pidesktop/agent', '@pidesktop/shared'] }),
		],
		build: {
			rollupOptions: {
				input: {
					index: resolve('src/main/index.ts'),
					agentHost: resolve('src/main/agentHost.ts'),
					fileClipboardWorker: resolve('src/main/fileClipboardWorker.ts'),
					windowsTerminalHost: resolve('src/main/windowsTerminalHost.ts'),
				},
				// undici must stay a runtime require of the real package: bundling it into
				// this ESM output breaks its internal `require('node:http2')` shim (issue #1),
				// silently disabling HTTP/2 for every provider whose TLS negotiates h2.
				external: ['undici'],
				output: {
					entryFileNames: chunk => ['fileClipboardWorker', 'windowsTerminalHost'].includes(chunk.name) ? '[name].mjs' : '[name].js',
				},
			},
		},
	},
	preload: {
		plugins: [externalizeDepsPlugin({ exclude: ['@pidesktop/shared'] })],
	},
	renderer: {
		plugins: [developmentCsp, react(), tailwindcss()],
		// electron-vite ships readable output by default. Minify the interface, but keep the
		// names: error details that users report contain stack traces.
		esbuild: { minifyIdentifiers: false },
		build: {
			minify: 'esbuild',
			rollupOptions: {
				input: {
					index: resolve('src/renderer/index.html'),
					htmlPreview: resolve('src/renderer/html-preview.html'),
					webrtc: resolve('src/renderer/webrtc.html'),
				},
			},
		},
		resolve: {
			alias: {
				'@': resolve('src/renderer/src'),
			},
		},
	},
});
