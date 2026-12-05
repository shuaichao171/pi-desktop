import { createRequire } from 'node:module';

const CF_HDROP = 15;
const CF_UNICODETEXT = 13;
const TEXT_FORMATS = [1, 7, CF_UNICODETEXT]; // CF_TEXT, CF_OEMTEXT, CF_UNICODETEXT
const MAX_FILES = 10_000;
const MAX_TEXT_CHARACTERS = 4 * 1024 * 1024;

type NativeHandle = bigint | number | null;
export type FileClipboardResult = 'updated' | 'skipped' | 'busy';

/** The transaction stays on one native thread, including delayed rendering. */
export interface FileClipboardBindings {
	open(hwnd: bigint): boolean;
	close(): void;
	hasFormat(format: number): boolean;
	getData(format: number): NativeHandle;
	queryFile(drop: NativeHandle, index: number, buffer: Buffer | null, characters: number): number;
	allocate(bytes: number): NativeHandle;
	lock(memory: NativeHandle): NativeHandle;
	unlock(memory: NativeHandle): void;
	write(pointer: NativeHandle, bytes: Buffer): void;
	setData(format: number, memory: NativeHandle): NativeHandle;
	free(memory: NativeHandle): void;
}

function loadBindings(): FileClipboardBindings {
	const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi');
	const user32 = koffi.load('user32.dll');
	const kernel32 = koffi.load('kernel32.dll');
	const shell32 = koffi.load('shell32.dll');
	const open = user32.func('int __stdcall OpenClipboard(uintptr_t hwnd)');
	const close = user32.func('int __stdcall CloseClipboard()');
	const hasFormat = user32.func('int __stdcall IsClipboardFormatAvailable(uint32_t format)');
	const getData = user32.func('void * __stdcall GetClipboardData(uint32_t format)');
	const queryFile = shell32.func('uint32_t __stdcall DragQueryFileW(void *drop, uint32_t index, _Out_ void *buffer, uint32_t characters)');
	const allocate = kernel32.func('void * __stdcall GlobalAlloc(uint32_t flags, size_t bytes)');
	const lock = kernel32.func('void * __stdcall GlobalLock(void *memory)');
	const unlock = kernel32.func('int __stdcall GlobalUnlock(void *memory)');
	const setData = user32.func('void * __stdcall SetClipboardData(uint32_t format, void *memory)');
	const free = kernel32.func('void * __stdcall GlobalFree(void *memory)');
	return {
		open: (hwnd) => Boolean(open(hwnd)),
		close: () => { close(); },
		hasFormat: (format) => Boolean(hasFormat(format)),
		getData,
		queryFile,
		allocate: (bytes) => allocate(0x0002, bytes), // GMEM_MOVEABLE; clipboard takes ownership on success.
		lock,
		unlock: (memory) => { unlock(memory); },
		// Electron disallows external ArrayBuffers, so do not use koffi.view here.
		write: (pointer, bytes) => koffi.encode(pointer, 'uint8_t', bytes, bytes.length),
		setData,
		free: (memory) => { free(memory); },
	};
}

export function createFileClipboardNative(bindings: FileClipboardBindings = loadBindings()): {
	enhance(hwnd: bigint, isEnabled: () => boolean): FileClipboardResult;
} {
	const hasText = (): boolean => TEXT_FORMATS.some((format) => bindings.hasFormat(format));
	return {
		enhance(hwnd, isEnabled) {
			if (!isEnabled()) return 'skipped';
			if (!bindings.open(hwnd)) return 'busy';
			try {
				if (!isEnabled() || !bindings.hasFormat(CF_HDROP) || hasText()) return 'skipped';
				// May synchronously ask the original owner to render CF_HDROP. The caller
				// runs this entire transaction in a worker, never the Electron UI thread.
				const drop = bindings.getData(CF_HDROP);
				if (!drop || !isEnabled() || hasText()) return 'skipped';
				const count = bindings.queryFile(drop, 0xffffffff, null, 0);
				if (!Number.isInteger(count) || count < 1 || count > MAX_FILES) return 'skipped';
				const paths: string[] = [];
				let textLength = 0;
				for (let index = 0; index < count; index += 1) {
					if (!isEnabled()) return 'skipped';
					const length = bindings.queryFile(drop, index, null, 0);
					if (!Number.isInteger(length) || length < 1) return 'skipped';
					textLength += length + (index === 0 ? 0 : 2);
					if (textLength > MAX_TEXT_CHARACTERS) return 'skipped';
					const buffer = Buffer.alloc((length + 1) * 2);
					if (bindings.queryFile(drop, index, buffer, length + 1) !== length) return 'skipped';
					const path = buffer.toString('utf16le', 0, length * 2);
					// CF_HDROP promises fully qualified names. Never invent a base directory
					// or publish a truncated/malformed list supplied by another application.
					if (buffer.readUInt16LE(length * 2) !== 0 || path.includes('\0') || !/^(?:[a-z]:[\\/]|\\\\)/i.test(path)) return 'skipped';
					paths.push(path);
				}
				const bytes = Buffer.from(paths.join('\r\n') + '\0', 'utf16le');
				const memory = bindings.allocate(bytes.length);
				if (!memory) return 'skipped';
				let transferred = false;
				try {
					const pointer = bindings.lock(memory);
					if (!pointer) return 'skipped';
					try { bindings.write(pointer, bytes); } finally { bindings.unlock(memory); }
					if (!isEnabled() || hasText()) return 'skipped';
					// Append without EmptyClipboard: preserve the original owner, Shell/OLE
					// formats and cut/copy metadata. Microsoft documents this compatibility
					// behavior: https://devblogs.microsoft.com/oldnewthing/20210526-00/?p=105252
					// A failed append must NEVER fall back to clearing/rebuilding the clipboard.
					transferred = Boolean(bindings.setData(CF_UNICODETEXT, memory));
					return transferred ? 'updated' : 'skipped';
				} finally {
					if (!transferred) bindings.free(memory);
				}
			} finally {
				bindings.close();
			}
		},
	};
}
