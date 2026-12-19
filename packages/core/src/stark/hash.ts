import { fastLevel } from './accelerator';
// BLAKE2s-256 over the word-aligned messages used by the prover.
// Verification uses noble separately for the authentication paths.
import { IV, SIGMA } from '../vcs/blake2s_ref';
const schedule = Uint8Array.from(SIGMA.flat());
const [a, b, c, d, e, f, g, h] = IV as [number, number, number, number, number, number, number, number];
const initial = a ^ 0x01010020; // fanout 1, depth 1, digest length 32

const start = new Int32Array([initial, b, c, d, e, f, g, h]);
export class Block {
  private state = start.slice();
  words = new Uint32Array(16);
  hash(length: number, out: Uint8Array) {
    this.write(length, new DataView(out.buffer, out.byteOffset, 32), 0);
  }
  // One full ten-round BLAKE2s compression. Keep the 16 working words
  // in local registers. Unroll the column and diagonal steps within a
  // round to avoid dynamic state indexing and per-node allocations.
  write(length: number, view: DataView, offset: number, last = true) {
    const state = this.state;
    const src = length <= 64 ? start : state;
    const m = this.words;
    let v0 = src[0]!,
      v1 = src[1]!,
      v2 = src[2]!,
      v3 = src[3]!,
      v4 = src[4]!,
      v5 = src[5]!,
      v6 = src[6]!,
      v7 = src[7]!;
    let v8 = a | 0,
      v9 = b | 0,
      v10 = c | 0,
      v11 = d | 0,
      v12 = e ^ length,
      v13 = f | 0,
      v14 = last ? ~g : g | 0,
      v15 = h | 0;
    for (let r = 0; r < 160; r += 16) {
      v0 = (v0 + v4 + m[schedule[r + 0]!]!) | 0;
      v12 ^= v0;
      v12 = (v12 >>> 16) | (v12 << 16);
      v8 = (v8 + v12) | 0;
      v4 ^= v8;
      v4 = (v4 >>> 12) | (v4 << 20);
      v0 = (v0 + v4 + m[schedule[r + 1]!]!) | 0;
      v12 ^= v0;
      v12 = (v12 >>> 8) | (v12 << 24);
      v8 = (v8 + v12) | 0;
      v4 ^= v8;
      v4 = (v4 >>> 7) | (v4 << 25);
      v1 = (v1 + v5 + m[schedule[r + 2]!]!) | 0;
      v13 ^= v1;
      v13 = (v13 >>> 16) | (v13 << 16);
      v9 = (v9 + v13) | 0;
      v5 ^= v9;
      v5 = (v5 >>> 12) | (v5 << 20);
      v1 = (v1 + v5 + m[schedule[r + 3]!]!) | 0;
      v13 ^= v1;
      v13 = (v13 >>> 8) | (v13 << 24);
      v9 = (v9 + v13) | 0;
      v5 ^= v9;
      v5 = (v5 >>> 7) | (v5 << 25);
      v2 = (v2 + v6 + m[schedule[r + 4]!]!) | 0;
      v14 ^= v2;
      v14 = (v14 >>> 16) | (v14 << 16);
      v10 = (v10 + v14) | 0;
      v6 ^= v10;
      v6 = (v6 >>> 12) | (v6 << 20);
      v2 = (v2 + v6 + m[schedule[r + 5]!]!) | 0;
      v14 ^= v2;
      v14 = (v14 >>> 8) | (v14 << 24);
      v10 = (v10 + v14) | 0;
      v6 ^= v10;
      v6 = (v6 >>> 7) | (v6 << 25);
      v3 = (v3 + v7 + m[schedule[r + 6]!]!) | 0;
      v15 ^= v3;
      v15 = (v15 >>> 16) | (v15 << 16);
      v11 = (v11 + v15) | 0;
      v7 ^= v11;
      v7 = (v7 >>> 12) | (v7 << 20);
      v3 = (v3 + v7 + m[schedule[r + 7]!]!) | 0;
      v15 ^= v3;
      v15 = (v15 >>> 8) | (v15 << 24);
      v11 = (v11 + v15) | 0;
      v7 ^= v11;
      v7 = (v7 >>> 7) | (v7 << 25);
      // Diagonals
      v0 = (v0 + v5 + m[schedule[r + 8]!]!) | 0;
      v15 ^= v0;
      v15 = (v15 >>> 16) | (v15 << 16);
      v10 = (v10 + v15) | 0;
      v5 ^= v10;
      v5 = (v5 >>> 12) | (v5 << 20);
      v0 = (v0 + v5 + m[schedule[r + 9]!]!) | 0;
      v15 ^= v0;
      v15 = (v15 >>> 8) | (v15 << 24);
      v10 = (v10 + v15) | 0;
      v5 ^= v10;
      v5 = (v5 >>> 7) | (v5 << 25);
      v1 = (v1 + v6 + m[schedule[r + 10]!]!) | 0;
      v12 ^= v1;
      v12 = (v12 >>> 16) | (v12 << 16);
      v11 = (v11 + v12) | 0;
      v6 ^= v11;
      v6 = (v6 >>> 12) | (v6 << 20);
      v1 = (v1 + v6 + m[schedule[r + 11]!]!) | 0;
      v12 ^= v1;
      v12 = (v12 >>> 8) | (v12 << 24);
      v11 = (v11 + v12) | 0;
      v6 ^= v11;
      v6 = (v6 >>> 7) | (v6 << 25);
      v2 = (v2 + v7 + m[schedule[r + 12]!]!) | 0;
      v13 ^= v2;
      v13 = (v13 >>> 16) | (v13 << 16);
      v8 = (v8 + v13) | 0;
      v7 ^= v8;
      v7 = (v7 >>> 12) | (v7 << 20);
      v2 = (v2 + v7 + m[schedule[r + 13]!]!) | 0;
      v13 ^= v2;
      v13 = (v13 >>> 8) | (v13 << 24);
      v8 = (v8 + v13) | 0;
      v7 ^= v8;
      v7 = (v7 >>> 7) | (v7 << 25);
      v3 = (v3 + v4 + m[schedule[r + 14]!]!) | 0;
      v14 ^= v3;
      v14 = (v14 >>> 16) | (v14 << 16);
      v9 = (v9 + v14) | 0;
      v4 ^= v9;
      v4 = (v4 >>> 12) | (v4 << 20);
      v3 = (v3 + v4 + m[schedule[r + 15]!]!) | 0;
      v14 ^= v3;
      v14 = (v14 >>> 8) | (v14 << 24);
      v9 = (v9 + v14) | 0;
      v4 ^= v9;
      v4 = (v4 >>> 7) | (v4 << 25);
    }
    state[0] = src[0]! ^ v0 ^ v8;
    state[1] = src[1]! ^ v1 ^ v9;
    state[2] = src[2]! ^ v2 ^ v10;
    state[3] = src[3]! ^ v3 ^ v11;
    state[4] = src[4]! ^ v4 ^ v12;
    state[5] = src[5]! ^ v5 ^ v13;
    state[6] = src[6]! ^ v6 ^ v14;
    state[7] = src[7]! ^ v7 ^ v15;
    if (last) for (let i = 0; i < 8; i++) view.setUint32(offset + 4 * i, state[i]!, true);
  }
}

