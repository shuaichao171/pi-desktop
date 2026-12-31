import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { readBackupResponse, MAX_BACKUP_BYTES } from '../packages/desktop/src/main/cloudSync/responseBody.ts';
import { testS3Connection, s3Download, s3Upload } from '../packages/desktop/src/main/cloudSync/s3.ts';
import { testWebdavConnection, webdavDownload, webdavUpload } from '../packages/desktop/src/main/cloudSync/webdav.ts';

const s3 = { endpoint: 'https://example.invalid', region: 'auto', bucket: 'fixture', accessKeyId: 'fixture', secretAccessKey: 'fixture', remotePath: 'backup.json', pathStyle: true };
const dav = { url: 'https://example.invalid/dav', username: 'fixture', password: 'fixture', remotePath: 'backup.json' };
function countingResponse(status = 200, headerSize) {
  const info = { cancelled: 0, pulls: 0 };
  info.response = new Response(new ReadableStream({
    pull(controller) {
      info.pulls++;
      if (info.pulls === 33) controller.close();
      else controller.enqueue(new Uint8Array(65536));
    },
    cancel() { info.cancelled++; },
  }, { highWaterMark: 0 }), { status, headers: headerSize ? { 'content-length': String(headerSize) } : {} });
  return info;
}

for (const [name, download, upload, target] of [['WebDAV', webdavDownload, webdavUpload, dav], ['S3', s3Download, s3Upload, s3]]) {
  test(name + ' releases unneeded upload and error bodies without buffering them', async t => {
    let response;
    t.mock.method(globalThis, 'fetch', async (_, options) => options.method === 'MKCOL' ? new Response(null, { status: 201 }) : response);
    for (const [method, status] of [['PUT', 200], ['PUT', 500], ['GET', 404], ['GET', 403], ['GET', 500]]) {
      const row = countingResponse(status);
      response = row.response;
      const run = method === 'PUT' ? upload(target, new Uint8Array(7)) : download(target);
      if (status === 200) assert.deepEqual(await run, { lastModified: null });
      else if (status === 404) assert.equal(await run, null);
      else await assert.rejects(run);
      assert.equal(row.cancelled, 1);
      assert.equal(row.pulls, 0);
    }
  });

  test(name + ' cancels an active download after headers without returning partial bytes', async t => {
    const gate = Promise.withResolvers();
    const controller = new AbortController();
    let cancelled = false;
    const response = new Response(new ReadableStream({
      pull() { gate.resolve(); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }));
    t.mock.method(globalThis, 'fetch', async () => response);
    const downloadResult = download(target, controller.signal);
    const check = assert.rejects(downloadResult, error => error === controller.signal.reason);
    await gate.promise;
    controller.abort(new Error('closing'));
    await tick();
    assert.equal(cancelled, true);
    await check;
    assert.equal(response.body.locked, false);
  });
}

test('S3 releases the bucket check body and WebDAV bounds depth-zero property responses', async t => {
  const probe = countingResponse();
  const props = countingResponse(207);
  const replies = [new Response(null, { status: 404 }), probe.response, new Response(null, { status: 207 }), props.response];
  t.mock.method(globalThis, 'fetch', async () => replies.shift());
  assert.equal((await testS3Connection(s3)).ok, true);
  assert.equal(probe.cancelled, 1);
  assert.equal(probe.pulls, 0);
  const result = await testWebdavConnection(dav);
  assert.equal(result.ok, false);
  assert.match(result.message, /大小限制/);
  assert.equal(props.cancelled, 1);
  assert.ok(props.pulls < 33);
});

test('a large batch of small backup chunks yields and preserves exact bytes across boundaries', async () => {
  let n = 0;
  const goal = 20480;
  const body = new ReadableStream({
    pull(controller) {
      if (n === goal) { controller.close(); return; }
      const data = new Uint8Array(64).fill(++n % 251);
      controller.enqueue(data.subarray(11, 18));
      if (n % 5 === 0) controller.enqueue(new Uint8Array());
    },
  });
  const firstTurn = tick().then(() => n);
  const result = await readBackupResponse(new Response(body));
  assert.ok(await firstTurn < goal);
  assert.equal(result.length, goal * 7);
  for (let i = 0; i < goal; i++) assert.equal(result[i * 7 + 6], (i + 1) % 251);
});

test('unknown-size and underreported backups enforce the byte limit across mixed chunks', async () => {
  const source = Buffer.alloc(MAX_BACKUP_BYTES);
  for (let i = 0; i < source.length; i++) source[i] = i % 251;
  for (const extraByte of [false, true]) {
    let offset = 0, next = 0;
    const sizes = [8192, 1, 65535, 512 * 1024, 0, 19, 121011];
    const stream = new ReadableStream({
      pull(controller) {
        if (offset === source.length) {
          if (extraByte) controller.enqueue(new Uint8Array(1));
          controller.close();
          return;
        }
        const part = source.subarray(offset, offset + sizes[next++ % sizes.length]);
        controller.enqueue(next % 2 === 1 ? new Uint8Array(part) : part);
        offset += part.length;
      },
    });
    const response = new Response(stream, { headers: extraByte ? { 'content-length': '42' } : {} });
    if (extraByte) await assert.rejects(readBackupResponse(response), /24 MB/);
    else assert.ok(source.equals(await readBackupResponse(response)));
    assert.equal(stream.locked, false);
  }
});

test('a stalled stream cancellation cannot delay an oversized response error', async () => {
  const cleanup = Promise.withResolvers();
  const response = new Response(new ReadableStream({ cancel() { return cleanup.promise; } }),
    { headers: { 'content-length': String(MAX_BACKUP_BYTES + 1) } });
  const result = assert.rejects(readBackupResponse(response), /24 MB/).then(() => 'rejected');
  try { assert.equal(await Promise.race([result, tick().then(() => 'waiting')]), 'rejected'); }
  finally { cleanup.resolve(); await result; }
});
