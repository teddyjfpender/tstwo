//! A reference implementation of the BLAKE2s compression function, in pure TypeScript.
//! Based on the Rust implementation from blake2_simd.

export const IV: readonly number[] = [
  0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A, 
  0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19,
] as const;

export const SIGMA: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
] as const;

const rot = (x: number, n: number) => (x >>> n) | (x << (32 - n));

export function round(v: number[], m: readonly number[], r: number) {
  const sigma = SIGMA[r]!;
  for (let lane = 0; lane < 8; lane++) {
    const a = lane & 3, step = lane >> 2;
    const b = 4 + ((a + step) & 3), c = 8 + ((a + 2 * step) & 3), d = 12 + ((a + 3 * step) & 3);
    v[a] = (v[a]! + v[b]! + m[sigma[2 * lane]!]!) | 0;
    v[d] = rot(v[d]! ^ v[a]!, 16);
    v[c] = (v[c]! + v[d]!) | 0;
    v[b] = rot(v[b]! ^ v[c]!, 12);
    v[a] = (v[a]! + v[b]! + m[sigma[2 * lane + 1]!]!) | 0;
    v[d] = rot(v[d]! ^ v[a]!, 8);
    v[c] = (v[c]! + v[d]!) | 0;
    v[b] = rot(v[b]! ^ v[c]!, 7);
  }
}

/** Performs a Blake2s compression. */
export function compress(
  hVecs: readonly number[],
  msgVecs: readonly number[],
  countLow: number,
  countHigh: number,
  lastblock: number,
  lastnode: number
): number[] {
  if (hVecs.length !== 8) {
    throw new Error('hVecs must have exactly 8 elements');
  }
  if (msgVecs.length !== 16) {
    throw new Error('msgVecs must have exactly 16 elements');
  }

  const v = [...hVecs, ...IV.slice(0,4), IV[4]! ^ countLow, IV[5]! ^ countHigh,
    IV[6]! ^ lastblock, IV[7]! ^ lastnode];
  for (let i = 0; i < 10; i++) round(v, msgVecs, i);
  return hVecs.map((word, i) => (word ^ v[i]! ^ v[i + 8]!) >>> 0);
}
