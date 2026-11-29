import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, webcrypto } from 'node:crypto';
import { test } from 'node:test';
import { webRtcSignalProofInput } from '../../../packages/shared/src/remoteWebRtc.ts';
import { createWebRtcClientProof, verifyWebRtcHostSignature } from '../src/runtime/webRtcIdentity.ts';

const publicKeyHex = (key) => Buffer.from(key.export({ format: 'jwk' }).x, 'base64url').toString('hex');

test('mobile verifies the pinned desktop signature over the same SDP transcript as Web Crypto', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = await webcrypto.subtle.importKey(
    'pkcs8', privateKey.export({ format: 'der', type: 'pkcs8' }), 'Ed25519', false, ['sign'],
  );
  const clientKey = Buffer.alloc(32, 1);
  const room = '1'.repeat(32);
  const attempt = '2'.repeat(32);
  const offer = webRtcSignalProofInput('offer', room, attempt, 'Example offer');
  const offerProof = createWebRtcClientProof(clientKey, offer);
  assert.equal(offerProof, createHmac('sha256', clientKey).update(offer).digest('hex'));
  const answer = webRtcSignalProofInput('answer', room, attempt, 'Example answer 网络', offerProof);
  const signature = Buffer.from(await webcrypto.subtle.sign('Ed25519', key, new TextEncoder().encode(answer))).toString('hex');
  const pinnedKey = publicKeyHex(publicKey);
  assert.equal(verifyWebRtcHostSignature(pinnedKey, signature, answer), true);
  assert.equal(verifyWebRtcHostSignature(pinnedKey, signature, answer + 'x'), false);
  assert.equal(verifyWebRtcHostSignature(publicKeyHex(generateKeyPairSync('ed25519').publicKey), signature, answer), false);
});
