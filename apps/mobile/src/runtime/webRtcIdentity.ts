import { ed25519 } from '@noble/curves/ed25519';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

function signalBytes(input: string): Uint8Array {
  // Expo's native JavaScript runtime does not provide TextEncoder on every platform.
  const encoded = encodeURIComponent(input).replace(/%([0-9A-F]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)));
  return Uint8Array.from(encoded, (char) => char.charCodeAt(0));
}

export function createWebRtcClientProof(key: Uint8Array, input: string): string {
  return bytesToHex(hmac(sha256, key, signalBytes(input)));
}

export function verifyWebRtcHostSignature(publicKey: string, signature: string, input: string): boolean {
  return ed25519.verify(signature, signalBytes(input), publicKey, { zip215: false });
}
