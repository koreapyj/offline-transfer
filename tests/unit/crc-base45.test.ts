import { describe, expect, it } from 'vitest';
import { base45Decode, base45Encode } from '../../src/core/base45';
import { crc16, crc32 } from '../../src/core/crc';

describe('CRC & Base45', () => {
  it('computes standard CRC-16/CCITT-FALSE and CRC-32 vectors', () => {
    const ascii123 = new TextEncoder().encode('123456789');
    expect(crc16(ascii123)).toBe(0x29b1);
    expect(crc32(ascii123)).toBe(0xcbf43926);
  });

  it('encodes and decodes RFC 9285 Base45 test vectors', () => {
    const enc = (s: string) => base45Encode(new TextEncoder().encode(s));
    const dec = (s: string) => new TextDecoder().decode(base45Decode(s));

    expect(enc('AB')).toBe('BB8');
    expect(enc('Hello!!')).toBe('%69 VD92EX0');
    expect(dec('%69 VD92EX0')).toBe('Hello!!');
  });

  it('roundtrips empty, 1-byte, 2-byte, and 10KB random binary payloads', () => {
    expect(base45Decode(base45Encode(new Uint8Array(0)))).toEqual(new Uint8Array(0));
    expect(base45Decode(base45Encode(new Uint8Array([0xff])))).toEqual(new Uint8Array([0xff]));
    expect(base45Decode(base45Encode(new Uint8Array([0x00, 0xff])))).toEqual(
      new Uint8Array([0x00, 0xff])
    );

    const buf = new Uint8Array(10241);
    crypto.getRandomValues(buf);
    const b45 = base45Encode(buf);
    expect(/^[0-9A-Z $%*+\-./:]*$/.test(b45)).toBe(true);
    expect(base45Decode(b45)).toEqual(buf);
  });
});
