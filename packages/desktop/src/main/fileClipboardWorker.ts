import { parentPort, workerData } from 'node:worker_threads';
import { createFileClipboardNative } from './fileClipboardNative.ts';

const { hwnd, state } = workerData as { hwnd: bigint; state: SharedArrayBuffer };
const generationState = new Int32Array(state);
let native: ReturnType<typeof createFileClipboardNative> | undefined;

parentPort?.on('message', (message: { generation: number } | { type: 'dispose' }) => {
	if ('type' in message && message.type === 'dispose') {
		// This message is processed only after an in-flight native transaction has
		// released its clipboard lock and HGLOBAL resources in its finally blocks.
		parentPort?.close();
		return;
	}
	if (!('generation' in message)) return;
	const generation = message.generation;
	const isEnabled = (): boolean => Number.isInteger(generation)
		&& (generation & 1) === 1 && Atomics.load(generationState, 0) === generation;
	if (!isEnabled()) {
		parentPort?.postMessage({ generation, result: 'skipped' });
		return;
	}
	try {
		native ??= createFileClipboardNative();
		const result = native.enhance(hwnd, isEnabled);
		parentPort?.postMessage({ generation, result });
	} catch {
		// Do not send file paths or native exception details to logs/renderers.
		parentPort?.postMessage({ generation, result: 'error' });
	}
});
