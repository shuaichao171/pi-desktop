import assert from 'node:assert/strict';
import {
  createDecipheriv, createHmac, createHash, createPrivateKey, createPublicKey,
  diffieHellman, generateKeyPairSync, hkdfSync, sign,
} from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import {
  createRelayClientHandshake, createRelayHostHandshake, relayJoinToken, RELAY_MAX_CHUNK_BYTES,
} from '../packages/shared/src/remoteRelayCrypto.ts';
import { normalizeRelayUrl, relayRemoteOrigin, RELAY_PROTOCOL } from '../packages/shared/src/remoteRelay.ts';
import {
  createRelayFrames, createRelayChannel, RELAY_CHANNEL_MAX_PENDING,
  RELAY_CHANNEL_WINDOW_BYTES, RELAY_CHANNEL_ACK_TIMEOUT_MS,
} from '../packages/shared/src/remoteRelayFrames.ts';
import { encodeWebRtcFrame, decodeWebRtcFrame } from '../packages/shared/src/remoteWebRtcCompression.ts';

const room = '1'.repeat(32);
const id = '2'.repeat(32);
const key = '3'.repeat(64);
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const hostPublicKey = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
const route = { url: 'wss://relay.example.com/relay', room, key, hostPublicKey };
const host = { room, key, sign: (input) => sign(null, input, privateKey) };
const random = (start = 4) => () => new Uint8Array(32).fill(start++);

function connected(overrides = {}) {
  const inputRoute = { ...route, ...overrides };
  const clientHandshake = createRelayClientHandshake(inputRoute, id, random());
  const serverHandshake = createRelayHostHandshake({ ...host, room: inputRoute.room, key: inputRoute.key }, id, clientHandshake.hello, random(7));
  const client = clientHandshake.finish(serverHandshake.hello);
  return { client, server: serverHandshake.cipher, clientHello: clientHandshake.hello, hostHello: serverHandshake.hello };
}

test('relay routes require TLS and normalize only the root endpoint', () => {
  assert.equal(normalizeRelayUrl(' wss://relay.example.com '), 'wss://relay.example.com/relay');
  assert.equal(normalizeRelayUrl('wss://relay.example.com/custom'), 'wss://relay.example.com/custom');
  for (const value of ['ws://relay.example.com', 'https://relay.example.com', 'wss://user:password@relay.example.com',
    'wss://relay.example.com/relay?token=x', 'wss://relay.example.com/#secret']) {
    assert.throws(() => normalizeRelayUrl(value));
  }
  assert.equal(relayRemoteOrigin(room), `https://${room}.relay.invalid`);
  assert.throws(() => relayRemoteOrigin('bad/room'));
});

test('relay joins use a domain-separated capability without exposing the pairing key', () => {
  const expected = createHmac('sha256', Buffer.from(key, 'hex'))
    .update(JSON.stringify([RELAY_PROTOCOL, 'join-authorization'])).digest('hex');
  assert.equal(relayJoinToken(key), expected);
  assert.notEqual(expected, key);
  assert.throws(() => relayJoinToken('x'.repeat(64)));
});

test('encrypted relay authenticates both peers and preserves bidirectional Unicode messages', () => {
  const { client, server } = connected();
  for (const text of ['', '普通中文 👨‍👩‍👧‍👦 😀', '\ufeff\ufeffBOM', '\0\n\r\t', 'a'.repeat(10_000)]) {
    const encrypted = client.seal(text);
    assert.equal(encrypted.kind, 'sealed');
    assert.equal(server.open(encrypted), text);
    assert.equal(client.open(server.seal(text)), text);
  }
  client.destroy(); server.destroy();
  assert.throws(() => client.seal('after close'), /closed/);
  assert.throws(() => server.open({}), /closed/);
});

