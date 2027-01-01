import { Cairo, prime } from './book-asm';
import { hashPartSize } from './part-count';

export type HashAxis = keyof typeof hashPartSize;
type Part = {
  chain: boolean;
  size: number;
  total: number;
  final: boolean;
  previous?: bigint[];
};

// Entries in the message schedule and hash state are Cairo cell references.
// All nonlinear operations execute in the VM and use the proved bitwise builtin.
class Words extends Cairo {
  readonly mask: number;
  private readonly middle: number;
  private readonly down: number;
  private pointer = this.bitwise;
  private offset = 0;
  private used = 0;

  constructor(readonly width: 32 | 64) {
    super();
    const w = BigInt(width);
    const mask = (1n << w) - 1n;
    this.mask = this.constant(mask);
    this.middle = this.constant(mask << w);
    // 2^w divides prime - 1, so multiplication by this felt divides by 2^w.
    this.down = this.constant(prime - ((prime - 1n) >> w));
  }

  private pair(a: number, b: number) {
    const at = this.offset;
    this.write(this.pointer, at, a);
    this.write(this.pointer, at + 1, b);
    this.offset += 5;
    return at;
  }

  and(a: number, b: number) { return this.read(this.pointer, this.pair(a, b) + 2); }
  xor(a: number, b: number) { return this.read(this.pointer, this.pair(a, b) + 3); }

  majority(a: number, b: number, c: number) {
    const at = this.pair(a, b);
    const ab = this.read(this.pointer, at + 2);
    const different = this.read(this.pointer, at + 3);
    return this.add(ab, this.and(c, different));
  }

  // Multiply by two shifted copies of 1. The middle word contains the rotation.
  // Omitting the second copy yields a right shift with zero fill. Even the
  // largest 64-bit intermediate fits in 191 bits, below the builtin limit.
  rotation(left: number, wrap = true) {
    const copies = wrap ? (1n << BigInt(this.width)) + 1n : 1n;
    return this.constant(copies << BigInt(left));
  }

  extract(x: number) { return this.mul(this.and(x, this.middle), this.down); }

  /** Emit one loop body. The current state, bitwise pointer and counter occupy
   * identical AP-relative positions on entry and on the backward branch. */
  blocks(state: number[], count: number, step: (state: number[]) => number[]) {
    if (!count) return state;
    if (count > 1) {
      state = state.map(v => this.copy(v));
      this.pointer = this.copy(this.pointer);
    }
    const counter = count > 1 ? this.constant(count) : 0;
    const start = this.pc;
    let next = step(state);
    // Reading the last OR fixes the extent of the final five-cell instance.
    this.read(this.pointer, this.offset - 1);
    if (count > 1) {
      if (next.length !== state.length) throw Error('Hash loop changed state width');
      next = next.map(v => this.copy(v));
    }
    this.pointer = this.addImm(this.pointer, this.offset);
    if (count > 1) this.jumpNonzero(this.addImm(counter, -1), start);
    this.used += count * this.offset;
    this.offset = 0;
    return next;
  }

  digest(cells: number[]) {
    if (this.used > 524288) throw Error('Hash exceeds the browser bitwise capacity');
    return this.finish(cells, { bitwise: this.used });
  }
}

const initial = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];
const roundConstants = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function sha256({ size, chain, previous, total, final }: Part) {
  const c = new Words(32);
  // A message carries its compression state. A chain starts each digest
  // from the standard IV and carries the previous digest as its message.
  const iv = (chain || !previous ? initial : previous).map(v => c.constant(v));
  const seed = c.constant(0x50505050), zero = c.constant(0), delimiter = c.constant(0x80000000);
  const length = c.constant((chain ? 32 : total) * 8);
  // XOR the shifted copies before extracting the common 32-bit window.
  function sigma(a: number, b: number, d: number, shift = false) {
    const x = c.rotation(32 - a), y = c.rotation(32 - b), z = c.rotation(32 - d, !shift);
    return (v: number) => c.extract(c.xor(c.xor(c.mul(v, x), c.mul(v, y)), c.mul(v, z)));
  }
  const s0 = sigma(7, 18, 3, true), s1 = sigma(17, 19, 10, true);
  const big0 = sigma(2, 13, 22), big1 = sigma(6, 11, 25);
  const sum = (...terms: number[]) => terms.reduce((a, b) => c.add(a, b));
  const word = (value: number) => c.and(value, c.mask);
  c.pin();

  function compress(state: number[], w: number[]) {
    for (let i = 16; i < 64; i++) {
      w.push(word(sum(w[i - 16]!, s0(w[i - 15]!), w[i - 7]!, s1(w[i - 2]!))));
    }
    let work = state;
    for (const [i, k] of roundConstants.entries()) {
      const [a, b, cc, d, e, f, g, h] = work as [number, number, number, number, number, number, number, number];
      const choose = c.xor(g, c.and(e, c.xor(f, g)));
      const t1 = sum(h, big1(e), choose, c.addImm(w[i]!, k));
      const t2 = c.add(big0(a), c.majority(a, b, cc));
      work = [word(c.add(t1, t2)), a, b, cc, word(c.add(d, t1)), e, f, g];
    }
    return work.map((v, i) => word(c.add(v, state[i]!)));
  }

  const padding = (words: number[]) => {
    const padded = [...words, delimiter];
    while (padded.length % 16 !== 14) padded.push(zero);
    padded.push(zero, length);
    return padded;
  };
  if (chain) {
    const input = previous?.map(v => c.constant(v)) ?? Array<number>(8).fill(seed);
    return c.digest(c.blocks(input, size, previous => compress(iv, padding(previous))));
  }
  let state = c.blocks(iv, Math.floor(size / 64), h => compress(h, Array<number>(16).fill(seed)));
  if (!final) return c.digest(state);
  const tail = padding(Array<number>((size % 64) / 4).fill(seed));
  while (tail.length) state = c.blocks(state, 1, h => compress(h, tail.splice(0, 16)));
  return c.digest(state);
}

