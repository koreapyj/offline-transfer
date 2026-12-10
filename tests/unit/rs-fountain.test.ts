import { describe, expect, it } from 'vitest';
import {
  Spake2Initiator,
  Spake2Responder,
  decryptSegment,
  encryptSegment,
  sha256Hex,
} from '../../src/core/crypto';
import { encodeEmojiSecret } from '../../src/core/emoji';
import {
  FountainDecoder,
  FountainEncoder,
  deserializeDroplet,
  serializeDroplet,
} from '../../src/core/fountain';
import { rsDecode, rsEncode, rsInterleaveDecode, rsInterleaveEncode } from '../../src/core/rs';
import { FileSegmentReader, SegmentStorageSink, bytesToBinarySource } from '../../src/core/segmenter';

describe('Reed-Solomon, Fountain Code & Large-File Segmented Streaming', () => {
  it('corrects up to t = floor(nsym/2) random byte errors in RS and rejects >t', () => {
    const data = new Uint8Array(120);
    for (let i = 0; i < data.length; i++) data[i] = (i * 17 + 3) & 0xff;

    const enc = rsEncode(data, 16); // t = 8
    const corrupted = enc.slice();
    for (const pos of [2, 17, 33, 55, 79, 101, 121, 134]) {
      corrupted[pos] ^= 0xa5;
    }
    expect(rsDecode(corrupted, 16)).toEqual(data);

    // 9 errors exceeds t=8
    corrupted[0] ^= 0x55;
    expect(rsDecode(corrupted, 16)).toBeNull();
  });

  it('recovers interleaved RS payloads with burst errors', () => {
    const data = new Uint8Array(950);
    for (let i = 0; i < data.length; i++) data[i] = (i * 29) & 0xff;
    const enc = rsInterleaveEncode(data, 24, 223);
    // Wipe a contiguous 40-byte burst!
    for (let i = 200; i < 240; i++) enc[i] ^= 0xff;
    expect(rsInterleaveDecode(enc, data.length, 24, 223)).toEqual(data);
  });

  it('recovers Fountain segments across small, medium, and large K under 30% packet loss and reordering', () => {
    for (const [size, blockSize] of [
      [350, 100],   // K = 4
      [16384, 256], // K = 64
      [65536, 256], // K = 256
    ] as const) {
      const data = new Uint8Array(size);
      for (let i = 0; i < size; i++) data[i] = (i * 73 + 11) & 0xff;

      const encoder = new FountainEncoder(data, blockSize, 0x1234, 2);
      const decoder = new FountainDecoder(size, blockSize, 0x1234, 2);

      // Generate droplets, drop 30% deterministically, shuffle batches, feed until done
      const pool: Uint8Array[] = [];
      const totalEmit = Math.max(24, encoder.blockCount * 2);
      for (let i = 0; i < totalEmit; i++) {
        const raw = serializeDroplet(encoder.nextDroplet());
        if (i % 10 >= 3) {
          pool.push(raw);
        }
      }
      // Reverse / shuffle order
      for (let i = pool.length - 1; i > 0; i--) {
        const j = (i * 37 + 13) % (i + 1);
        const tmp = pool[i];
        pool[i] = pool[j];
        pool[j] = tmp;
      }

      let used = 0;
      for (const raw of pool) {
        const droplet = deserializeDroplet(raw);
        expect(droplet).not.toBeNull();
        used++;
        if (decoder.addDroplet(droplet!)) break;
      }

      expect(decoder.getProgress().done).toBe(true);
      expect(decoder.getData()).toEqual(data);
      expect(used).toBeLessThan(Math.ceil(encoder.blockCount * 1.08) + 6);
    }
  });

  it('streams a 10MB+ multi-segment encrypted transfer with packet loss and SHA-256 verification', async () => {
    const totalSize = 10 * 1024 * 1024 + 12345; // > 10 MB
    const raw = new Uint8Array(totalSize);
    for (let i = 0; i < raw.length; i += 4) {
      raw[i] = (i >>> 16) & 0xff;
      if (i + 1 < raw.length) raw[i + 1] = (i >>> 8) & 0xff;
      if (i + 2 < raw.length) raw[i + 2] = i & 0xff;
      if (i + 3 < raw.length) raw[i + 3] = ((i * 7) ^ 0x5a) & 0xff;
    }

    const secret = encodeEmojiSecret([1, 2, 3, 4]);
    const init = new Spake2Initiator(secret);
    const resp = new Spake2Responder(secret);
    const { msgB, confirmB } = resp.respond(init.msgA);
    const { keys: txKeys } = init.finish(msgB, confirmB);

    const segmentSize = 1024 * 1024; // 1MB segments -> 11 segments
    const reader = new FileSegmentReader(bytesToBinarySource(raw, 'big.bin'), segmentSize);
    const expectedHash = await reader.computeSha256Hex();
    expect(expectedHash).toBe(sha256Hex(raw));

    const sink = new SegmentStorageSink(
      txKeys.sessionId,
      reader.totalSegments,
      segmentSize,
      totalSize
    );
    await sink.init();

    for (let segIdx = 0; segIdx < reader.totalSegments; segIdx++) {
      const plainSeg = await reader.readSegment(segIdx);
      const isLast = segIdx === reader.totalSegments - 1;
      const cipherSeg = await encryptSegment(txKeys, segIdx, isLast, plainSeg);

      const blockSize = 4096;
      const enc = new FountainEncoder(cipherSeg, blockSize, txKeys.sessionId, segIdx);
      const dec = new FountainDecoder(cipherSeg.length, blockSize, txKeys.sessionId, segIdx);

      let n = 0;
      while (!dec.getProgress().done) {
        const droplet = enc.nextDroplet();
        n++;
        if (n % 5 === 0) continue; // 20% packet loss
        dec.addDroplet(droplet);
      }

      const recoveredCipher = dec.getData()!;
      const recoveredPlain = await decryptSegment(txKeys, segIdx, isLast, recoveredCipher);
      await sink.writeSegment(segIdx, recoveredPlain);
    }

    expect(sink.getCompletedCount()).toBe(reader.totalSegments);
    const check = await sink.verifySha256AndReadAll(expectedHash);
    expect(check.ok).toBe(true);
    await sink.cleanup();
  }, 20000);
});
