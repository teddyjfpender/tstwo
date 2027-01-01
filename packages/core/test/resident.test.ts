import { rejects } from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { createLanes } from '../src/stark/lanes';
import { compute } from '../src/stark/tiles';
import { Tree } from '../src/stark/merkle';
import { Domain, type Q } from '../src/stark/math';
import { fastGrind, usingKernels } from '../src/stark/accelerator';
import { blake2s } from '../src/vcs/digests';

test('reject invalid pools before worker startup', async () => {
  for (const n of [0, 1, 3, 9])
    await rejects(createLanes(new Uint8Array(), 'unused', n), /lanes/);
});

test('fold tiles keep the same tree and line across tile boundaries', async () => {
  const n = 65536,
    line = Uint32Array.from({ length: 8 * n }, (_, i) => i);
  const x = Uint32Array.from({ length: n }, (_, i) => i + 1);
  const alpha: Q = [1, 0, 0, 0],
    out = new Uint32Array(n * 4),
    frontier = new Uint8Array(n / 2);
  const rows = (values: Uint32Array, log: number) =>
    new Map([[log, (i: number) => values.subarray(i * 4, i * 4 + 4)]]);
  let tiles = 0;
  const empty = new Uint32Array();
  await compute(
    {
      kind: 'fold',
      line,
      n,
      x,
      y: empty,
      circle: empty,
      out,
      alpha,
      alpha2: alpha,
      frontier,
      hasCircle: false,
    },
    2 ** 24,
    true,
    async (kind, dst, input, passes) => {
      expect(kind).toBe(4);
      const size = passes[0]![0];
      expect(input[8]).toBe(tiles * 8 * size);
      expect(input.length).toBe(8 + 9 * size);
      expect(input[8 + 8 * size]).toBe(tiles * size + 1);
      const values = input.slice(8, 8 + 4 * size);
      dst.set(values);
      const log = Math.log2(size);
      const tree = new Tree(log, rows(values, log));
      dst.set(new Uint32Array(tree.levels[log - 6]!.buffer), size * 4);
      tiles++;
    },
  );
  expect(tiles).toBe(4);
  const full = new Tree(16, rows(out, 16));
  const reduced = Tree.fromFrontier(16, 10, rows(out, 16), frontier);
  const positions = new Map([[16, [0, 16383, 16384, 65535]]]);
  expect(reduced.root).toEqual(full.root);
  expect(reduced.open(positions)).toEqual(full.open(positions));
}, 30000);

test('SIMD interpolation preserves full and zero-extended prefixes', () => {
  for (const log of [7, 13, 16]) {
    const d = new Domain(log);
    for (const k of [0, 1, 4]) {
      const a = Uint32Array.from(
        { length: 2 ** (log - k) },
        (_, i) => (Math.imul(i, 1597334677) >>> 0) % 2147483647,
      );
      const roundtrip = d.transform(d.transform(a, false), true);
      expect(roundtrip.subarray(0, a.length)).toEqual(a);
      expect(roundtrip.subarray(a.length).every((v) => v === 0)).toBe(true);
    }
  }
});
test('SIMD nonce scan returns first candidate in canonical order', () => {
  if (!usingKernels()) return;
  const bytes = new Uint8Array(40);
  const view = new DataView(bytes.buffer);
  const nonce = fastGrind(bytes.slice(0, 32), 14)!;
  for (let i = 0n; i <= nonce; i++) {
    view.setBigUint64(32, i, true);
    const hash = blake2s(bytes);
    expect((hash[0]! | (hash[1]! & 63)) === 0).toBe(i === nonce);
  }
}, 30000);

test('scan packs the four limbs once and keeps carries outside the output', async () => {
  const n = 65536;
  const cols = Array.from({ length: 4 }, (_, h) => new Uint32Array(n).fill(h + 1));
  const job = {
    kind: 'scan' as const,
    n,
    cols,
    out: [] as Uint32Array[],
    shift: [4, 3, 2, 1] as Q,
  };
  const submit = async (
    _: number,
    output: Uint32Array,
    input: Uint32Array,
    passes: number[][],
    count: number,
    arena?: number,
  ) => {
    expect(Array.from(input.slice(0, 4))).toEqual(job.shift);
    expect(passes).toEqual([
      [512, n, 16, 0],
      [1, n, 16, 1],
      [n, n, 16, 2],
    ]);
    expect(count).toBe(1);
    expect(arena).toBe(16 * (n + 512));
    output.set(input.subarray(4));
  };
  expect(await compute(job, 4 * n, true, submit)).toBe(false);
  expect(await compute(job, 4 * n, false, submit)).toBe(false);
  expect(job.out).toHaveLength(0);
  expect(await compute(job, 8 * n, false, submit)).toBe(true);
  expect(job.out).toEqual(cols);
});
