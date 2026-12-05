// Explicit Windows smoke test. Its clipboard belongs to a newly created private
// window station; the interactive user's clipboard is never opened or changed.
// node tests/fixtures/file-clipboard/native-smoke.mjs
// Add --built-worker after pnpm build to exercise the packaged worker entry.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

if (process.platform !== 'win32') {
  console.log('SKIP: Windows native clipboard smoke test');
  process.exit(0);
}

const require = createRequire(new URL('../../../packages/desktop/package.json', import.meta.url));
const koffi = require('koffi');
const user32 = koffi.load('user32.dll');
const kernel32 = koffi.load('kernel32.dll');
const api = {
  GetProcessWindowStation: user32.func('void * __stdcall GetProcessWindowStation()'),
  CreateWindowStationW: user32.func('void * __stdcall CreateWindowStationW(str16 name, uint32_t flags, uint32_t access, void * security)'),
  SetProcessWindowStation: user32.func('int __stdcall SetProcessWindowStation(void * station)'),
  CloseWindowStation: user32.func('int __stdcall CloseWindowStation(void * station)'),
  GetThreadDesktop: user32.func('void * __stdcall GetThreadDesktop(uint32_t thread)'),
  CreateDesktopW: user32.func('void * __stdcall CreateDesktopW(str16 name, void * device, void * mode, uint32_t flags, uint32_t access, void * security)'),
  SetThreadDesktop: user32.func('int __stdcall SetThreadDesktop(void * desktop)'),
  CloseDesktop: user32.func('int __stdcall CloseDesktop(void * desktop)'),
  CreateWindowExW: user32.func('void * __stdcall CreateWindowExW(uint32_t exStyle, str16 className, str16 name, uint32_t style, int x, int y, int width, int height, void * parent, void * menu, void * instance, void * param)'),
  DestroyWindow: user32.func('int __stdcall DestroyWindow(void * window)'),
  OpenClipboard: user32.func('int __stdcall OpenClipboard(void * window)'),
  CloseClipboard: user32.func('int __stdcall CloseClipboard()'),
  EmptyClipboard: user32.func('int __stdcall EmptyClipboard()'),
  GetClipboardOwner: user32.func('void * __stdcall GetClipboardOwner()'),
  GetClipboardData: user32.func('void * __stdcall GetClipboardData(uint32_t format)'),
  SetClipboardData: user32.func('void * __stdcall SetClipboardData(uint32_t format, void * data)'),
  IsClipboardFormatAvailable: user32.func('int __stdcall IsClipboardFormatAvailable(uint32_t format)'),
  RegisterClipboardFormatW: user32.func('uint32_t __stdcall RegisterClipboardFormatW(str16 name)'),
  AddClipboardFormatListener: user32.func('int __stdcall AddClipboardFormatListener(void * window)'),
  RemoveClipboardFormatListener: user32.func('int __stdcall RemoveClipboardFormatListener(void * window)'),
  PeekMessageW: user32.func('int __stdcall PeekMessageW(_Out_ void * message, void * window, uint32_t first, uint32_t last, uint32_t flags)'),
  GetCurrentThreadId: kernel32.func('uint32_t __stdcall GetCurrentThreadId()'),
  GetLastError: kernel32.func('uint32_t __stdcall GetLastError()'),
  GlobalAlloc: kernel32.func('void * __stdcall GlobalAlloc(uint32_t flags, size_t bytes)'),
  GlobalLock: kernel32.func('void * __stdcall GlobalLock(void * memory)'),
  GlobalUnlock: kernel32.func('int __stdcall GlobalUnlock(void * memory)'),
  GlobalFree: kernel32.func('void * __stdcall GlobalFree(void * memory)'),
  GlobalSize: kernel32.func('size_t __stdcall GlobalSize(void * memory)'),
};
const handle = value => value ? koffi.address(value) : 0n;
const checked = (value, action) => {
  assert(value, `${action} failed: Win32 ${api.GetLastError()}`);
  return value;
};
const oldStation = api.GetProcessWindowStation();
const oldDesktop = api.GetThreadDesktop(api.GetCurrentThreadId());
let station, desktop, sourceWindow, enhancerWindow;
let isolated = false;
const results = [];
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function publish(format, bytes) {
  const memory = checked(api.GlobalAlloc(0x0002, bytes.length), 'GlobalAlloc');
  let transferred = false;
  try {
    const pointer = checked(api.GlobalLock(memory), 'GlobalLock');
    try { koffi.encode(pointer, 'uint8_t', bytes, bytes.length); }
    finally { api.GlobalUnlock(memory); }
    checked(api.SetClipboardData(format, memory), 'SetClipboardData');
    transferred = true;
  } finally { if (!transferred) api.GlobalFree(memory); }
}

