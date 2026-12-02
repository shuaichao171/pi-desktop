import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { createDebugServer } from '../packages/desktop/src/main/debugServer.ts';

async function freePort() {
	const server = createServer();
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const port = server.address().port;
	await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
	return port;
}

async function call(port, path, method = 'GET', headers = {}) {
	return new Promise((resolve, reject) => {
		const outgoing = request({ hostname: '127.0.0.1', port, path, method, headers }, response => {
			response.resume();
			response.once('end', () => resolve(response.statusCode));
		});
		outgoing.once('error', reject);
		outgoing.end();
	});
}

test('debug API rejects browser requests before executing cloud actions', async t => {
	const port = await freePort();
	let uploads = 0;
	const server = await createDebugServer({ enabled: true, port, authEnabled: false, token: '' }, {
		appVersion: () => 'test', cloudSync: () => ({ upload: async () => { uploads++; } }),
	});
	t.after(() => server.stop());
	for (const headers of [
		{ origin: 'https://example.com', 'content-type': 'text/plain' },
		{ origin: 'null', 'content-type': 'text/plain' },
		{ 'sec-fetch-site': 'cross-site' },
		{ 'sec-fetch-site': 'same-origin' },
	]) assert.equal(await call(port, '/cloud-sync/upload', 'POST', headers), 403);
	assert.equal(uploads, 0);
	assert.equal(await call(port, '/cloud-sync/upload', 'POST'), 200, 'local command line clients still work');
	assert.equal(uploads, 1);
	assert.equal(await call(port, '/status'), 200);
	assert.equal(await call(port, '/status', 'GET', { host: 'example.com' }), 403);
});

test('enabled debug authentication never allows an empty token', async t => {
	const port = await freePort();
	const server = await createDebugServer({ enabled: true, port, authEnabled: true, token: '' }, { appVersion: () => 'test', cloudSync: () => null });
	t.after(() => server.stop());
	assert.equal(await call(port, '/status'), 401);
	assert.equal(await call(port, '/status', 'GET', { authorization: 'Bearer ' }), 401);
});

test('debug authentication requires the exact bearer token', async t => {
	const port = await freePort();
	const server = await createDebugServer({ enabled: true, port, authEnabled: true, token: 'test-token' }, { appVersion: () => 'test', cloudSync: () => null });
	t.after(() => server.stop());
	assert.equal(await call(port, '/status'), 401);
	assert.equal(await call(port, '/status', 'GET', { authorization: 'Bearer wrong' }), 401);
	assert.equal(await call(port, '/status', 'GET', { authorization: 'Bearer test-token' }), 200);
});
