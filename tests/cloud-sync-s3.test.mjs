import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { test } from 'node:test';
import { s3Download, s3Upload, testS3Connection } from '../packages/desktop/src/main/cloudSync/s3.ts';

const target = {
  endpoint: 'https://s3.us-east-1.amazonaws.com', region: 'us-east-1', bucket: 'fixture-bucket',
  accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret', remotePath: 'backup.json', pathStyle: false,
};
const digest = (value) => createHash('sha256').update(value).digest('hex');
const uriEncode = (value) => encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

// Independent verifier using the documented SigV4 date/region/service/terminator derivation:
// https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html
function verifyRequest(url, request, config) {
  url = new URL(url);
  const { headers, method, body } = request;
  const timestamp = headers['x-amz-date'];
  const date = timestamp.slice(0, 8);
  const scope = `${date}/${config.region}/s3/aws4_request`;
  const signed = headers.authorization.match(/SignedHeaders=([^,]+)/)[1];
  const headerValues = { ...headers, host: url.host };
  const canonicalHeaders = signed.split(';').map((name) => `${name}:${headerValues[name]}\n`).join('');
  const path = url.pathname.split('/').map((part) => uriEncode(decodeURIComponent(part))).join('/');
  const query = [...url.searchParams].map(([key, value]) => `${uriEncode(key)}=${uriEncode(value)}`).sort().join('&');
  const canonical = [method, path, query, canonicalHeaders, signed, digest(body ?? '')].join('\n');
  let key = Buffer.from(`AWS4${config.secretAccessKey}`);
  for (const part of [date, config.region, 's3', 'aws4_request']) key = createHmac('sha256', key).update(part).digest();
  const signature = createHmac('sha256', key).update(`AWS4-HMAC-SHA256\n${timestamp}\n${scope}\n${digest(canonical)}`).digest('hex');
  assert.equal(headers.authorization, `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`);
}

for (const config of [target, { ...target, endpoint: 'https://account.r2.cloudflarestorage.com', region: 'auto', pathStyle: true }]) {
  test(`S3 signing authenticates GET, PUT, HEAD and bucket probes (${config.region})`, async (t) => {
    const methods = [];
    t.mock.method(globalThis, 'fetch', async (url, request) => {
      verifyRequest(url, request, config);
      methods.push(request.method);
      return new Response(request.method === 'HEAD' ? null : '{}', { status: request.method === 'HEAD' ? 404 : 200 });
    });
    await s3Download(config);
    await s3Upload(config, Buffer.from('{"fixture":true}'));
    assert.equal((await testS3Connection(config)).ok, true);
    assert.deepEqual(methods, ['GET', 'PUT', 'HEAD', 'GET']);
  });
}

test('S3 signs punctuation, Unicode and literal percent characters in object keys', async (t) => {
  const config = { ...target, remotePath: "配置/backup !'()*.json%20" };
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    verifyRequest(url, request, config);
    assert.equal(new URL(url).pathname, '/%E9%85%8D%E7%BD%AE/backup%20%21%27%28%29%2A.json%2520');
    return new Response('{}');
  });
  await s3Download(config);
});

test('S3 upload explains network failures and timeouts, and keeps the caller cancellation reason', async (t) => {
  let failure;
  t.mock.method(globalThis, 'fetch', async () => { throw failure; });
  failure = new TypeError('fetch failed');
  await assert.rejects(s3Upload(target, Buffer.from('{}')), /无法连接到 fixture-bucket\.s3\.us-east-1\.amazonaws\.com.*（上传时）/);
  failure = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  await assert.rejects(s3Upload(target, Buffer.from('{}')), /连接超时.*（上传时）/);
  const controller = new AbortController(), reason = new Error('cancelled by caller');
  t.mock.method(globalThis, 'fetch', async () => { controller.abort(reason); throw reason; });
  await assert.rejects(s3Upload(target, Buffer.from('{}'), controller.signal), (error) => error === reason);
});

test('an unparsable Last-Modified date does not fail connection tests', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200, headers: { 'last-modified': 'not a date', 'content-length': '12' } }));
  const s3 = await testS3Connection(target);
  assert.equal(s3.ok, true); assert.equal(s3.lastModified, null); assert.equal(s3.size, 12);
  t.mock.method(globalThis, 'fetch', async () => new Response('<d:getlastmodified>not a date</d:getlastmodified><d:getcontentlength>12</d:getcontentlength>', { status: 207 }));
  const { testWebdavConnection } = await import('../packages/desktop/src/main/cloudSync/webdav.ts');
  const webdav = await testWebdavConnection({ url: 'https://dav.example.invalid/dav', username: 'u', password: 'p', remotePath: 'dir/backup.json' });
  assert.equal(webdav.ok, true); assert.equal(webdav.lastModified, null); assert.equal(webdav.size, 12);
});
