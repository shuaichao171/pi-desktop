import type { Stats } from 'node:fs';
import { open } from 'node:fs/promises';

/** The caller has budgeted exactly expected.size bytes. A concurrent writer
 * must not expand that allocation or turn a partial read into a valid result. */
export async function readCheckedFile(path: string, expected: Stats): Promise<Buffer> {
	const file = await open(path, 'r');
	try {
		const changed = '读取期间文件已更改，请重试';
		const bytes = Buffer.allocUnsafe(expected.size);
		for (let offset = 0; offset < bytes.length;) {
			const { bytesRead } = await file.read(bytes, offset, Math.min(bytes.length - offset, 256 * 1024), offset);
			if (!bytesRead) throw new Error(changed);
			offset += bytesRead;
		}
		const actual = await file.stat();
		if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino || actual.size !== expected.size
			|| actual.mtimeMs !== expected.mtimeMs || actual.ctimeMs !== expected.ctimeMs) throw new Error(changed);
		return bytes;
	} finally {
		await file.close();
	}
}
