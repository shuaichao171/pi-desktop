/**
 * Windows console-encoding fallback for shell tools and detached task logs.
 *
 * The pi SDK decodes every tool-output byte stream as UTF-8. On Chinese
 * Windows the console codepage is GBK (cp936), so native commands invoked
 * through bash (cmd.exe builtins, ping, ipconfig, python, MSVC, ...) emit
 * GBK bytes that decode into U+FFFD replacement characters and show up in
 * the conversation as `������` mojibake.
 *
 * The Windows shell override re-encodes each output line. Lines that are
 * valid UTF-8 pass through untouched, invalid lines are decoded as GBK and
 * re-encoded as UTF-8. Line granularity is safe because neither UTF-8 nor
 * GBK multi-byte sequences ever contain the 0x0A byte, and it keeps mixed
 * output (UTF-8 from git + GBK from native tools) working.
 *
 * Background tasks write raw logs directly and use the same fallback when
 * reading previews and composing notifications.
 */

import { isUtf8 } from 'node:buffer';
import type { BashOperations } from '@earendil-works/pi-coding-agent';

/** Settings surface consumed from the session's SettingsManager. */
export interface ShellEncodingSettings {
	getShellPath(): string | undefined;
	getShellCommandPrefix(): string | undefined;
}

/** Whether this Node build can decode GBK (full ICU); memoized probe. */
export function hasGbkSupport(): boolean {
	if (gbkDecoder === undefined) {
		try {
			gbkDecoder = new TextDecoder('gbk');
		} catch {
			// Builds without full ICU have no GBK decoder; keep legacy behavior.
			gbkDecoder = null;
		}
	}
	return gbkDecoder !== null;
}

let gbkDecoder: TextDecoder | null | undefined;

/** Upper bound for buffering a stream that has not emitted a newline yet. */
const MAX_PENDING_BYTES = 8 * 1024 * 1024;

/** Re-encode a single line only if it is not already valid UTF-8. */
export function transcodeLine(data: Buffer): Buffer {
	return isUtf8(data) || !hasGbkSupport() ? data : Buffer.from(gbkDecoder!.decode(data));
}

/** One pipe read can combine lines from different commands. Keep the common
 * UTF-8 case allocation-free and split only buffers that need a fallback. */
function transcodeLines(data: Buffer): Buffer {
	if (isUtf8(data) || !hasGbkSupport()) return data;
	const chunks: Buffer[] = [];
	let start = 0, unchanged = 0;
	while (start < data.length) {
		const newline = data.indexOf(0x0a, start);
		const end = newline < 0 ? data.length : newline + 1;
		const line = data.subarray(start, end), converted = transcodeLine(line);
		if (converted !== line) {
			if (unchanged < start) chunks.push(data.subarray(unchanged, start));
			chunks.push(converted);
			unchanged = end;
		}
		start = end;
	}
	if (unchanged < data.length) chunks.push(data.subarray(unchanged));
	return Buffer.concat(chunks);
}

/** Detached tasks write raw shell bytes. A tail window can start partway
 * through a UTF-8 code point, but a complete GBK line can also start with 0x80–BF. */
export function decodeShellLog(data: Buffer, truncated: boolean): string {
	if (truncated) {
		let start = 0;
		while (start < Math.min(3, data.length) && (data[start]! & 0xc0) === 0x80) start++;
		if (start) {
			const newline = data.indexOf(0x0a);
			if (isUtf8(data.subarray(start, newline < 0 ? data.length : newline))) data = data.subarray(start);
		}
	}
	return (process.platform === 'win32' ? transcodeLines(data) : data).toString('utf8');
}

/**
 * Buffers raw output chunks until a newline (or an oversized line) is seen,
 * then re-encodes each complete line and forwards the result. Call `finish()`
 * after the process exits to flush the trailing partial line.
 */
export class OutputLineTranscoder {
	private pending: Buffer[] = [];
	private pendingBytes = 0;
	private finished = false;

	private readonly emit: (data: Buffer) => void;

	constructor(emit: (data: Buffer) => void) {
		this.emit = emit;
	}

	push(chunk: Buffer): void {
		if (this.finished || chunk.length === 0) return;
		if (chunk.indexOf(0x0a) === -1 && this.pendingBytes + chunk.length < MAX_PENDING_BYTES) {
			// Fast path: nothing to flush yet, avoid concatenating.
			this.pending.push(chunk);
			this.pendingBytes += chunk.length;
			return;
		}
		this.pending.push(chunk);
		this.pendingBytes += chunk.length;
		this.flushCompleteLines();
	}

	finish(): void {
		if (this.finished) return;
		this.finished = true;
		if (this.pending.length === 0) return;
		const buffered = this.concatPending();
		this.pending = [];
		this.pendingBytes = 0;
		if (buffered.length > 0) this.emit(transcodeLine(buffered));
	}

	private concatPending(): Buffer {
		return this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending);
	}

	private flushCompleteLines(): void {
		const buffered = this.concatPending();
		const lineEnd = buffered.lastIndexOf(0x0a);
		if (lineEnd === -1 && this.pendingBytes < MAX_PENDING_BYTES) return;
		if (lineEnd === -1) {
			// Oversized single line: decide on the whole buffer.
			this.pending = [];
			this.pendingBytes = 0;
			this.emit(transcodeLine(buffered));
			return;
		}
		const rest = buffered.subarray(lineEnd + 1);
		this.pending = rest.length > 0 ? [rest] : [];
		this.pendingBytes = rest.length;
		const complete = buffered.subarray(0, lineEnd + 1);
		if (complete.length > 0) this.emit(transcodeLines(complete));
	}
}

/** Wraps shell operations so every `onData` chunk goes through the line transcoder. */
export function wrapOperationsWithTranscoding(local: BashOperations): BashOperations {
	return {
		exec: async (command, cwd, options) => {
			const transcoder = new OutputLineTranscoder(options.onData);
			try {
				return await local.exec(command, cwd, { ...options, onData: (chunk) => transcoder.push(chunk) });
			} finally {
				transcoder.finish();
			}
		},
	};
}

