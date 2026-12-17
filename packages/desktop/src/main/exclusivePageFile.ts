import { randomUUID } from 'node:crypto';
import { link, open, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, parse, toNamespacedPath } from 'node:path';
import { promisify } from 'node:util';

function loadWindowsFileApi() {
	const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi');
	const kernel = koffi.load('kernel32.dll');
	const call = (prototype: string) => promisify(kernel.func(prototype).async);
	// BY_HANDLE_FILE_INFORMATION, including the three FILETIMEs.
	const info = koffi.struct({
		attributes: 'uint32_t', times: 'uint32_t[6]', volume: 'uint32_t',
		sizeHigh: 'uint32_t', sizeLow: 'uint32_t', links: 'uint32_t', index: 'uint32_t[2]',
	});
	return {
		driveType: call('uint32_t __stdcall GetDriveTypeW(const char16_t *)'),
		move: call('int __stdcall MoveFileW(const char16_t *, const char16_t *)'),
		open: call('intptr_t __stdcall CreateFileW(const char16_t *, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)'),
		stat: promisify(kernel.func('__stdcall', 'GetFileInformationByHandle', 'int', ['intptr_t', koffi.out(koffi.pointer(info))]).async),
		read: call('int __stdcall ReadFile(intptr_t, _Out_ void *, uint32_t, _Out_ uint32_t *, void *)'),
		rewind: call('int __stdcall SetFilePointerEx(intptr_t, int64_t, void *, uint32_t)'),
		write: call('int __stdcall WriteFile(intptr_t, const void *, uint32_t, _Out_ uint32_t *, void *)'),
		truncate: call('int __stdcall SetEndOfFile(intptr_t)'),
		close: call('int __stdcall CloseHandle(intptr_t)'),
	};
}

let windowsApi: ReturnType<typeof loadWindowsFileApi> | undefined;

function getWindowsApi() {
	if (process.platform !== 'win32') return null;
	try { return windowsApi ??= loadWindowsFileApi(); }
	catch { return null; }
}

/** Only raised after an exclusive create has succeeded at the final path. */
export class IncompletePageWriteError extends Error {
	readonly code?: string;
	readonly englishMessage: string;

	constructor(path: string, cause: unknown) {
		const code = (cause as NodeJS.ErrnoException | null)?.code;
		const message = cause instanceof Error ? cause.message : String(cause);
		const detail = code && !message.includes(code) ? `${code} (${message})` : message;
		super(`「${path}」可能为空或不完整，请勿用作备份。草稿已保留在编辑器中，请换个位置或文件名重试。（${detail}）`, { cause });
		this.code = code;
		this.englishMessage = `"${path}" may be empty or incomplete. Do not use it as a backup. Your draft is still in the editor. Try a different location or filename. (${detail})`;
	}
}

/** Prefer publishing complete bytes. No path may replace an existing file. */
export async function createPageFile(path: string, content: string, guard: () => void): Promise<boolean> {
	const staged = join(dirname(path), `.pi-page-${randomUUID()}.tmp`);
	const handle = await open(staged, 'wx');
	let moved = false;
	try {
		try { await handle.writeFile(content, 'utf8'); }
		finally { await handle.close(); }
		const api = getWindowsApi();
		guard();
		if (api) {
			// Works on Windows volumes without hard link support (e.g. exFAT).
			moved = Boolean(await api.move(toNamespacedPath(staged), toNamespacedPath(path)));
			return moved;
		}
		try {
			await link(staged, path);
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === 'EEXIST') return false;
			if (code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EPERM' && code !== 'ENOSYS') throw error;
		}
	} finally {
		if (!moved) await unlink(staged);
	}

	// Some volumes (e.g. exFAT) cannot link. Release the staging space first,
	// then let the OS claim the new name exclusively. Unlike a link, this can
	// expose a partial write. Never unlink the final name on failure: another
	// editor could already have replaced it.
	guard();
	let target;
	try { target = await open(path, 'wx'); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
		throw error;
	}
	try {
		try { await target.writeFile(content, 'utf8'); }
		finally { await target.close(); }
	} catch (error) {
		throw new IncompletePageWriteError(path, error);
	}
	return true;
}

/**
 * Keep the same handle from the first byte read through the last byte written.
 * A path-based rename or an advisory lock cannot exclude an unrelated editor.
 * Return null when mandatory exclusion is unavailable, before any write.
 */
export async function withExclusivePageFile<T>(
	path: string, sizeLimit: number,
	edit: (original: Buffer, replace: (bytes: Buffer) => Promise<void>) => Promise<T>,
): Promise<T | null> {
	const api = getWindowsApi();
	// A remote editor may not participate in Windows sharing rules. Exclude
	// UNC paths and mapped network drives, including unknown drive types.
	if (!api || !/^[a-z]:\\/i.test(path)) return null;
	const drive = await api.driveType(parse(path).root);
	if (drive !== 2 && drive !== 3 && drive !== 6) return null; // removable, fixed, RAM disk
	// GENERIC_READ | GENERIC_WRITE, no sharing (including delete), OPEN_EXISTING,
	// FILE_FLAG_OPEN_REPARSE_POINT. Never truncate on open or follow a swapped link.
	const handle = await api.open(toNamespacedPath(path), 0xc0000000, 0, null, 3, 0x00200000, 0);
	if (handle === -1 || handle === -1n) return null;
	try {
		const info = { attributes: 0, links: 0, sizeHigh: 0, sizeLow: 0 };
		if (!await api.stat(handle, info) || info.links !== 1 || (info.attributes & 0x410) // directory or reparse point
			|| info.sizeHigh || info.sizeLow > sizeLimit) return null;
		const original = Buffer.alloc(info.sizeLow);
		const count = [0];
		if (original.length && (!await api.read(handle, original, original.length, count, null) || count[0] !== original.length)) return null;

		const write = async (bytes: Buffer) => {
			if (!await api.rewind(handle, 0, null, 0)) throw new Error('无法定位文件开头');
			if (bytes.length && (!await api.write(handle, bytes, bytes.length, count, null) || count[0] !== bytes.length)) {
				throw new Error('未能完整写入文件');
			}
			if (!await api.truncate(handle)) throw new Error('无法设置文件长度');
		};
		return await edit(original, async bytes => {
			try { await write(bytes); }
			catch (error) {
				// A short write may already have changed the file. Restore while
				// still holding the handle, never by reopening the path.
				try { await write(original); }
				catch { throw new Error('文件写入失败，未能恢复原内容。请另存草稿并检查原文件。'); }
				throw error;
			}
		});
	} finally {
		await api.close(handle);
	}
}
