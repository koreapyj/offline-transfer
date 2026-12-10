const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if ((x & 0x100) !== 0) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function gfDiv(a: number, b: number): number {
  if (b === 0) throw new Error('GF division by zero');
  if (a === 0) return 0;
  return GF_EXP[(GF_LOG[a] + 255 - GF_LOG[b]) % 255];
}

function gfPow(a: number, power: number): number {
  if (power === 0) return 1;
  if (a === 0) return 0;
  return GF_EXP[(GF_LOG[a] * power) % 255];
}

function gfInv(a: number): number {
  if (a === 0) throw new Error('GF inverse of zero');
  return GF_EXP[255 - GF_LOG[a]];
}

function polyScale(p: Uint8Array, x: number): Uint8Array {
  const r: Uint8Array = new Uint8Array(p.length);
  for (let i = 0; i < p.length; i++) r[i] = gfMul(p[i], x);
  return r;
}

function polyAdd(p: Uint8Array, q: Uint8Array): Uint8Array {
  const len = Math.max(p.length, q.length);
  const r: Uint8Array = new Uint8Array(len);
  for (let i = 0; i < p.length; i++) r[i + len - p.length] ^= p[i];
  for (let i = 0; i < q.length; i++) r[i + len - q.length] ^= q[i];
  return r;
}

function polyMul(p: Uint8Array, q: Uint8Array): Uint8Array {
  const r: Uint8Array = new Uint8Array(p.length + q.length - 1);
  for (let j = 0; j < q.length; j++) {
    for (let i = 0; i < p.length; i++) {
      r[i + j] ^= gfMul(p[i], q[j]);
    }
  }
  return r;
}

function polyEval(p: Uint8Array, x: number): number {
  let y = p[0];
  for (let i = 1; i < p.length; i++) {
    y = gfMul(y, x) ^ p[i];
  }
  return y;
}

const GEN_CACHE = new Map<number, Uint8Array>();

function getGeneratorPoly(nsym: number): Uint8Array {
  const cached = GEN_CACHE.get(nsym);
  if (cached) return cached;
  let g: Uint8Array = new Uint8Array([1]);
  for (let i = 0; i < nsym; i++) {
    g = polyMul(g, new Uint8Array([1, gfPow(2, i)]));
  }
  GEN_CACHE.set(nsym, g);
  return g;
}

