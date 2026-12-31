import { setImmediate } from 'node:timers/promises';

export const MAX_BACKUP_BYTES = 24_000_000;
export class CloudResponseTooLarge extends Error {}

/** Servers control this header; an unparsable date means "unknown", never a failed request. */
export function httpDateToIso(value: string | null): string | null {
	const time = value ? Date.parse(value) : Number.NaN;
	return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** Unused response data should not keep a connection or an upload queue busy. */
export function discardResponse(response: Response): void {
	void response.body?.cancel().catch(() => {});
}

export function readBackupResponse(response: Response, signal?: AbortSignal): Promise<Uint8Array> {
	return readLimitedResponse(response, MAX_BACKUP_BYTES, '云端备份超过大小限制（24 MB）', signal);
}

export async function readWebdavProperties(response: Response, signal?: AbortSignal): Promise<string> {
	const bytes = await readLimitedResponse(response, 1024 * 1024, 'WebDAV 属性响应超过大小限制（1 MiB）', signal);
	return new TextDecoder().decode(bytes);
}

async function readLimitedResponse(response: Response, limit: number, message: string, signal?: AbortSignal): Promise<Uint8Array> {
	const advertisedLength = Number(response.headers.get('content-length'));
	if (signal?.aborted || (Number.isFinite(advertisedLength) && advertisedLength > limit)) {
		discardResponse(response);
		signal?.throwIfAborted();
		throw new CloudResponseTooLarge(message);
	}
	if (!response.body) return new Uint8Array();
	const reader = response.body.getReader();
	const cancel = () => { void reader.cancel().catch(() => {}); };
	signal?.addEventListener('abort', cancel, { once: true });
	const blocks: Uint8Array[] = [];
	let tail = new Uint8Array();
	let size = 0, used = 0, chunks = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			signal?.throwIfAborted();
			if (done) break;
			if (size + value.byteLength > limit) throw new CloudResponseTooLarge(message);
			// Keep full-sized chunks directly. Coalesce small views into fixed
			// blocks so a few useful bytes cannot pin a much larger backing store.
			if (used === tail.length && value.length >= 8192 && value.length === value.buffer.byteLength) {
				blocks.push(value);
			} else {
				for (let offset = 0; offset < value.length;) {
					if (used === tail.length) {
						tail = new Uint8Array(Math.min(64 * 1024, limit - size - offset));
						used = 0;
					}
					const take = Math.min(tail.length - used, value.length - offset);
					tail.set(take === value.length ? value : value.subarray(offset, offset + take), used);
					used += take;
					offset += take;
					if (used === tail.length) blocks.push(tail);
				}
			}
			size += value.byteLength;
			// An already-buffered stream can resolve every read as a microtask.
			if (++chunks % 512 === 0) await setImmediate();
		}
	} catch (error) {
		cancel();
		signal?.throwIfAborted();
		throw error;
	} finally {
		signal?.removeEventListener('abort', cancel);
		reader.releaseLock();
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const block of blocks) {
		bytes.set(block, offset);
		offset += block.length;
	}
	if (used < tail.length) bytes.set(tail.subarray(0, used), offset);
	return bytes;
}
