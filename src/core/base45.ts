const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
const DECODE_TABLE = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) {
  DECODE_TABLE[ALPHABET.charCodeAt(i)] = i;
}

export function base45Encode(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 2) {
    if (i + 1 < bytes.length) {
      const x = (bytes[i] << 8) | bytes[i + 1];
      const e = Math.floor(x / (45 * 45));
      const rem = x % (45 * 45);
      const d = Math.floor(rem / 45);
      const c = rem % 45;
      parts.push(ALPHABET[c], ALPHABET[d], ALPHABET[e]);
    } else {
      const x = bytes[i];
      const d = Math.floor(x / 45);
      const c = x % 45;
      parts.push(ALPHABET[c], ALPHABET[d]);
    }
  }
  return parts.join('');
}

export function base45Decode(str: string): Uint8Array {
  const len = str.length;
  if (len % 3 === 1) {
    throw new Error('Invalid Base45 length');
  }
  const fullTriples = Math.floor(len / 3);
  const remChars = len % 3;
  const out = new Uint8Array(fullTriples * 2 + (remChars === 2 ? 1 : 0));

  let outIdx = 0;
  let i = 0;
  while (i + 2 < len) {
    const c = charVal(str, i);
    const d = charVal(str, i + 1);
    const e = charVal(str, i + 2);
    const x = c + d * 45 + e * 45 * 45;
    if (x > 65535) {
      throw new Error('Base45 overflow');
    }
    out[outIdx++] = x >> 8;
    out[outIdx++] = x & 0xff;
    i += 3;
  }

  if (remChars === 2) {
    const c = charVal(str, i);
    const d = charVal(str, i + 1);
    const x = c + d * 45;
    if (x > 255) {
      throw new Error('Base45 tail overflow');
    }
    out[outIdx++] = x;
  }

  return out;
}

function charVal(str: string, index: number): number {
  const code = str.charCodeAt(index);
  if (code >= 128) throw new Error('Invalid Base45 character');
  const val = DECODE_TABLE[code];
  if (val < 0) throw new Error('Invalid Base45 character');
  return val;
}
