import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFileClipboardNative } from '../packages/desktop/src/main/fileClipboardNative.ts';

function fixture(options = {}) {
	const paths = options.paths ?? [String.raw`C:\clipboard-fixture\你好.txt`, String.raw`\\share\folder\second file.txt`];
	const drop = 10n;
	const memory = 20n;
	const pointer = 30n;
	// Preserve identities for file data, a Shell transfer mode and private/OLE data.
	const formats = new Map([[15, drop], [49152, { preferredDropEffect: 2 }], [49153, { delayed: true }]]);
	const original = new Map(formats);
	const calls = [];
	let written;
	let enabled = true;
	const api = {
		open(hwnd) { calls.push(['open', hwnd]); return options.busy !== true; },
		close() { calls.push(['close']); },
		hasFormat(format) { return formats.has(format); },
		getData(format) { calls.push(['get', format]); options.onGet?.({ disable: () => { enabled = false; }, formats }); return options.noDrop ? null : formats.get(format); },
		queryFile(handle, index, buffer, length) {
			assert.equal(handle, drop);
			if (index === 0xffffffff) return options.count ?? paths.length;
			if (buffer === null) return options.pathLength ?? paths[index].length;
			assert.equal(length, paths[index].length + 1);
			buffer.write(paths[index] + '\0', 'utf16le');
			return options.shortRead ? paths[index].length - 1 : paths[index].length;
		},
		allocate(bytes) { calls.push(['allocate', bytes]); return options.allocationFailure ? null : memory; },
		lock(handle) { assert.equal(handle, memory); calls.push(['lock']); return options.lockFailure ? null : pointer; },
		unlock(handle) { assert.equal(handle, memory); calls.push(['unlock']); },
		write(target, bytes) {
			assert.equal(target, pointer); calls.push(['write']);
			if (options.writeFailure) throw new Error('write failed');
			written = Buffer.from(bytes);
			options.onWrite?.({ disable: () => { enabled = false; }, formats });
		},
		setData(format, handle) {
			calls.push(['set', format]); assert.equal(handle, memory);
			if (options.setFailure) return null;
			formats.set(format, written); return handle;
		},
		free(handle) { assert.equal(handle, memory); calls.push(['free']); },
	};
	return {
		api, formats, calls, original, paths,
		disable: () => { enabled = false; },
		enhance: () => createFileClipboardNative(api).enhance(42n, () => enabled),
		preserved() { for (const [format, value] of original) assert.equal(formats.get(format), value); },
	};
}

test('appends CRLF-separated Unicode paths while preserving every existing format and transfer mode', () => {
	const f = fixture();
	assert.equal(f.enhance(), 'updated');
	assert.equal(f.formats.get(13).toString('utf16le'), f.paths.join('\r\n') + '\0');
	f.preserved();
	assert.equal(f.calls.some(([name]) => name === 'free'), false, 'successful HGLOBAL belongs to Windows');
	assert.deepEqual(f.calls.slice(-2), [['set', 13], ['close']]);
	assert.equal(f.enhance(), 'skipped', 'its own clipboard notification does not append again');
	assert.equal(f.calls.filter(([name]) => name === 'set').length, 1);
});

test('does not open when disabled, and reports a busy clipboard without closing another owner lock', () => {
	const off = fixture(); off.disable();
	assert.equal(off.enhance(), 'skipped');
	assert.deepEqual(off.calls, []);
	const busy = fixture({ busy: true });
	assert.equal(busy.enhance(), 'busy');
	assert.deepEqual(busy.calls, [['open', 42n]]);
});

test('leaves pure text, missing files and all three existing text representations untouched', () => {
	for (const format of [1, 7, 13]) {
		const f = fixture(); f.formats.set(format, 'existing text');
		assert.equal(f.enhance(), 'skipped');
		assert.deepEqual(f.calls, [['open', 42n], ['close']]);
		assert.equal(f.formats.get(format), 'existing text');
		f.preserved();
	}
	const noFiles = fixture(); noFiles.formats.delete(15);
	assert.equal(noFiles.enhance(), 'skipped');
	assert.deepEqual(noFiles.calls, [['open', 42n], ['close']]);
});

test('disabling or owner-provided text during delayed rendering prevents an append', () => {
	for (const onGet of [({ disable }) => disable(), ({ formats }) => formats.set(13, 'owner text')]) {
		const f = fixture({ onGet });
		assert.equal(f.enhance(), 'skipped');
		assert.equal(f.calls.some(([name]) => name === 'allocate'), false);
		assert.deepEqual(f.calls.at(-1), ['close']);
		f.preserved();
	}
});

test('rejects invalid or oversized file lists without publishing a partial list', () => {
	for (const options of [
		{ count: 0 }, { count: 10001 }, { count: NaN }, { noDrop: true },
		{ pathLength: 4 * 1024 * 1024 + 1 },
		{ paths: ['relative.txt'] }, { paths: [String.raw`C:\valid.txt`, 'bad.txt'] },
		{ paths: ['C:\\bad\0name.txt'] }, { shortRead: true },
	]) {
		const f = fixture(options);
		assert.equal(f.enhance(), 'skipped');
		assert.equal(f.calls.some(([name]) => name === 'allocate'), false);
		assert.deepEqual(f.calls.at(-1), ['close']);
		f.preserved();
	}
});

test('allocation, locking and SetClipboardData failures leave original data intact and release only owned memory', () => {
	for (const flag of ['allocationFailure', 'lockFailure', 'setFailure']) {
		const f = fixture({ [flag]: true });
		assert.equal(f.enhance(), 'skipped');
		assert.equal(f.formats.has(13), false);
		assert.equal(f.calls.filter(([name]) => name === 'free').length, flag === 'allocationFailure' ? 0 : 1);
		assert.deepEqual(f.calls.at(-1), ['close']);
		f.preserved();
	}
});

test('native write exceptions unlock, free and close before propagating', () => {
	const f = fixture({ writeFailure: true });
	assert.throws(f.enhance, /write failed/);
	assert.deepEqual(f.calls.slice(-3), [['unlock'], ['free'], ['close']]);
	assert.equal(f.formats.has(13), false);
	f.preserved();
});

test('a disabled generation or newly rendered text after allocation frees the unused HGLOBAL', () => {
	for (const onWrite of [({ disable }) => disable(), ({ formats }) => formats.set(1, 'owner text')]) {
		const f = fixture({ onWrite });
		assert.equal(f.enhance(), 'skipped');
		assert.equal(f.calls.some(([name]) => name === 'set'), false);
		assert.deepEqual(f.calls.slice(-3), [['unlock'], ['free'], ['close']]);
		f.preserved();
	}
});
