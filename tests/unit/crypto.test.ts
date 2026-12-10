import { describe, expect, it } from 'vitest';
import {
  EcdhSession,
  Spake2Initiator,
  Spake2Responder,
  constantTimeEqual,
  decryptManifest,
  decryptSegment,
  derivePskKeys,
  encryptManifest,
  encryptSegment,
  generateSalt16,
  sha256Hex,
} from '../../src/core/crypto';
import { deriveSasEmojis, encodeEmojiSecret, encodePasswordSecret } from '../../src/core/emoji';

describe('End-to-end Cryptography & Key Exchange', () => {
  it('completes SPAKE2 key exchange with matching 4-emoji secret and rejects mismatch', () => {
    const secretA = encodeEmojiSecret([0, 14, 36, 63]);
    const secretB = encodeEmojiSecret([0, 14, 36, 63]);
    const wrongSecret = encodeEmojiSecret([0, 14, 37, 63]);

    const init = new Spake2Initiator(secretA);
    const resp = new Spake2Responder(secretB);

    const { msgB, confirmB } = resp.respond(init.msgA);
    const { keys: keysA, confirmA } = init.finish(msgB, confirmB);
    const keysB = resp.verifyConfirmA(confirmA);

    expect(constantTimeEqual(keysA.fileKey, keysB.fileKey)).toBe(true);
    expect(constantTimeEqual(keysA.metaKey, keysB.metaKey)).toBe(true);
    expect(constantTimeEqual(keysA.noncePrefix, keysB.noncePrefix)).toBe(true);
    expect(keysA.sessionId).toBe(keysB.sessionId);

    const badResp = new Spake2Responder(wrongSecret);
    const badRes = badResp.respond(init.msgA);
    expect(() => init.finish(badRes.msgB, badRes.confirmB)).toThrow();
  });

  it('completes SPAKE2 with NFKC-normalized password', () => {
    const init = new Spake2Initiator(encodePasswordSecret('  airgap-42  '));
    const resp = new Spake2Responder(encodePasswordSecret('airgap-42'));
    const { msgB, confirmB } = resp.respond(init.msgA);
    const { keys: kA, confirmA } = init.finish(msgB, confirmB);
    const kB = resp.verifyConfirmA(confirmA);
    expect(constantTimeEqual(kA.fileKey, kB.fileKey)).toBe(true);
  });

  it('produces identical X25519 ECDH keys and 4-emoji SAS strings', () => {
    const alice = new EcdhSession('initiator');
    const bob = new EcdhSession('responder');

    const kA = alice.deriveKeys(bob.publicKey);
    const kB = bob.deriveKeys(alice.publicKey);

    expect(constantTimeEqual(kA.fileKey, kB.fileKey)).toBe(true);
    const sasA = deriveSasEmojis(kA.sasBytes, 4).map((e) => e.id);
    const sasB = deriveSasEmojis(kB.sasBytes, 4).map((e) => e.id);
    expect(sasA).toEqual(sasB);
  });

  it('encrypts/decrypts multi-chunk segments and manifests and rejects tampering/reordering', async () => {
    const salt = generateSalt16();
    const keys = derivePskKeys(encodeEmojiSecret([5, 10, 20, 40, 50, 60]), salt);

    const manifest = {
      name: 'secret-backup.tar.gz',
      mime: 'application/gzip',
      size: 140000,
      segmentSize: 140000,
      totalSegments: 1,
      sha256Hex: sha256Hex(new Uint8Array([1, 2, 3])),
      compressed: false,
    };

    const encMeta = await encryptManifest(keys, manifest);
    const decMeta = await decryptManifest(keys, encMeta);
    expect(decMeta).toEqual(manifest);

    // 140KB spans 3 AES-GCM 64KB chunks
    const plain = new Uint8Array(140000);
    for (let i = 0; i < plain.length; i++) plain[i] = (i * 31) & 0xff;

    const cipher = await encryptSegment(keys, 0, true, plain);
    const decrypted = await decryptSegment(keys, 0, true, cipher);
    expect(decrypted).toEqual(plain);

    // Tamper 1 bit
    const tampered = cipher.slice();
    tampered[500] ^= 0x01;
    await expect(decryptSegment(keys, 0, true, tampered)).rejects.toThrow();

    // Wrong segment index (reordering attack)
    await expect(decryptSegment(keys, 1, true, cipher)).rejects.toThrow();

    // Wrong isLastSegment flag (truncation attack)
    await expect(decryptSegment(keys, 0, false, cipher)).rejects.toThrow();
  });
});
