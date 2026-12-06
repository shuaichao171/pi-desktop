import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { parseDirectoryOriginUrl } from './remoteDirectoryRoute.ts';
export { normalizeDirectoryRoute, type RemoteDirectoryRoute } from './remoteDirectoryRoute.ts';

export const DIRECTORY_RECORD_TTL_MS = 120_000;
export const DIRECTORY_REFRESH_MS = 45_000;
export const DIRECTORY_QUERY_TIMEOUT_MS = 1_500;
const CLOCK_SKEW_MS = 30_000;
const IDENTITY_MAX_AGE_MS = 30_000;
const HEX_32 = /^[a-f0-9]{64}$/;
const SIGNATURE = /^[a-f0-9]{128}$/;

export interface UnsignedDirectoryRecord {
  readonly version: 1;
  readonly deviceId: string;
  readonly environmentId: string;
  readonly publicKey: string;
  readonly origin: string | null;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly revision: number;
  readonly readTokenHash: string;
}

export interface SignedDirectoryRecord extends UnsignedDirectoryRecord {
  readonly signature: string;
}

export interface UnsignedDirectoryIdentity {
  readonly version: 1;
  readonly deviceId: string;
  readonly environmentId: string;
  readonly origin: string;
  readonly nonce: string;
  readonly issuedAt: number;
}

export interface SignedDirectoryIdentity extends UnsignedDirectoryIdentity {
  readonly signature: string;
}

const RECORD_KEYS = ['version', 'deviceId', 'environmentId', 'publicKey', 'origin', 'issuedAt', 'expiresAt', 'revision', 'readTokenHash'];
const IDENTITY_KEYS = ['version', 'deviceId', 'environmentId', 'origin', 'nonce', 'issuedAt'];

function invalid(): Error { return new Error('Invalid remote directory data'); }

function objectWithKeys(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const entries = Object.keys(value);
  if (entries.length !== keys.length || entries.some((key) => !keys.includes(key))) throw invalid();
  return value as Record<string, unknown>;
}

function hex32(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !HEX_32.test(value)) throw invalid();
}

function integer(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid();
}

function environmentId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > 128 || value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value)) throw invalid();
}