const rho = [
  0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14,
];
const iota = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

function keccak256({ size, chain, previous, final }: Part) {
  const c = new Words(64);
  const zero = c.constant(0), one = c.constant(1);
  const bytes = chain ? 32 : size;
  const last = (bytes % 136) / 8;
  const end = c.constant((1n << 63n) + (last === 16 ? 1n : 0n));
  const rotations = rho.map(n => c.rotation(n));
  const constants = iota.map(n => c.constant(n));
  const blank = Array<number>(25).fill(zero);
  const input = chain || !previous ? blank : previous.map(v => c.constant(v));
  c.pin();

  function permute(state: number[]) {
    const rotate = (v: number, i: number) => c.extract(c.mul(v, rotations[i]!));
    for (const rc of constants) {
      const columns = Array.from({ length: 5 }, (_, x) =>
        [0, 5, 10, 15, 20].map(y => state[x + y]!).reduce((a, b) => c.xor(a, b)));
      const delta = columns.map((_, x) => c.xor(columns[(x + 4) % 5]!, rotate(columns[(x + 1) % 5]!, 1)));
      const lanes = Array<number>(25);
      state.forEach((v, i) => {
        const x = i % 5, y = Math.floor(i / 5);
        const mixed = c.xor(v, delta[x]!);
        lanes[y + 5 * ((2 * x + 3 * y) % 5)] = i ? rotate(mixed, i) : mixed;
      });
      state = lanes.map((v, i) => {
        const row = i - i % 5;
        const notNext = c.sub(c.mask, lanes[row + (i + 1) % 5]!);
        return c.xor(v, c.and(notNext, lanes[row + (i + 2) % 5]!));
      });
      state[0] = c.xor(state[0]!, rc);
    }
    return state;
  }

  // The source uses 64-bit little-endian words equal to 1. Keccak's 0x01
  // delimiter occupies the next byte, and the final rate byte has bit 7 set.
  const tail = blank.map((v, i) => i === 16 ? end : i <= last ? one : v);
  let state: number[];
  if (chain) {
    // zkSecurity's stwo/sha3-chain/keccak_chain.cairo reuses the original
    // seed each iteration. Execute all permutations, returning the final digest.
    state = c.blocks(blank, size, () => permute(tail));
  } else {
    state = c.blocks(input, Math.floor(bytes / 136), s =>
      permute(s.map((v, i) => i < 17 ? c.xor(v, one) : v)));
    // Retain all 25 lanes (rate and capacity) until the final padding block.
    if (!final) return c.digest(state);
    state = c.blocks(state, 1, s =>
      permute(s.map((v, i) => tail[i] === zero ? v : c.xor(v, tail[i]!))));
  }
  if (chain && previous) {
    // Repeated-seed parts must reproduce the previous verified digest.
    previous.forEach((lane, i) => c.equals(state[i]!, c.constant(lane)));
  }
  return c.digest(state.slice(0, 4));
}

function workload(axis: HashAxis, size: number) {
  const chain = axis === 'sha2-chain' || axis === 'sha3-chain';
  const sha2 = axis === 'sha2' || axis === 'sha2-chain';
  if (!sha2 && axis !== 'sha3' && axis !== 'sha3-chain') throw Error('Unknown hash workload');
  if (!Number.isSafeInteger(size) || size < (chain ? 1 : 0) || (!chain && size % (sha2 ? 4 : 8)))
    throw Error('Invalid hash input size');
  return { chain, compile: sha2 ? sha256 : keccak256 };
}

/** Compile one Cairo Zero execution. Output is eight SHA-256 big-endian words
 * or four Keccak little-endian lanes. */
export function bookHash(axis: HashAxis, size: number) {
  const { chain, compile } = workload(axis, size);
  return compile({ size, chain, total: size, final: true });
}

/** Resume each part with the verified public output (segment 2) of the
 * preceding execution. Only the last part of a message absorbs padding. */
export function* hashParts(axis: HashAxis, n: number): Generator<ReturnType<Cairo['complete']>, void, bigint[]> {
  const { chain, compile } = workload(axis, n);
  if (n > (chain ? 32768 : 524288)) throw Error('Hash input exceeds the benchmark range');
  const limit = hashPartSize[axis];
  const sha = axis === 'sha2' || axis === 'sha2-chain';
  const words = sha ? 8 : chain ? 4 : 25;
  const bound = 1n << (sha ? 32n : 64n);
  let previous: bigint[] | undefined;
  for (let offset = 0; ; offset += limit) {
    const size = Math.min(limit, n - offset);
    const final = offset + size === n;
    const output = yield compile({ chain, size, total: n, final, previous });
    if (final) return;
    if (!Array.isArray(output) || output.length !== words) throw Error('Invalid hash state length');
    for (const word of output) {
      if (typeof word !== 'bigint' || word < 0n || word >= bound) throw Error('Invalid hash state word');
    }
    previous = output;
  }
}
