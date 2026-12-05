import type { BrowserWindow } from 'electron';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

const WM_CLIPBOARDUPDATE = 0x031d;
const RETRY_DELAYS = [25, 50, 100, 200, 400, 400];

interface ClipboardListener {
	add(hwnd: bigint): boolean;
	remove(hwnd: bigint): void;
}

type ClipboardWorker = Pick<Worker, 'on' | 'postMessage' | 'unref'>;

export interface FileClipboardController {
	setEnabled(enabled: boolean): void;
	dispose(): void;
}

function createListener(): ClipboardListener {
	const require = createRequire(import.meta.url);
	const koffi = require('koffi') as typeof import('koffi');
	const user32 = koffi.load('user32.dll');
	const add = user32.func('int __stdcall AddClipboardFormatListener(uintptr_t hwnd)');
	const remove = user32.func('int __stdcall RemoveClipboardFormatListener(uintptr_t hwnd)');
	return { add: hwnd => Boolean(add(hwnd)), remove: hwnd => { remove(hwnd); } };
}

/** A window message listener stays active even while the main window is hidden in the tray. */
export function createFileClipboardController(options: {
	window: BrowserWindow;
	/** Absolute unpacked entry path, independent of Rollup's IPC chunk location. */
	workerPath: string;
	enabled: boolean;
	platform?: NodeJS.Platform;
	createListener?: () => ClipboardListener;
	createWorker?: (data: { hwnd: bigint; state: SharedArrayBuffer }) => ClipboardWorker;
	log?: (message: string) => void;
}): FileClipboardController {
	const win = options.window;
	const supported = (options.platform ?? process.platform) === 'win32';
	const log = options.log ?? console.warn;
	const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
	let listener: ClipboardListener | undefined;
	let worker: ClipboardWorker | undefined;
	let hwnd = 0n;
	let listening = false;
	let disposed = false;
	let enabled = false;
	let inFlight = false;
	let pending = false;
	let retries = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;

	function clearPending(): void {
		if (timer) clearTimeout(timer);
		timer = undefined;
		pending = false;
		retries = 0;
	}

	function stopListening(): void {
		if (!listening) return;
		listening = false;
		try { listener?.remove(hwnd); } catch { /* The HWND may already have been destroyed. */ }
		if (!win.isDestroyed()) win.unhookWindowMessage(WM_CLIPBOARDUPDATE);
	}

	function schedule(delay = 0): void {
		if (!enabled || disposed || timer) return;
		if (inFlight) { pending = true; return; }
		timer = setTimeout(() => {
			timer = undefined;
			if (!enabled || disposed || !worker) return;
			inFlight = true;
			try { worker.postMessage({ generation: Atomics.load(state, 0) }); }
			catch { workerFailed(); }
		}, delay);
		timer.unref();
	}

	function changed(): void {
		retries = 0;
		schedule();
	}

	function workerFailed(): void {
		if (disposed) return;
		// Invalidate any operation delayed inside GetClipboardData before disconnecting.
		controller.setEnabled(false);
		try { worker?.postMessage({ type: 'dispose' }); } catch { /* Already exited. */ }
		worker = undefined;
		inFlight = false;
		log('[file-clipboard] Background clipboard enhancement is unavailable. Toggle the setting to retry.');
	}

	function startWorker(): void {
		if (worker) return;
		const current = options.createWorker?.({ hwnd, state: state.buffer as SharedArrayBuffer })
			?? new Worker(options.workerPath, { workerData: { hwnd, state: state.buffer } });
		worker = current;
		current.on('message', (message: { generation: number; result: string }) => {
			if (worker !== current || disposed) return;
			inFlight = false;
			if (!enabled) return;
			if (pending || message.generation !== Atomics.load(state, 0)) {
				pending = false;
				schedule();
			} else if (message.result === 'busy' && retries < RETRY_DELAYS.length) {
				schedule(RETRY_DELAYS[retries++]);
			} else if (message.result === 'error') {
				log('[file-clipboard] Could not add path text; the original clipboard formats were kept.');
			}
		});
		current.on('error', () => { if (worker === current) workerFailed(); });
		current.on('exit', () => { if (worker === current && !disposed) workerFailed(); });
		current.unref();
	}

	const controller: FileClipboardController = {
		setEnabled(value): void {
			const next = supported && value && !disposed;
			if (next === enabled) return;
			enabled = next;
			// Odd generations are enabled, even generations disabled. A worker blocked in
			// delayed rendering can see this without waiting for another message event.
			Atomics.add(state, 0, 1);
			clearPending();
			if (!enabled) { stopListening(); return; }
			try {
				const handle = win.getNativeWindowHandle();
				hwnd = handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE());
				listener ??= (options.createListener ?? createListener)();
				win.hookWindowMessage(WM_CLIPBOARDUPDATE, changed);
				listening = true;
				if (!listener.add(hwnd)) {
					throw new Error('Clipboard listener registration failed');
				}
				startWorker();
				schedule();
			} catch { workerFailed(); }
		},
		dispose(): void {
			if (disposed) return;
			controller.setEnabled(false);
			disposed = true;
			clearPending();
			win.removeListener('closed', controller.dispose);
			// Let a native transaction reach its finally/CloseClipboard before exiting.
			// Never terminate a thread halfway through ownership transfer of HGLOBAL.
			try { worker?.postMessage({ type: 'dispose' }); } catch { /* Already exited. */ }
			worker = undefined;
		},
	};
	if (supported) win.once('closed', controller.dispose);
	controller.setEnabled(options.enabled);
	return controller;
}