test('relay UTF-8 works without native encoders and replaces lone UTF-16 surrogates', () => {
  const savedEncoder = globalThis.TextEncoder;
  const savedDecoder = globalThis.TextDecoder;
  try {
    globalThis.TextEncoder = undefined;
    globalThis.TextDecoder = undefined;
    const { client, server } = connected();
    assert.equal(server.open(client.seal('\ufeff中文 😀 \ud800 lone \udc00')), '\ufeff中文 😀 \ufffd lone \ufffd');
    client.destroy(); server.destroy();
  } finally {
    globalThis.TextEncoder = savedEncoder;
    globalThis.TextDecoder = savedDecoder;
  }
});

test('relay AEAD interoperates with independent Node X25519, HKDF and ChaCha20-Poly1305', () => {
  const { client, server, clientHello, hostHello } = connected();
  const transcript = JSON.stringify([RELAY_PROTOCOL, 'handshake', room, id, clientHello.publicKey,
    clientHello.nonce, clientHello.proof, hostHello.publicKey, hostHello.nonce]);
  const rawPrivateKey = Buffer.alloc(32, 4);
  const nodePrivate = createPrivateKey({ key: Buffer.concat([
    Buffer.from('302e020100300506032b656e04220420', 'hex'), rawPrivateKey,
  ]), format: 'der', type: 'pkcs8' });
  const nodePublic = createPublicKey({ key: {
    kty: 'OKP', crv: 'X25519', x: Buffer.from(hostHello.publicKey, 'hex').toString('base64url'),
  }, format: 'jwk' });
  const shared = diffieHellman({ privateKey: nodePrivate, publicKey: nodePublic });
  const transcriptHash = createHash('sha256').update(transcript).digest('hex');
  const salt = createHmac('sha256', Buffer.from(key, 'hex')).update(transcript).digest();
  const direction = 'client-to-host';
  const trafficKey = Buffer.from(hkdfSync('sha256', shared, salt,
    Buffer.from(JSON.stringify([RELAY_PROTOCOL, 'key', transcriptHash, direction])), 32));
  for (const message of ['first packet 中文 😀', 'second packet']) {
    const packet = client.seal(message);
    const nonce = Buffer.alloc(12);
    nonce.writeUInt32BE(packet.seq, 8);
    const ciphertext = Buffer.from(packet.data, 'base64');
    assert.equal(ciphertext.toString('base64'), packet.data);
    const decipher = createDecipheriv('chacha20-poly1305', trafficKey, nonce, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(JSON.stringify([RELAY_PROTOCOL, 'data', transcriptHash, direction, packet.seq])));
    decipher.setAuthTag(ciphertext.subarray(-16));
    assert.equal(Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]).toString('utf8'), message);
    assert.equal(server.open(packet), message);
  }
  client.destroy(); server.destroy();
});

test('relay ciphertext uses compact canonical base64 and rejects alternative encodings', () => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (const message of ['', 'a', 'ab', '中文😀', 'x'.repeat(RELAY_MAX_CHUNK_BYTES)]) {
    const { client, server } = connected();
    const packet = client.seal(message);
    const bytes = Buffer.from(packet.data, 'base64');
    assert.equal(bytes.length, Buffer.byteLength(message) + 16);
    assert.equal(packet.data, bytes.toString('base64'));
    assert.equal(packet.data.length, Math.ceil(bytes.length / 3) * 4);
    assert.equal(server.open(packet), message);
    client.destroy(); server.destroy();
  }
  for (const message of ['', 'a']) {
    const { client, server } = connected();
    const packet = client.seal(message);
    const index = packet.data.length - (packet.data.endsWith('==') ? 3 : 2);
    const ambiguous = packet.data.slice(0, index) + alphabet[alphabet.indexOf(packet.data[index]) + 1] + packet.data.slice(index + 1);
    assert.deepEqual(Buffer.from(ambiguous, 'base64'), Buffer.from(packet.data, 'base64'), 'permissive decoding accepts nonzero padding bits');
    assert.throws(() => server.open({ ...packet, data: ambiguous }));
    client.destroy();
  }
  for (const mutate of [
    (data) => data.replace(/=+$/, ''),
    (data) => data + '=',
    (data) => data.slice(0, 4) + ' \r\n\t' + data.slice(4),
    (data) => '-' + data.slice(1),
    (data) => '_' + data.slice(1),
    (data) => data.slice(0, 4) + '=' + data.slice(5),
  ]) {
    const { client, server } = connected();
    const packet = client.seal('');
    assert.throws(() => server.open({ ...packet, data: mutate(packet.data) }));
    client.destroy();
  }
});