export function rsEncode(data: Uint8Array, nsym: number): Uint8Array {
  if (data.length + nsym > 255) {
    throw new Error(`RS codeword too long: ${data.length} + ${nsym} > 255`);
  }
  if (nsym <= 0) return data.slice();

  const gen = getGeneratorPoly(nsym);
  const out = new Uint8Array(data.length + nsym);
  out.set(data, 0);

  for (let i = 0; i < data.length; i++) {
    const coef = out[i];
    if (coef !== 0) {
      for (let j = 1; j < gen.length; j++) {
        out[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  out.set(data, 0);
  return out;
}

function calcSyndromes(msg: Uint8Array, nsym: number): Uint8Array {
  const synd = new Uint8Array(nsym + 1);
  synd[0] = 0;
  for (let i = 0; i < nsym; i++) {
    synd[i + 1] = polyEval(msg, gfPow(2, i));
  }
  return synd;
}

function findErrorLocator(synd: Uint8Array, nsym: number): Uint8Array | null {
  let errLoc: Uint8Array = new Uint8Array([1]);
  let oldLoc: Uint8Array = new Uint8Array([1]);

  for (let i = 0; i < nsym; i++) {
    let delta = synd[i + 1];
    for (let j = 1; j < errLoc.length; j++) {
      delta ^= gfMul(errLoc[errLoc.length - 1 - j], synd[i + 1 - j]);
    }
    const nextOld = new Uint8Array(oldLoc.length + 1);
    nextOld.set(oldLoc, 0);
    oldLoc = nextOld;

    if (delta !== 0) {
      if (oldLoc.length > errLoc.length) {
        const newLoc = polyScale(oldLoc, delta);
        oldLoc = polyScale(errLoc, gfInv(delta));
        errLoc = newLoc;
      }
      errLoc = polyAdd(errLoc, polyScale(oldLoc, delta));
    }
  }

  let leadingZeros = 0;
  while (leadingZeros < errLoc.length && errLoc[leadingZeros] === 0) leadingZeros++;
  errLoc = errLoc.slice(leadingZeros);
  const errs = errLoc.length - 1;
  if (errs * 2 > nsym) return null;
  return errLoc;
}

function findErrors(errLoc: Uint8Array, n: number): number[] | null {
  const errs = errLoc.length - 1;
  const errPos: number[] = [];
  for (let j = 0; j < n; j++) {
    const xInv = gfInv(gfPow(2, n - 1 - j));
    if (polyEval(errLoc, xInv) === 0) {
      errPos.push(j);
    }
  }
  if (errPos.length !== errs) return null;
  return errPos;
}

function correctErrors(msgIn: Uint8Array, synd: Uint8Array, errPos: number[]): Uint8Array | null {
  const n = msgIn.length;
  const coefPos = errPos.map((p) => n - 1 - p);

  let errLoc: Uint8Array = new Uint8Array([1]);
  for (let i = 0; i < coefPos.length; i++) {
    errLoc = polyMul(errLoc, new Uint8Array([gfPow(2, coefPos[i]), 1]));
  }

  // errEval = (synd[1..] reversed) * errLoc mod x^errs
  const syndRev = new Uint8Array(synd.length - 1);
  for (let i = 0; i < syndRev.length; i++) {
    syndRev[i] = synd[synd.length - 1 - i];
  }
  const prod = polyMul(syndRev, errLoc);
  const errs = errPos.length;
  const errEval = prod.slice(prod.length - errs);

  const errLocPrime = new Uint8Array(errs);
  // Formal derivative of errLoc in GF(2^m): keep only odd degree terms shifted down
  // Standard Forney denominator using X_j^-1 evaluation
  const X = coefPos.map((c) => gfPow(2, c));
  const msg = msgIn.slice();

  for (let i = 0; i < X.length; i++) {
    const XiInv = gfInv(X[i]);
    let denom = 1;
    for (let j = 0; j < X.length; j++) {
      if (j !== i) {
        denom = gfMul(denom, 1 ^ gfMul(XiInv, X[j]));
      }
    }
    if (denom === 0) return null;

    // Evaluate errEval(XiInv) — for FCR=0, e_i = Omega(X_i^-1) / denom
    const y = polyEval(errEval, XiInv);
    const magnitude = gfDiv(y, denom);
    msg[errPos[i]] ^= magnitude;
  }

  void errLocPrime;
  return msg;
}

export function rsDecode(codeword: Uint8Array, nsym: number): Uint8Array | null {
  if (codeword.length <= nsym || codeword.length > 255) return null;
  if (nsym <= 0) return codeword.slice();

  const synd = calcSyndromes(codeword, nsym);
  let hasError = false;
  for (let i = 1; i < synd.length; i++) {
    if (synd[i] !== 0) {
      hasError = true;
      break;
    }
  }
  if (!hasError) {
    return codeword.slice(0, codeword.length - nsym);
  }

  const errLoc = findErrorLocator(synd, nsym);
  if (!errLoc) return null;

  const errPos = findErrors(errLoc, codeword.length);
  if (!errPos) return null;

  const fixed = correctErrors(codeword, synd, errPos);
  if (!fixed) return null;

  const verifySynd = calcSyndromes(fixed, nsym);
  for (let i = 1; i < verifySynd.length; i++) {
    if (verifySynd[i] !== 0) return null;
  }
  return fixed.slice(0, fixed.length - nsym);
}

export function rsInterleaveEncode(
  data: Uint8Array,
  nsymPerBlock = 24,
  maxDataPerBlock = 223
): Uint8Array {
  const numBlocks = Math.max(1, Math.ceil(data.length / maxDataPerBlock));
  const baseLen = Math.floor(data.length / numBlocks);
  const rem = data.length % numBlocks;

  const encodedBlocks: Uint8Array[] = [];
  let offset = 0;
  let maxBlockTotal = 0;

  for (let b = 0; b < numBlocks; b++) {
    const len = baseLen + (b < rem ? 1 : 0);
    const enc = rsEncode(data.subarray(offset, offset + len), nsymPerBlock);
    encodedBlocks.push(enc);
    if (enc.length > maxBlockTotal) maxBlockTotal = enc.length;
    offset += len;
  }

  const out = new Uint8Array(data.length + numBlocks * nsymPerBlock);
  let outIdx = 0;
  for (let col = 0; col < maxBlockTotal; col++) {
    for (let b = 0; b < numBlocks; b++) {
      if (col < encodedBlocks[b].length) {
        out[outIdx++] = encodedBlocks[b][col];
      }
    }
  }
  return out;
}

export function rsInterleaveDecode(
  encoded: Uint8Array,
  expectedDataLen: number,
  nsymPerBlock = 24,
  maxDataPerBlock = 223
): Uint8Array | null {
  const numBlocks = Math.max(1, Math.ceil(expectedDataLen / maxDataPerBlock));
  if (encoded.length !== expectedDataLen + numBlocks * nsymPerBlock) {
    return null;
  }

  const baseLen = Math.floor(expectedDataLen / numBlocks);
  const rem = expectedDataLen % numBlocks;

  const blockLens: number[] = [];
  let maxBlockTotal = 0;
  for (let b = 0; b < numBlocks; b++) {
    const total = baseLen + (b < rem ? 1 : 0) + nsymPerBlock;
    blockLens.push(total);
    if (total > maxBlockTotal) maxBlockTotal = total;
  }

  const blocks = blockLens.map((len) => new Uint8Array(len));
  let inIdx = 0;
  for (let col = 0; col < maxBlockTotal; col++) {
    for (let b = 0; b < numBlocks; b++) {
      if (col < blockLens[b]) {
        blocks[b][col] = encoded[inIdx++];
      }
    }
  }

  const out = new Uint8Array(expectedDataLen);
  let outOffset = 0;
  for (let b = 0; b < numBlocks; b++) {
    const decoded = rsDecode(blocks[b], nsymPerBlock);
    if (!decoded) return null;
    out.set(decoded, outOffset);
    outOffset += decoded.length;
  }
  return out;
}
