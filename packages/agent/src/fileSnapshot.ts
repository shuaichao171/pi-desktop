import type { BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

export const signatureOf = (info: BigIntStats): string =>
	[info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(':');

/** Read only the bytes already budgeted by the caller. A short read, replacement
 * or a same-size write during capture must never become a restorable snapshot. */
export async function readSnapshot(handle: FileHandle, expected: BigIntStats): Promise<Buffer> {
	const bytes = Buffer.allocUnsafe(Number(expected.size));
	const changed = '读取期间文件已更改，请重试';
	for (let offset = 0; offset < bytes.length;) {
		const length = Math.min(256 * 1024, bytes.length - offset);
		const { bytesRead } = await handle.read(bytes, offset, length, offset);
		if (!bytesRead) throw new Error(changed);
		offset += bytesRead;
	}
	if (signatureOf(await handle.stat({ bigint: true })) !== signatureOf(expected)) throw new Error(changed);
	return bytes;
}