test('relay rejects wrong pairing secrets, forged desktop signatures and altered handshake contexts', () => {
  const client = createRelayClientHandshake(route, id, random());
  assert.throws(() => createRelayHostHandshake({ ...host, key: '4'.repeat(64) }, id, client.hello, random(7)));
  assert.throws(() => createRelayHostHandshake(host, '5'.repeat(32), client.hello, random(7)));
  assert.throws(() => createRelayHostHandshake({ ...host, room: '6'.repeat(32) }, id, client.hello, random(7)));
  assert.throws(() => createRelayHostHandshake(host, id, { ...client.hello, nonce: '7'.repeat(64) }, random(7)));
  const server = createRelayHostHandshake(host, id, client.hello, random(7));
  assert.throws(() => client.finish({ ...server.hello, signature: '0'.repeat(128) }));
  assert.throws(() => client.finish(server.hello), /closed/);
  server.cipher.destroy();

  const otherIdentity = generateKeyPairSync('ed25519');
  const wrongPin = Buffer.from(otherIdentity.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  const secondClient = createRelayClientHandshake({ ...route, hostPublicKey: wrongPin }, id, random());
  const secondServer = createRelayHostHandshake(host, id, secondClient.hello, random(7));
  assert.throws(() => secondClient.finish(secondServer.hello));
  secondServer.cipher.destroy();
});

test('relay rejects low-order X25519 public keys even with valid client authentication', () => {
  const hello = { kind: 'client-hello', publicKey: '0'.repeat(64), nonce: '7'.repeat(64) };
  const proof = createHmac('sha256', Buffer.from(key, 'hex'))
    .update(JSON.stringify([RELAY_PROTOCOL, 'client-hello', room, id, hello.publicKey, hello.nonce])).digest('hex');
  assert.throws(() => createRelayHostHandshake(host, id, { ...hello, proof }, random(7)));
});

test('relay rejects replay, reordered traffic, reflection, tampering and cross-session packets', () => {
  const replay = connected();
  const first = replay.client.seal('first');
  assert.equal(replay.server.open(first), 'first');
  assert.throws(() => replay.server.open(first));
  assert.throws(() => replay.server.open(replay.client.seal('after attack')), /closed/);
  replay.client.destroy();

  const reordered = connected();
  reordered.client.seal('first');
  assert.throws(() => reordered.server.open(reordered.client.seal('second')));
  reordered.client.destroy();

  const reflection = connected();
  assert.throws(() => reflection.client.open(reflection.client.seal('reflection')));
  reflection.server.destroy();

  const tampered = connected();
  const packet = tampered.client.seal('sensitive token');
  const changed = `${packet.data[0] === '0' ? '1' : '0'}${packet.data.slice(1)}`;
  assert.throws(() => tampered.server.open({ ...packet, data: changed }));
  tampered.client.destroy();

  const one = connected();
  const two = connected({ room: '9'.repeat(32) });
  assert.throws(() => two.server.open(one.client.seal('different room')));
  one.client.destroy(); one.server.destroy(); two.client.destroy();

  const previous = connected();
  const freshHandshake = createRelayClientHandshake(route, id, random(11));
  const freshServer = createRelayHostHandshake(host, id, freshHandshake.hello, random(14));
  const freshClient = freshHandshake.finish(freshServer.hello);
  assert.throws(() => freshServer.cipher.open(previous.client.seal('same room and id, fresh handshake')));
  previous.client.destroy(); previous.server.destroy(); freshClient.destroy();
});

test('relay bounds ciphertext and handshake input before cryptographic work', () => {
  assert.throws(() => createRelayClientHandshake({ ...route, key: undefined }, id, random()));
  assert.throws(() => createRelayClientHandshake(route, 'invalid id', random()));
  assert.throws(() => createRelayClientHandshake(route, id, () => new Uint8Array(31)));
  const handshake = createRelayClientHandshake(route, id, random());
  assert.throws(() => createRelayHostHandshake(host, id, { ...handshake.hello, extra: true }, random(7)));
  handshake.destroy();
  assert.throws(() => handshake.finish({}), /closed/);
  const oversized = connected();
  assert.throws(() => oversized.client.seal('界'.repeat(RELAY_MAX_CHUNK_BYTES / 2)));
  oversized.server.destroy();
  for (const packet of [
    { kind: 'sealed', seq: 0, data: Buffer.alloc(RELAY_MAX_CHUNK_BYTES + 17).toString('base64') },
    { kind: 'sealed', seq: 0, data: 'A'.repeat(23) },
    { kind: 'sealed', seq: '0', data: Buffer.alloc(16).toString('base64') },
    { kind: 'sealed', seq: 0, data: '?'.repeat(24) },
  ]) {
    const { client, server } = connected();
    assert.throws(() => server.open(packet));
    client.destroy();
  }
});

test('relay framing transfers large Unicode frames through bounded encrypted chunks', async () => {
  const { client, server } = connected();
  const outgoing = new EventEmitter();
  const incoming = new EventEmitter();
  const delivered = new EventEmitter();
  let packets = 0;
  const channel = (source, target, sender, receiver) => ({
    readyState: 'open', bufferedAmount: 0,
    addEventListener: (name, callback) => source.on(name, callback),
    close: () => source.emit('close'),
    send(text) {
      const payload = sender.seal(text);
      assert.ok(Buffer.byteLength(JSON.stringify({ type: 'packet', id, payload })) < 100 * 1024);
      packets++;
      target.emit('message', { data: receiver.open(payload) });
    },
  });
  const write = createRelayFrames(channel(outgoing, incoming, client, server), () => {}, () => {});
  const read = createRelayFrames(channel(incoming, outgoing, server, client), (frame) => delivered.emit('frame', frame), () => {});
  const frame = { kind: 'message', data: 'a'.repeat(12 * 1024 - 30) + '😀中文'.repeat(40_000) };
  const received = once(delivered, 'frame');
  write.send(frame);
  assert.deepEqual((await received)[0], frame);
  assert.ok(packets > 1);
  write.close(); read.close(); client.destroy(); server.destroy();
});

test('relay framing compresses before encrypting and authenticates before decompressing', async () => {
  const { client, server } = connected();
  const events = new EventEmitter();
  const delivered = new EventEmitter();
  let chunks = 0;
  const read = createRelayFrames({
    readyState: 'open', bufferedAmount: 0,
    addEventListener: (name, callback) => events.on(name, callback),
    close() {}, send() {},
  }, (frame) => delivered.emit('frame', frame), () => {}, undefined, { decode: decodeWebRtcFrame });
  const write = createRelayFrames({
    readyState: 'open', bufferedAmount: 0,
    addEventListener() {}, close() {},
    send(chunk) {
      const encrypted = client.seal(chunk);
      assert.ok(!encrypted.data.includes('deflate'));
      events.emit('message', { data: server.open(encrypted) });
      chunks++;
    },
  }, () => {}, () => {}, undefined, { encode: encodeWebRtcFrame });
  const frame = { kind: 'message', data: '可以压缩的中文 😀'.repeat(10_000) };
  const received = once(delivered, 'frame');
  write.send(frame);
  assert.deepEqual((await received)[0], frame);
  assert.equal(chunks, 1);
  write.close(); read.close(); client.destroy(); server.destroy();
});

function channelPair(t) {
  const { client, server } = connected();
  const uplink = [];
  const downlink = [];
  const clientErrors = [];
  const serverErrors = [];
  const clientChannel = createRelayChannel({ cipher: client, send: (packet) => uplink.push(packet),
    bufferedAmount: () => undefined, onClose: (error) => clientErrors.push(error) });
  const serverChannel = createRelayChannel({ cipher: server, send: (packet) => downlink.push(packet),
    onClose: (error) => serverErrors.push(error) });
  t.after(() => { clientChannel.close(); serverChannel.close(); });
  const flush = () => {
    let iterations = 0;
    while (uplink.length || downlink.length) {
      assert.ok(++iterations < 1_000, 'ACKs must not acknowledge ACKs');
      while (uplink.length) serverChannel.receive(uplink.shift());
      while (downlink.length) clientChannel.receive(downlink.shift());
    }
  };
  return { client, server, clientChannel, serverChannel, uplink, downlink, clientErrors, serverErrors, flush };
}

test('relay channel limits pending chunks without native bufferedAmount and ACKs drain the window', (t) => {
  const pair = channelPair(t);
  const delivered = [];
  pair.clientChannel.channel.addEventListener('message', () => {});
  pair.serverChannel.channel.addEventListener('message', (event) => delivered.push(event.data));
  for (let i = 0; i < RELAY_CHANNEL_MAX_PENDING; i++) pair.clientChannel.channel.send('.a');
  assert.equal(pair.uplink.length, RELAY_CHANNEL_MAX_PENDING);
  assert.ok(pair.clientChannel.channel.bufferedAmount > RELAY_CHANNEL_WINDOW_BYTES);
  pair.flush();
  assert.equal(pair.clientChannel.channel.bufferedAmount, 0);
  assert.equal(delivered.length, RELAY_CHANNEL_MAX_PENDING);
  assert.deepEqual(pair.clientErrors, []);
  assert.deepEqual(pair.serverErrors, []);
  pair.clientChannel.channel.send('.next');
  pair.flush();
  assert.equal(delivered.at(-1), '.next');
});

test('relay channel closes a producer that ignores the send window', (t) => {
  const pair = channelPair(t);
  for (let i = 0; i <= RELAY_CHANNEL_MAX_PENDING; i++) pair.clientChannel.channel.send('.a');
  assert.equal(pair.uplink.length, RELAY_CHANNEL_MAX_PENDING);
  assert.equal(pair.clientChannel.channel.readyState, 'closed');
  assert.match(pair.clientErrors[0].message, /window exceeded/);
});

test('relay channel times out lost ACKs even when the complete frame fit in one window', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const pair = channelPair(t);
  pair.clientChannel.channel.addEventListener('message', () => {});
  pair.serverChannel.channel.addEventListener('message', () => {});
  pair.clientChannel.channel.send('.small');
  pair.serverChannel.receive(pair.uplink.shift());
  assert.equal(pair.downlink.length, 1);
  t.mock.timers.tick(RELAY_CHANNEL_ACK_TIMEOUT_MS - 1);
  assert.equal(pair.clientChannel.channel.readyState, 'open');
  t.mock.timers.tick(1);
  assert.equal(pair.clientChannel.channel.readyState, 'closed');
  assert.match(pair.clientErrors[0].message, /acknowledgement stalled/);
});

