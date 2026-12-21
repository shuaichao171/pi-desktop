export const MAX_BACKUP_BYTES = 24_000_000;

/** Servers control this header; an unparsable date means "unknown", never a failed request. */
export function httpDateToIso(value: string | null): string | null {
	const time = value ? Date.parse(value) : Number.NaN;
	return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** Enforce the backup limit while receiving bytes, before allocating the full body. */
export async function readBackupResponse(response: Response): Promise<Uint8Array> {
	const tooLarge = (): Error => new Error('云端备份超过大小限制（24 MB）');
	const advertisedLength = Number(response.headers.get('content-length'));
	if (Number.isFinite(advertisedLength) && advertisedLength > MAX_BACKUP_BYTES) {
		await response.body?.cancel().catch(() => {});
		throw tooLarge();
	}
	if (!response.body) return new Uint8Array();
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_BACKUP_BYTES) throw tooLarge();
			chunks.push(value);
		}
	} catch (error) {
		await reader.cancel().catch(() => {});
		throw error;
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}
