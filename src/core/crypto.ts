import { ristretto255, ristretto255_hasher, x25519 } from '@noble/curves/ed25519.js';
import { argon2id } from '@noble/hashes/argon2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { AEAD_CHUNK_SIZE, AEAD_TAG_BYTES } from './constants';

const Point = ristretto255.Point;
const CURVE_ORDER = Point.Fn.ORDER;
const UTF8 = new TextEncoder();

const SPAKE2_M = ristretto255_hasher.hashToCurve(UTF8.encode('NearWave-SPAKE2-Ristretto255-M-v1'));
const SPAKE2_N = ristretto255_hasher.hashToCurve(UTF8.encode('NearWave-SPAKE2-Ristretto255-N-v1'));
const PAKE_SALT = UTF8.encode('NearWave-PAKE-Scalar-v1');

export interface SessionKeys {
  sessionId: number;
  fileKey: Uint8Array;
  metaKey: Uint8Array;
  noncePrefix: Uint8Array;
  sasBytes: Uint8Array;
}

export interface FileManifest {
  name: string;
  mime: string;
  size: number;
  segmentSize: number;
  totalSegments: number;
  sha256Hex: string;
  compressed: boolean;
  salt?: string;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function bytesToBigIntBE(bytes: Uint8Array): bigint {
  let n = 0n;
  for (let i = 0; i < bytes.length; i++) {
    n = (n << 8n) | BigInt(bytes[i]);
  }
  return n;
}

function bigIntToBytesBE(n: bigint, len: number): Uint8Array {
  const out = new Uint8Array(len);
  let cur = n;
  for (let i = len - 1; i >= 0; i--) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

function bytesToNonZeroScalar(bytes: Uint8Array): bigint {
  const raw = bytesToBigIntBE(bytes);
  return (raw % (CURVE_ORDER - 1n)) + 1n;
}

function randomNonZeroScalar(): bigint {
  const rand = new Uint8Array(64);
  crypto.getRandomValues(rand);
  return bytesToNonZeroScalar(rand);
}

function derivePakeScalar(secretBytes: Uint8Array): { scalar: bigint; scalarBytes: Uint8Array } {
  const derived = argon2id(secretBytes, PAKE_SALT, {
    t: 2,
    m: 4096,
    p: 1,
    dkLen: 64,
  });
  const scalar = bytesToNonZeroScalar(derived);
  return { scalar, scalarBytes: bigIntToBytesBE(scalar, 32) };
}

function concatLengthPrefixed(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += 4 + p.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let off = 0;
  for (const p of parts) {
    view.setUint32(off, p.length >>> 0, false);
    off += 4;
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function expandSessionKeys(ikm: Uint8Array, salt: Uint8Array, infoPrefix: string): {
  keys: SessionKeys;
  confirmA: Uint8Array;
  confirmB: Uint8Array;
} {
  const okm = hkdf(sha256, ikm, salt, UTF8.encode(`${infoPrefix}-keys`), 74);
  const fileKey = okm.slice(0, 32);
  const metaKey = okm.slice(32, 64);
  const noncePrefix = okm.slice(64, 68);
  const sasBytes = okm.slice(68, 72);
  const sessionId = ((okm[72] << 8) | okm[73]) & 0xffff;
  const confirmA = hkdf(sha256, ikm, salt, UTF8.encode(`${infoPrefix}-confirmA`), 16);
  const confirmB = hkdf(sha256, ikm, salt, UTF8.encode(`${infoPrefix}-confirmB`), 16);
  return {
    keys: { sessionId: sessionId === 0 ? 1 : sessionId, fileKey, metaKey, noncePrefix, sasBytes },
    confirmA,
    confirmB,
  };
}

export class Spake2Initiator {
  private readonly w: bigint;
  private readonly wBytes: Uint8Array;
  private readonly x: bigint;
  readonly msgA: Uint8Array;

  constructor(secretBytes: Uint8Array) {
    const pake = derivePakeScalar(secretBytes);
    this.w = pake.scalar;
    this.wBytes = pake.scalarBytes;
    this.x = randomNonZeroScalar();
    const X = Point.BASE.multiply(this.x).add(SPAKE2_M.multiply(this.w));
    this.msgA = X.toBytes();
  }

  finish(msgB: Uint8Array, confirmB: Uint8Array): { keys: SessionKeys; confirmA: Uint8Array } {
    if (msgB.length !== 32) {
      throw new Error('Invalid SPAKE2 msgB length');
    }
    const Y = Point.fromBytes(msgB);
    const unmasked = Y.subtract(SPAKE2_N.multiply(this.w));
    if (unmasked.is0()) {
      throw new Error('Invalid SPAKE2 point');
    }
    const K = unmasked.multiply(this.x);
    if (K.is0()) {
      throw new Error('Degenerate SPAKE2 shared point');
    }
    const transcript = concatLengthPrefixed([
      UTF8.encode('NearWave-SPAKE2-v1'),
      this.msgA,
      msgB,
      K.toBytes(),
      this.wBytes,
    ]);
    const derived = expandSessionKeys(transcript, new Uint8Array(0), 'NearWave-SPAKE2');
    if (!constantTimeEqual(confirmB, derived.confirmB)) {
      throw new Error('Password or emoji sequence does not match.');
    }
    return { keys: derived.keys, confirmA: derived.confirmA };
  }
}

export class Spake2Responder {
  private readonly w: bigint;
  private readonly wBytes: Uint8Array;
  private readonly y: bigint;
  private expectedConfirmA: Uint8Array | null = null;
  private pendingKeys: SessionKeys | null = null;

  constructor(secretBytes: Uint8Array) {
    const pake = derivePakeScalar(secretBytes);
    this.w = pake.scalar;
    this.wBytes = pake.scalarBytes;
    this.y = randomNonZeroScalar();
  }

  respond(msgA: Uint8Array): { msgB: Uint8Array; confirmB: Uint8Array } {
    if (msgA.length !== 32) {
      throw new Error('Invalid SPAKE2 msgA length');
    }
    const X = Point.fromBytes(msgA);
    const unmasked = X.subtract(SPAKE2_M.multiply(this.w));
    if (unmasked.is0()) {
      throw new Error('Invalid SPAKE2 point');
    }
    const Y = Point.BASE.multiply(this.y).add(SPAKE2_N.multiply(this.w));
    const msgB = Y.toBytes();
    const K = unmasked.multiply(this.y);
    if (K.is0()) {
      throw new Error('Degenerate SPAKE2 shared point');
    }
    const transcript = concatLengthPrefixed([
      UTF8.encode('NearWave-SPAKE2-v1'),
      msgA,
      msgB,
      K.toBytes(),
      this.wBytes,
    ]);
    const derived = expandSessionKeys(transcript, new Uint8Array(0), 'NearWave-SPAKE2');
    this.expectedConfirmA = derived.confirmA;
    this.pendingKeys = derived.keys;
    return { msgB, confirmB: derived.confirmB };
  }

  verifyConfirmA(confirmA: Uint8Array): SessionKeys {
    if (!this.expectedConfirmA || !this.pendingKeys) {
      throw new Error('SPAKE2 respond() must be called first');
    }
    if (!constantTimeEqual(confirmA, this.expectedConfirmA)) {
      throw new Error('Password or emoji sequence does not match.');
    }
    return this.pendingKeys;
  }
}

export class EcdhSession {
  private readonly secretKey: Uint8Array;
  readonly publicKey: Uint8Array;
  private readonly role: 'initiator' | 'responder';

  constructor(role: 'initiator' | 'responder') {
    this.role = role;
    const kp = x25519.keygen();
    this.secretKey = kp.secretKey;
    this.publicKey = kp.publicKey;
  }

  deriveKeys(peerPublicKey: Uint8Array): SessionKeys {
    if (peerPublicKey.length !== 32) {
      throw new Error('Invalid X25519 public key length');
    }
    const shared = x25519.getSharedSecret(this.secretKey, peerPublicKey);
    const pubA = this.role === 'initiator' ? this.publicKey : peerPublicKey;
    const pubB = this.role === 'initiator' ? peerPublicKey : this.publicKey;
    const salt = concatLengthPrefixed([pubA, pubB]);
    return expandSessionKeys(shared, salt, 'NearWave-ECDH').keys;
  }
}

export function derivePskKeys(secretBytes: Uint8Array, salt: Uint8Array): SessionKeys {
  if (salt.length < 16) {
    throw new Error('PSK salt must be at least 16 bytes');
  }
  const ikm = argon2id(secretBytes, salt, {
    t: 2,
    m: 8192,
    p: 1,
    dkLen: 32,
  });
  return expandSessionKeys(ikm, salt, 'NearWave-PSK').keys;
}

export function generateSalt16(): Uint8Array {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  return salt;
}

async function importAesKey(rawKey: Uint8Array, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    toArrayBufferView(rawKey),
    { name: 'AES-GCM' },
    false,
    [usage]
  );
}

function buildNonce(noncePrefix: Uint8Array, segIndex: number, chunkIndex: number): Uint8Array<ArrayBuffer> {
  const nonce = new Uint8Array(new ArrayBuffer(12));
  nonce.set(noncePrefix.subarray(0, 4), 0);
  const view = new DataView(nonce.buffer);
  view.setUint32(4, segIndex >>> 0, false);
  view.setUint32(8, chunkIndex >>> 0, false);
  return nonce;
}

function buildAad(
  sessionId: number,
  segIndex: number,
  chunkIndex: number,
  flags: number
): Uint8Array<ArrayBuffer> {
  const aad = new Uint8Array(new ArrayBuffer(11));
  const view = new DataView(aad.buffer);
  view.setUint16(0, sessionId & 0xffff, false);
  view.setUint32(2, segIndex >>> 0, false);
  view.setUint32(6, chunkIndex >>> 0, false);
  view.setUint8(10, flags & 0xff);
  return aad;
}

export async function encryptSegment(
  keys: SessionKeys,
  segIndex: number,
  isLastSegment: boolean,
  plainSegment: Uint8Array
): Promise<Uint8Array> {
  const aesKey = await importAesKey(keys.fileKey, 'encrypt');
  const chunkCount = Math.max(1, Math.ceil(plainSegment.length / AEAD_CHUNK_SIZE));
  const out = new Uint8Array(4 + plainSegment.length + chunkCount * AEAD_TAG_BYTES);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, plainSegment.length >>> 0, false);

  let outOff = 4;
  for (let c = 0; c < chunkCount; c++) {
    const start = c * AEAD_CHUNK_SIZE;
    const end = Math.min(plainSegment.length, start + AEAD_CHUNK_SIZE);
    const slice = toArrayBufferView(plainSegment.subarray(start, end));
    const isLastChunk = c === chunkCount - 1;
    const flags = (isLastChunk ? 1 : 0) | (isLastSegment ? 2 : 0);
    const nonce = buildNonce(keys.noncePrefix, segIndex, c);
    const aad = buildAad(keys.sessionId, segIndex, c, flags);
    const encrypted = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
      aesKey,
      slice
    );
    const encBytes = new Uint8Array(encrypted);
    out.set(encBytes, outOff);
    outOff += encBytes.length;
  }
  return out;
}

export async function decryptSegment(
  keys: SessionKeys,
  segIndex: number,
  isLastSegment: boolean,
  cipherSegment: Uint8Array
): Promise<Uint8Array> {
  if (cipherSegment.length < 4 + AEAD_TAG_BYTES) {
    throw new Error('Encrypted segment too short');
  }
  const aesKey = await importAesKey(keys.fileKey, 'decrypt');
  const view = new DataView(cipherSegment.buffer, cipherSegment.byteOffset, cipherSegment.byteLength);
  const plainLength = view.getUint32(0, false);
  const chunkCount = Math.max(1, Math.ceil(plainLength / AEAD_CHUNK_SIZE));
  const expectedTotal = 4 + plainLength + chunkCount * AEAD_TAG_BYTES;
  if (cipherSegment.length !== expectedTotal) {
    throw new Error(`Encrypted segment length mismatch: got ${cipherSegment.length}, expected ${expectedTotal}`);
  }

  const out = new Uint8Array(plainLength);
  let inOff = 4;
  let outOff = 0;

  for (let c = 0; c < chunkCount; c++) {
    const plainChunkLen =
      plainLength === 0
        ? 0
        : Math.min(AEAD_CHUNK_SIZE, plainLength - c * AEAD_CHUNK_SIZE);
    const cipherChunkLen = plainChunkLen + AEAD_TAG_BYTES;
    const slice = toArrayBufferView(cipherSegment.subarray(inOff, inOff + cipherChunkLen));
    const isLastChunk = c === chunkCount - 1;
    const flags = (isLastChunk ? 1 : 0) | (isLastSegment ? 2 : 0);
    const nonce = buildNonce(keys.noncePrefix, segIndex, c);
    const aad = buildAad(keys.sessionId, segIndex, c, flags);

    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
      aesKey,
      slice
    );
    const decBytes = new Uint8Array(decrypted);
    out.set(decBytes, outOff);
    inOff += cipherChunkLen;
    outOff += decBytes.length;
  }
  return out;
}