function publicDns(host: string): boolean {
  if (host.length > 253 || /^\d+(?:\.\d+)*$/.test(host) || host.includes(':')) return false;
  if (/(?:^|\.)(?:localhost|local|internal|lan|home|invalid|test|example)$/.test(host) || host.endsWith('.home.arpa')) return false;
  const labels = host.split('.');
  return labels.length >= 2 && labels.every((label) =>
    label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
}

function privateIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  const [a, b] = parts.map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function signedOrigin(value: unknown, allowLan = false): string {
  const url = parseDirectoryOriginUrl(value);
  if (value !== url.origin || !(url.protocol === 'https:' && publicDns(url.hostname)) &&
      !(allowLan && privateIpv4(url.hostname) && (url.protocol === 'http:' || url.protocol === 'https:'))) throw invalid();
  return url.origin;
}

export function directoryDeviceId(publicKey: string): string {
  hex32(publicKey);
  return bytesToHex(sha256(hexToBytes(publicKey)));
}

export function directoryReadTokenHash(token: string): string {
  hex32(token);
  return bytesToHex(sha256(hexToBytes(token)));
}

function canonical(values: readonly unknown[]): Uint8Array {
  // Hermes need not provide TextEncoder. Escaping each UTF-16 code unit also gives
  // Node, Chromium and native clients identical bytes for all environment names.
  const text = JSON.stringify(values).replace(/[\u007f-\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return Uint8Array.from(text, (character) => character.charCodeAt(0));
}

function recordFields(value: unknown, signed: boolean): UnsignedDirectoryRecord {
  const input = objectWithKeys(value, signed ? [...RECORD_KEYS, 'signature'] : RECORD_KEYS);
  if (input.version !== 1) throw invalid();
  hex32(input.deviceId);
  hex32(input.publicKey);
  hex32(input.readTokenHash);
  environmentId(input.environmentId);
  integer(input.issuedAt);
  integer(input.expiresAt);
  integer(input.revision);
  if (input.deviceId !== directoryDeviceId(input.publicKey) || input.expiresAt <= input.issuedAt ||
      input.expiresAt - input.issuedAt > DIRECTORY_RECORD_TTL_MS) throw invalid();
  const origin = input.origin === null ? null : signedOrigin(input.origin);
  return { version: 1, deviceId: input.deviceId, environmentId: input.environmentId, publicKey: input.publicKey,
    origin, issuedAt: input.issuedAt, expiresAt: input.expiresAt, revision: input.revision, readTokenHash: input.readTokenHash };
}

function recordMessage(record: UnsignedDirectoryRecord): Uint8Array {
  return canonical(['pi-desktop-directory-record-v1', record.version, record.deviceId, record.environmentId,
    record.publicKey, record.origin, record.issuedAt, record.expiresAt, record.revision, record.readTokenHash]);
}

export function directoryRecordMessage(value: UnsignedDirectoryRecord): Uint8Array {
  return recordMessage(recordFields(value, false));
}

export function verifyDirectoryRecord(value: unknown, expected: {
  readonly publicKey: string;
  readonly environmentId?: string;
  readonly minRevision?: number;
  readonly now?: number;
}): SignedDirectoryRecord {
  const record = recordFields(value, true);
  const signature = (value as SignedDirectoryRecord).signature;
  const now = expected.now ?? Date.now();
  integer(now);
  hex32(expected.publicKey);
  if (expected.minRevision !== undefined) integer(expected.minRevision);
  if (record.publicKey !== expected.publicKey ||
      (expected.environmentId !== undefined && record.environmentId !== expected.environmentId) ||
      (expected.minRevision !== undefined && record.revision < expected.minRevision) ||
      record.issuedAt > now + CLOCK_SKEW_MS || record.expiresAt <= now ||
      typeof signature !== 'string' || !SIGNATURE.test(signature)) throw invalid();
  try {
    if (!ed25519.verify(signature, recordMessage(record), expected.publicKey, { zip215: false })) throw invalid();
  } catch { throw invalid(); }
  return { ...record, signature };
}

function identityFields(value: unknown, signed: boolean): UnsignedDirectoryIdentity {
  const input = objectWithKeys(value, signed ? [...IDENTITY_KEYS, 'signature'] : IDENTITY_KEYS);
  if (input.version !== 1) throw invalid();
  hex32(input.deviceId);
  hex32(input.nonce);
  environmentId(input.environmentId);
  integer(input.issuedAt);
  return { version: 1, deviceId: input.deviceId, environmentId: input.environmentId,
    origin: signedOrigin(input.origin, true), nonce: input.nonce, issuedAt: input.issuedAt };
}

function identityMessage(identity: UnsignedDirectoryIdentity): Uint8Array {
  return canonical(['pi-desktop-directory-identity-v1', identity.version, identity.deviceId, identity.environmentId,
    identity.origin, identity.nonce, identity.issuedAt]);
}

export function directoryIdentityMessage(value: UnsignedDirectoryIdentity): Uint8Array {
  return identityMessage(identityFields(value, false));
}

export function verifyDirectoryIdentity(value: unknown, expected: {
  readonly publicKey: string;
  readonly environmentId: string;
  readonly origin: string;
  readonly nonce: string;
  readonly now?: number;
}): void {
  const identity = identityFields(value, true);
  const signature = (value as SignedDirectoryIdentity).signature;
  const now = expected.now ?? Date.now();
  integer(now);
  hex32(expected.publicKey);
  if (identity.deviceId !== directoryDeviceId(expected.publicKey) || identity.environmentId !== expected.environmentId ||
      identity.origin !== expected.origin || identity.nonce !== expected.nonce ||
      identity.issuedAt > now + CLOCK_SKEW_MS || now - identity.issuedAt > IDENTITY_MAX_AGE_MS ||
      typeof signature !== 'string' || !SIGNATURE.test(signature)) throw invalid();
  try {
    if (!ed25519.verify(signature, identityMessage(identity), expected.publicKey, { zip215: false })) throw invalid();
  } catch { throw invalid(); }
}