test('relay channel rejects empty-queue, wrong-order and duplicate ACKs', (t) => {
  for (const mode of ['empty', 'wrong', 'duplicate']) {
    const pair = channelPair(t);
    pair.clientChannel.channel.addEventListener('message', () => {});
    pair.serverChannel.channel.addEventListener('message', () => {});
    if (mode !== 'empty') pair.clientChannel.channel.send('.a');
    if (mode === 'duplicate') {
      pair.flush();
      pair.clientChannel.receive(pair.server.seal(JSON.stringify({ kind: 'ack', id: 1 })));
    } else {
      pair.clientChannel.receive(pair.server.seal(JSON.stringify({ kind: 'ack', id: mode === 'wrong' ? 2 : 1 })));
    }
    assert.equal(pair.clientChannel.channel.readyState, 'closed');
    assert.match(pair.clientErrors[0].message, /Invalid relay channel packet/);
  }
});

test('relay channel rejects encrypted chunk replay and malformed chunk envelopes', (t) => {
  const pair = channelPair(t);
  pair.serverChannel.channel.addEventListener('message', () => {});
  pair.clientChannel.channel.send('.a');
  const packet = pair.uplink.shift();
  pair.serverChannel.receive(packet);
  pair.serverChannel.receive(packet);
  assert.equal(pair.serverChannel.channel.readyState, 'closed');
  for (const envelope of [
    { kind: 'chunk', id: 2, data: '.a' },
    { kind: 'chunk', id: 1, data: 'not framed' },
    { kind: 'chunk', id: 1, data: '.a', extra: true },
    { kind: 'ack', id: 1, extra: true },
  ]) {
    const invalidPair = channelPair(t);
    invalidPair.serverChannel.channel.addEventListener('message', () => {});
    invalidPair.serverChannel.receive(invalidPair.client.seal(JSON.stringify(envelope)));
    assert.equal(invalidPair.serverChannel.channel.readyState, 'closed');
  }
});

