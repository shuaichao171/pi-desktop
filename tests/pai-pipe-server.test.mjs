import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Deliver deterministic socket chunks without touching the user's running pipe.
globalThis.__paiPipeConnection = undefined;
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === 'node:net' && context.parentURL?.endsWith('/paiPipe.ts')) return {
			url: `data:text/javascript,${encodeURIComponent(`
				export function createServer(connection) {
					globalThis.__paiPipeConnection = connection;
					return { on() {}, listen() {}, close() {} };
				}`)}`, shortCircuit: true,
		};
		return nextResolve(specifier, context);
	},
});
const { startPaiPipeServer } = await import('../packages/desktop/src/main/paiPipe.ts');

function connect(t, handle) {
	const server = startPaiPipeServer({ pipeName: 'test', handle });
	t.after(() => server.stop());
	const socket = new EventEmitter();
	socket.setEncoding = () => {};
	socket.destroy = () => {};
	const response = new Promise(resolve => { socket.end = value => resolve(value); });
	globalThis.__paiPipeConnection(socket);
	return { socket, response };
}

test('pai pipe responses are valid JSON for success and failure', async t => {
	for (const error of [undefined, new Error('failure "quoted"')]) {
		const { socket, response } = connect(t, async () => { if (error) throw error; });
		socket.emit('data', '{"cwd":"project"}\n');
		assert.deepEqual(JSON.parse(await response), error ? { ok: false, error: error.message } : { ok: true });
	}
});

test('pai pipe dispatches only one request while its handler is pending', async t => {
	let finish;
	const gate = new Promise(resolve => { finish = resolve; });
	let calls = 0;
	const { socket, response } = connect(t, async () => { calls++; await gate; });
	socket.emit('data', '{"cwd":"project"}\n');
	socket.emit('data', 'more bytes');
	socket.emit('data', '\n');
	finish();
	await response;
	assert.equal(calls, 1, 'later chunks must not launch the same workspace repeatedly');
});
