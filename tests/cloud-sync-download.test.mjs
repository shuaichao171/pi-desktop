import assert from 'node:assert/strict';
import { test } from 'node:test';
import { s3Download } from '../packages/desktop/src/main/cloudSync/s3.ts';
import { webdavDownload } from '../packages/desktop/src/main/cloudSync/webdav.ts';
import { MAX_BACKUP_BYTES } from '../packages/desktop/src/main/cloudSync/responseBody.ts';

const s3 = { endpoint: 'https://example.com', region: 'auto', bucket: 'fixture', accessKeyId: 'fixture', secretAccessKey: 'fixture', remotePath: 'backup.json', pathStyle: true };
const webdav = { url: 'https://example.com/dav', username: 'fixture', password: 'fixture', remotePath: 'backup.json' };

for (const [name, download, target] of [['S3', s3Download, s3], ['WebDAV', webdavDownload, webdav]]) {
  test(`${name} stops an oversized chunked backup and cancels its stream`, async (t) => {
    let pulls = 0, cancelled = false;
    const chunk = new Uint8Array(4_000_000);
    const response = new Response(new ReadableStream({
      pull(controller) { pulls++; if (pulls <= 8) controller.enqueue(chunk); else controller.close(); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }));
    t.mock.method(globalThis, 'fetch', async () => response);
    await assert.rejects(download(target), /24 MB/);
    assert.equal(cancelled, true);
    assert.equal(pulls, 7, 'stop as soon as the cumulative bytes exceed the limit');
  });

  test(`${name} rejects an oversized Content-Length without reading the body`, async (t) => {
    let pulls = 0, cancelled = false;
    t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
      pull() { pulls++; }, cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { headers: { 'content-length': String(MAX_BACKUP_BYTES + 1) } }));
    await assert.rejects(download(target), /24 MB/);
    assert.equal(pulls, 0);
    assert.equal(cancelled, true);
  });

  test(`${name} preserves valid backup bytes and missing-object behavior`, async (t) => {
    const body = Buffer.from('{"fixture":"配置"}');
    t.mock.method(globalThis, 'fetch', async () => new Response(body, { headers: { 'last-modified': 'fixture-date' } }));
    const result = await download(target);
    assert.deepEqual(Buffer.from(result.bytes), body);
    assert.equal(result.lastModified, 'fixture-date');
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
    assert.equal(await download(target), null);
  });
}
