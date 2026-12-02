import assert from 'node:assert/strict';
import { test } from 'node:test';
import { s3Upload } from '../packages/desktop/src/main/cloudSync/s3.ts';
import { webdavUpload } from '../packages/desktop/src/main/cloudSync/webdav.ts';

const s3 = { endpoint: 'https://example.com', region: 'auto', bucket: 'fixture', accessKeyId: 'fixture', secretAccessKey: 'fixture', remotePath: 'backup.json', pathStyle: true };
const webdav = { url: 'https://example.com/dav', username: 'fixture', password: 'fixture', remotePath: 'backup.json' };

for (const [name, upload, target] of [['S3', s3Upload, s3], ['WebDAV', webdavUpload, webdav]]) {
  test(`${name} does not start a request with an already cancelled signal`, async (t) => {
    const controller = new AbortController();
    controller.abort();
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected request'); });
    await assert.rejects(upload(target, Buffer.from('{}'), controller.signal), { name: 'AbortError' });
    assert.equal(fetch.mock.callCount(), 0);
  });

  test(`${name} forwards cancellation to an active PUT`, async (t) => {
    const controller = new AbortController();
    let requestSignal;
    let started;
    const putStarted = new Promise((resolve) => { started = resolve; });
    t.mock.method(globalThis, 'fetch', async (url, request) => {
      if (request.method === 'MKCOL') return new Response(null, { status: 201 });
      assert.equal(request.method, 'PUT');
      requestSignal = request.signal;
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
        started();
      });
    });
    const pending = upload(target, Buffer.from('{}'), controller.signal);
    const rejected = assert.rejects(pending, { name: 'AbortError' });
    await putStarted;
    controller.abort();
    await rejected;
    assert.equal(requestSignal.aborted, true);
  });
}

test('WebDAV cancellation after MKCOL prevents the backup PUT', async (t) => {
  const controller = new AbortController();
  const methods = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    methods.push(request.method);
    controller.abort();
    return new Response(null, { status: 201 });
  });
  await assert.rejects(webdavUpload(webdav, Buffer.from('{}'), controller.signal), { name: 'AbortError' });
  assert.deepEqual(methods, ['MKCOL']);
});