function withClipboard(window, action) {
  assert(isolated, 'Refuse to open the interactive clipboard');
  checked(api.OpenClipboard(window), 'OpenClipboard');
  try { return action(); }
  finally { checked(api.CloseClipboard(), 'CloseClipboard'); }
}

function readBytes(format) {
  const memory = checked(api.GetClipboardData(format), `GetClipboardData(${format})`);
  const bytes = Number(api.GlobalSize(memory));
  const pointer = checked(api.GlobalLock(memory), 'GlobalLock');
  try { return Buffer.from(koffi.decode(pointer, 'uint8_t', bytes)); }
  finally { api.GlobalUnlock(memory); }
}

try {
  // Non-admin callers let Windows choose the station name. CWF_CREATE_ONLY
  // refuses to reuse any pre-existing station associated with this logon.
  station = checked(api.CreateWindowStationW(null, 1, 0x000f037f, null), 'CreateWindowStationW');
  assert.notEqual(handle(station), handle(oldStation), 'A new private station is required');
  checked(api.SetProcessWindowStation(station), 'SetProcessWindowStation');
  assert.equal(handle(api.GetProcessWindowStation()), handle(station));
  desktop = checked(api.CreateDesktopW('ClipboardSmoke', null, null, 0, 0x000f01ff, null), 'CreateDesktopW');
  checked(api.SetThreadDesktop(desktop), 'SetThreadDesktop');
  assert.equal(handle(api.GetThreadDesktop(api.GetCurrentThreadId())), handle(desktop));
  isolated = true;
  const makeWindow = name => checked(api.CreateWindowExW(0, 'STATIC', name, 0, 0, 0, 0, 0, -3n, null, null, null), 'CreateWindowExW');
  sourceWindow = makeWindow('file source');
  enhancerWindow = makeWindow('file enhancer');

  const paths = ['C:\\ClipboardFixture\\中文 文件.txt', 'D:\\ClipboardFixture\\😀\\two.txt', '\\\\example-server\\share\\文件夹'];
  const list = Buffer.from(`${paths.join('\0')}\0\0`, 'utf16le');
  const drop = Buffer.alloc(20 + list.length);
  drop.writeUInt32LE(20, 0); // DROPFILES.pFiles
  drop.writeInt32LE(1, 16); // DROPFILES.fWide
  list.copy(drop, 20);
  const effect = Buffer.from([2, 0, 0, 0]); // DROPEFFECT_MOVE (Explorer cut)
  const effectFormat = checked(api.RegisterClipboardFormatW('Preferred DropEffect'), 'RegisterClipboardFormatW');
  const customFormat = checked(api.RegisterClipboardFormatW('PiClipboardSmoke.Custom'), 'RegisterClipboardFormatW');
  const customBytes = Buffer.from('opaque shell payload\0', 'utf8');
  function seed(extraText) {
    withClipboard(sourceWindow, () => {
      checked(api.EmptyClipboard(), 'EmptyClipboard (private fixture only)');
      publish(15, drop);
      publish(effectFormat, effect);
      publish(customFormat, customBytes);
      if (extraText !== undefined) publish(13, Buffer.from(`${extraText}\0`, 'utf16le'));
    });
    assert.equal(handle(api.GetClipboardOwner()), handle(sourceWindow));
  }
  function assertPreserved() {
    assert.equal(handle(api.GetClipboardOwner()), handle(sourceWindow), 'original clipboard owner remains');
    withClipboard(enhancerWindow, () => {
      assert.deepEqual(readBytes(15).subarray(0, drop.length), drop, 'CF_HDROP bytes unchanged');
      assert.deepEqual(readBytes(effectFormat).subarray(0, effect.length), effect, 'cut/move flag unchanged');
      assert.deepEqual(readBytes(customFormat).subarray(0, customBytes.length), customBytes, 'custom format unchanged');
    });
  }

  seed();
  withClipboard(enhancerWindow, () => publish(13, Buffer.from(`${paths.join('\r\n')}\0`, 'utf16le')));
  assertPreserved();
  withClipboard(enhancerWindow, () => assert.equal(readBytes(13).toString('utf16le').split('\0')[0], paths.join('\r\n')));
  results.push('non-owner append preserves original owner, CF_HDROP, cut effect and custom format');

  let listening = false;
  const takeClipboardMessages = () => {
    const message = Buffer.alloc(64); // MSG is 48 bytes on x64, 32 bytes on x86.
    let count = 0;
    while (api.PeekMessageW(message, enhancerWindow, 0x031d, 0x031d, 1)) {
      count += 1;
      assert(count < 100, 'Unexpected clipboard notification loop');
    }
    return count;
  };
  try {
    checked(api.AddClipboardFormatListener(enhancerWindow), 'AddClipboardFormatListener');
    listening = true;
    takeClipboardMessages();
    seed();
    const deadline = Date.now() + 2000;
    let updates = 0;
    while (!updates && Date.now() < deadline) {
      updates += takeClipboardMessages();
      if (!updates) await delay(10);
    }
    assert(updates > 0, 'WM_CLIPBOARDUPDATE arrives after private clipboard changes');
    checked(api.RemoveClipboardFormatListener(enhancerWindow), 'RemoveClipboardFormatListener');
    listening = false;
    takeClipboardMessages();
    seed();
    await delay(40);
    assert.equal(takeClipboardMessages(), 0, 'Removed listener receives no further clipboard changes');
    results.push('native listener receives WM_CLIPBOARDUPDATE and stops after removal');
  } finally {
    if (listening) api.RemoveClipboardFormatListener(enhancerWindow);
  }

  if (!process.argv.includes('--api-only')) {
    const { createFileClipboardNative } = await import('../../../packages/desktop/src/main/fileClipboardNative.ts');
    const native = createFileClipboardNative();
    seed();
    assert.equal(native.enhance(handle(enhancerWindow), () => true), 'updated');
    assertPreserved();
    withClipboard(enhancerWindow, () => assert.equal(readBytes(13).toString('utf16le').split('\0')[0], paths.join('\r\n')));
    assert.equal(native.enhance(handle(enhancerWindow), () => true), 'skipped');
    results.push('actual enhancer appends multi-file Unicode/UNC paths once');

    seed('existing text');
    assert.equal(native.enhance(handle(enhancerWindow), () => true), 'skipped');
    assertPreserved();
    withClipboard(enhancerWindow, () => assert.equal(readBytes(13).toString('utf16le').split('\0')[0], 'existing text'));
    results.push('existing source text remains unchanged');

    seed();
    assert.equal(native.enhance(handle(enhancerWindow), () => false), 'skipped');
    assertPreserved();
    assert.equal(api.IsClipboardFormatAvailable(13), 0);
    results.push('disabled enhancer leaves clipboard untouched');

    const state = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const generation = new Int32Array(state);
    Atomics.store(generation, 0, 1);
    const workerEntry = process.argv.includes('--built-worker')
      ? '../../../packages/desktop/out/main/fileClipboardWorker.mjs'
      : '../../../packages/desktop/src/main/fileClipboardWorker.ts';
    const workerOverride = process.argv.find(argument => argument.startsWith('--worker='))?.slice('--worker='.length);
    const worker = new Worker(workerOverride ? pathToFileURL(workerOverride) : new URL(workerEntry, import.meta.url), {
      workerData: { hwnd: handle(enhancerWindow), state },
    });
    try {
      const request = async number => {
        const reply = once(worker, 'message', { signal: AbortSignal.timeout(5000) });
        worker.postMessage({ generation: number });
        return (await reply)[0];
      };
      seed();
      assert.deepEqual(await request(1), { generation: 1, result: 'updated' });
      assertPreserved();
      withClipboard(enhancerWindow, () => assert.equal(readBytes(13).toString('utf16le').split('\0')[0], paths.join('\r\n')));
      seed();
      checked(api.OpenClipboard(sourceWindow), 'OpenClipboard (contention fixture)');
      try { assert.deepEqual(await request(1), { generation: 1, result: 'busy' }); }
      finally { checked(api.CloseClipboard(), 'CloseClipboard (contention fixture)'); }
      assert.equal(api.IsClipboardFormatAvailable(13), 0);
      assert.deepEqual(await request(1), { generation: 1, result: 'updated' });
      assertPreserved();
      results.push('actual worker reports clipboard contention and succeeds after the lock is released');
      seed();
      Atomics.store(generation, 0, 2);
      assert.deepEqual(await request(1), { generation: 1, result: 'skipped' });
      assert.equal(api.IsClipboardFormatAvailable(13), 0);
      results.push('actual worker writes on its own thread and rejects stale disabled generations');
      const exited = once(worker, 'exit', { signal: AbortSignal.timeout(5000) });
      worker.postMessage({ type: 'dispose' });
      assert.deepEqual(await exited, [0]);
    } finally {
      // This fixture only seeds fully rendered data, so no delayed render is in flight.
      await worker.terminate();
    }
  }
  console.log(JSON.stringify({ status: 'passed', clipboard: 'private window station', checks: results }, null, 2));
} finally {
  if (enhancerWindow) api.DestroyWindow(enhancerWindow);
  if (sourceWindow) api.DestroyWindow(sourceWindow);
  if (desktop) checked(api.SetThreadDesktop(oldDesktop), 'Restore thread desktop');
  if (station) checked(api.SetProcessWindowStation(oldStation), 'Restore process station');
  isolated = false;
  if (desktop) checked(api.CloseDesktop(desktop), 'CloseDesktop');
  if (station) checked(api.CloseWindowStation(station), 'CloseWindowStation');
}