test('relay channel sends bounded encrypted windows in both directions and resumes on ACK', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const pair = channelPair(t);
  const clientFrames = [];
  const serverFrames = [];
  let receiveProgress = 0;
  const client = createRelayFrames(pair.clientChannel.channel, (frame) => clientFrames.push(frame), () => {}, () => receiveProgress++);
  const server = createRelayFrames(pair.serverChannel.channel, (frame) => serverFrames.push(frame), () => {});
  t.after(() => { client.close(); server.close(); });
  const upload = { kind: 'message', data: '中文😀'.repeat(120_000) };
  const download = { kind: 'message', data: 'download'.repeat(90_000) };
  client.send(upload);
  server.send(download);
  await new Promise(setImmediate);
  assert.ok(pair.uplink.length > 0 && pair.uplink.length <= RELAY_CHANNEL_MAX_PENDING);
  assert.ok(pair.downlink.length > 0 && pair.downlink.length <= RELAY_CHANNEL_MAX_PENDING);
  const maximum = RELAY_CHANNEL_WINDOW_BYTES + Math.ceil((RELAY_MAX_CHUNK_BYTES + 16) / 3) * 4 + 256;
  assert.ok(pair.clientChannel.channel.bufferedAmount <= maximum);
  assert.ok(pair.serverChannel.channel.bufferedAmount <= maximum);
  for (let i = 0; i < 100 && (!clientFrames.length || !serverFrames.length); i++) {
    pair.flush();
    t.mock.timers.tick(20);
    await new Promise(setImmediate);
    assert.ok(pair.uplink.length <= RELAY_CHANNEL_MAX_PENDING);
    assert.ok(pair.downlink.length <= RELAY_CHANNEL_MAX_PENDING);
  }
  pair.flush();
  assert.deepEqual(clientFrames, [download]);
  assert.deepEqual(serverFrames, [upload]);
  assert.ok(receiveProgress > 0);
  assert.deepEqual(pair.clientErrors, []);
  assert.deepEqual(pair.serverErrors, []);
});

test('relay channel ACKs do not appear as received frame progress', (t) => {
  const pair = channelPair(t);
  let clientMessages = 0;
  pair.clientChannel.channel.addEventListener('message', () => { clientMessages++; });
  pair.serverChannel.channel.addEventListener('message', () => {});
  pair.clientChannel.channel.send('.a');
  pair.flush();
  assert.equal(clientMessages, 0);
  assert.equal(pair.clientChannel.channel.bufferedAmount, 0);
});