export async function encryptManifest(keys: SessionKeys, manifest: FileManifest): Promise<Uint8Array> {
  const aesKey = await importAesKey(keys.metaKey, 'encrypt');
  const jsonBytes = toArrayBufferView(UTF8.encode(JSON.stringify(manifest)));
  const nonce = buildNonce(keys.noncePrefix, 0xffffffff, 0xffffffff);
  const aad = buildAad(keys.sessionId, 0xffffffff, 0xffffffff, 0x80);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
    aesKey,
    jsonBytes
  );
  return new Uint8Array(encrypted);
}

export async function decryptManifest(keys: SessionKeys, cipherManifest: Uint8Array): Promise<FileManifest> {
  const aesKey = await importAesKey(keys.metaKey, 'decrypt');
  const nonce = buildNonce(keys.noncePrefix, 0xffffffff, 0xffffffff);
  const aad = buildAad(keys.sessionId, 0xffffffff, 0xffffffff, 0x80);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
    aesKey,
    toArrayBufferView(cipherManifest)
  );
  return JSON.parse(new TextDecoder().decode(decrypted)) as FileManifest;
}

export class IncrementalSha256 {
  private readonly hasher = sha256.create();

  update(chunk: Uint8Array): void {
    this.hasher.update(chunk);
  }

  digestHex(): string {
    const bytes = this.hasher.digest();
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
  }
}

export function sha256Hex(data: Uint8Array): string {
  const h = new IncrementalSha256();
  h.update(data);
  return h.digestHex();
}