// The level is contiguous, with one digest per row. Only materialize
// individual hashes for authentication paths.
export function hashLevel(
  n: number,
  children: Uint8Array | undefined,
  row?: (i: number) => ArrayLike<number>,
) {
  const fast = fastLevel(n, row?.(0).length ?? 0, children, row);
  if (fast) return fast;
  const out = new Uint8Array(n * 32);
  const block = new Block(),
    dst = new DataView(out.buffer);
  const view = children && new DataView(children.buffer, children.byteOffset);
  const width = row?.(0).length ?? 0;
  const length = width * 4 + (children ? 64 : 0);
  for (let i = 0; i < n; i++) {
    const r = row?.(i);
    let consumed = 0;
    if (view) {
      for (let j = 0; j < 16; j++) block.words[j] = view.getUint32(64 * i + 4 * j, true);
      block.write(64, dst, 32 * i, width === 0);
      consumed = 64;
    }
    if (r) {
      for (let k = 0; k < width; k += 16) {
        const count = Math.min(16, width - k);
        for (let j = 0; j < count; j++) block.words[j] = r[k + j]!;
        if (count < 16) block.words.fill(0, count);
        consumed += 4 * count;
        block.write(consumed, dst, 32 * i, consumed === length);
      }
    }
    if (length === 0) block.write(0, dst, 32 * i);
  }
  return out;
}
