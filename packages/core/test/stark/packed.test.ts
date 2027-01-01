import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Blake2sChannel } from '../../src/channel/blake2';
import { Poseidon252Channel } from '../../src/channel/poseidon';
import { compile, type Row } from '../../src/stark/air';
import { grind, proveFri, type FriColumn } from '../../src/stark/fri';
import { drawRelations, interaction, isMultiplicityTable } from '../../src/stark/logup';
import { Domain, randomPoint, zero, plus, scale, minus, times, type Q } from '../../src/stark/math';
import { Tree } from '../../src/stark/merkle';
import { quotients } from '../../src/stark/quotients';
import {
  disableProverKernels, enableProverKernels, extendColumns, fastFold, fastQuotient, usingKernels,
} from '../../src/stark/accelerator';

test('zero-only heights and packed FRI match dense folding, including an intermediate zero', () => {
  const config = { powBits: 3, queries: 11, logBlowup: 1, logLast: 0 };
  const run = (sparse: boolean) => {
    const cols = new Map<number, FriColumn>();
    for (const l of [16, 15, 14, 13, 11]) {
      const active = l === 14 || l === 11;
      const q: Q = active ? [3, 4, 5, 6] : zero;
      const v = Array<Q>(2 ** l).fill(q);
      cols.set(l, sparse && !active ? new Uint32Array() : Uint32Array.from(v.flat()));
    }
    return proveFri(Blake2sChannel.create(), config, cols, (l) => new Domain(l));
  };
  expect(run(true)).toEqual(run(false));
});

test('packed quotient groups match independent single-row evaluations', () => {
  const d = new Domain(10),
    sources = [d.x, d.y, d.x];
  const masks = [[0, 1], [1], [0]];
  const values: Q[][] = [
    [
      [1, 2, 3, 4],
      [3, 4, 5, 6],
    ],
    [[5, 6, 7, 8]],
    [[1, 0, 2, 7]],
  ];
  const points = new Map([
    [0, randomPoint([1, 2, 3, 4])],
    [1, randomPoint([7, 1, 2, 3])],
  ]);
  const random: Q = [7, 8, 9, 10],
    row = (i: number) => sources.map((col) => col[i]!);
  const packed = new Uint32Array(4 * d.x.length);
  const plain = quotients(values, masks, points, random, d.x, d.y, row, packed, sources);
  if (plain.length) packed.set(plain.flat());
  const expected = Array.from(
    d.x,
    (_, i) =>
      quotients(values, masks, points, random, d.x.subarray(i, i + 1), d.y.subarray(i, i + 1), () =>
        row(i),
      )[0]!,
  );
  expect(packed).toEqual(Uint32Array.from(expected.flat()));
  expect(quotients(values, masks, points, random, d.x, d.y, row)).toEqual(expected);
  const single = quotients(values.slice(2), masks.slice(2), points, random, d.x, d.y, i => [d.x[i]!]);
  expect(single[0]).toEqual(quotients(values.slice(2), masks.slice(2), points, random, d.x.slice(0, 1), d.y.slice(0, 1), () => [d.x[0]!])[0]!);
});

test('sparse multiplicities preserve paired and unpaired prefix sums', () => {
  for (const batch of [1, 2] as const) {
    const make = (generic: boolean) =>
      compile({
        logSize: () => 9,
        maxConstraintLogDegreeBound: () => 10,
        lookupBatchSize: batch,
        evaluate(row: Row) {
          const i = row.preprocessed('i');
          for (let j = 0; j < 3; j++)
            row.addRelation(
              'table',
              [i.add(row.constant(j))],
              row.constant(0).sub(row.nextTraceMask()),
            );
          if (generic) row.addConstraint(row.constant(0));
        },
      });
    const a = make(false),
      b = make(true),
      el = drawRelations(Blake2sChannel.create(), [a]);
    const cols = Array.from({ length: 4 }, (_, j) =>
      Uint32Array.from({ length: 512 }, (_, i) => (j === 0 ? i : i % 37 === j ? i + 2 : 0)),
    );
    expect(isMultiplicityTable(a)).toBe(true);
    expect(isMultiplicityTable(b)).toBe(false);
    expect(interaction(a, el, cols)).toEqual(interaction(b, el, cols));
    for (const column of cols.slice(1)) column.fill(0);
    expect(interaction(a, el, cols)).toEqual(interaction(b, el, cols));
  }
});

test('bounded public tree reproduces every dense opening across partition boundaries', () => {
  const rows = new Map<number, (i: number) => number[]>([
    [9, i => [i]], [8, i => [i, 1, 2, 3]], [5, i => [i]], [2, i => [2*i]],
  ]);
  const full = new Tree(9, rows);
  const queries = new Map([[9, [0,1,17,31,112,256,511]], [6, [1,4,7,24]], [3,[0,5]]]);
  for (const keep of [0, 1, 4, 6, 9]) {
    const n = 2 ** keep, roots = new Uint8Array(n * 32);
    for (let i = 0; i < n; i += 3) Tree.fillFrontier(9, keep, rows, roots, i, Math.min(i+3, n));
    const small = Tree.fromFrontier(9, keep, rows, roots);
    const bounded = new Tree(9, rows, "blake2s", 9, { keep, allocate: n => new Uint32Array(n) });
    expect(bounded.open(queries)).toEqual(full.open(queries));
    expect(bounded.root).toEqual(full.root);
    expect(bounded.levels).toHaveLength(keep + 1);
    expect(small.root).toEqual(full.root);
    expect(small.open(queries)).toEqual(full.open(queries));
    expect(small.levels.length).toBe(keep + 1);
  }
});

test('empty nonce ranges leave both transcripts unchanged', () => {
  for (const channel of [Blake2sChannel.create(), Poseidon252Channel.create()]) {
    const expected = channel.clone();
    for (const bits of [1, 14]) expect(() => grind(channel, bits, 0)).toThrow('exhausted');
    expect(channel.draw_random_bytes()).toEqual(expected.draw_random_bytes());
  }
});

test.skipIf(!usingKernels())('SIMD splits a wide quotient at the scratch limit without restarting row indices', () => {
  const one: Q = [1, 0, 0, 0], y: Q = [0, 0, 1, 0];
  const input = new Uint32Array(32768);
  const weights = Array<Q>(1024).fill(zero);
  weights[0] = one;
  const ids = weights.map((_, i) => i);
  const row = new Uint32Array(weights.length);
  const got = fastQuotient(one, y, zero, zero, weights, ids, input, input, i => {
    row[0] = i;
    return row;
  });
  expect(got?.length).toBe(input.length);
  for (const i of [0, 16383, 16384, 32767]) expect(got![i]).toEqual([i, 0, 0, 0]);
  const small = input.subarray(0, 128);
  expect(() => fastQuotient(zero, y, zero, zero, [one], [0], small, small, () => row)).toThrow('zero denominator');
  const wasm = readFileSync(new URL('../../../../kernels/target/stwo.wasm', import.meta.url));
  disableProverKernels();
  try {
    expect(fastQuotient(one, y, zero, zero, [one], [0], small, small, () => row)).toBeUndefined();
  } finally {
    enableProverKernels(wasm);
  }
}, 30000);

test.skipIf(!usingKernels())('repeated mask offsets can exceed the packed arena after a narrow group', () => {
  const d = new Domain(15), source = Uint32Array.from({ length: d.size }, (_, i) => i + 1);
  // One column contributes once at the first point and 1,024 times at
  // the second. Its second group needs more than 128 MiB before splitting.
  const masks = [[0, ...Array<number>(1024).fill(1)]];
  const values: Q[][] = [masks[0]!.map(m => [m + 1, 2, 3, 4])];
  const points = new Map([
    [0, randomPoint([1, 2, 3, 4])],
    [1, randomPoint([7, 1, 2, 3])],
  ]);
  const random: Q = [7, 8, 9, 10], row = (i: number) => [source[i]!];
  const packed = new Uint32Array(4 * d.size);
  const result = quotients(values, masks, points, random, d.x, d.y, row, packed, [source]);
  expect(result).toHaveLength(d.size);
  for (const i of [0, 16383, 16384, 32767]) {
    const expected = quotients(values, masks, points, random,
      d.x.subarray(i, i + 1), d.y.subarray(i, i + 1), () => row(i));
    expect(result[i]).toEqual(expected[0]!);
  }
}, 30000);

test('large zero transforms preserve shape and a final nonzero coefficient survives', () => {
  const d = new Domain(14);
  const input = new Uint32Array(16384);
  expect(d.transform(input.subarray(0, 8192), false)).toEqual(input);
  expect(d.transform(input, true)).toEqual(input);
  input[16383] = 1;
  expect(d.transform(d.transform(input, false), true)).toEqual(input);
});

test.skipIf(!usingKernels())('fused extension matches separate transforms across zero and dense columns', () => {
  const from = new Domain(16), to = new Domain(17);
  const sparse = new Uint32Array(65536);
  for (const i of [0, 1023, 1024, 32767, 65535]) sparse[i] = i + 1;
  const columns = [from.x, new Uint32Array(65536), from.y, sparse];
  const coefficients = columns.map(col => from.transform(col, true));
  const evals = coefficients.map(col => to.transform(col, false));
  expect(extendColumns({ columns, from, to })).toEqual({ coefficients, evals });
  // An independent forward pass exercises every subtree of the reconstruction.
  expect(from.transform(coefficients[3]!, false)).toEqual(sparse);
});

test.skipIf(!usingKernels())('a cold arena survives lazy inversion of borrowed twiddles', () => {
  const tower = new Domain(20), from = new Domain(16, tower), to = new Domain(17, tower);
  const columns = [from.x, from.y, from.y, from.x];
  // Recreate the worker after constructing its domains. Inverting the
  // tower now requires more arena space than the extension itself.
  enableProverKernels(readFileSync(new URL('../../../../kernels/target/stwo.wasm', import.meta.url)));
  const packed = extendColumns({ columns, from, to })!;
  expect(from.transform(packed.coefficients[0]!, false)).toEqual(from.x);
  expect(to.transform(packed.coefficients[1]!, false)).toEqual(packed.evals[1]!);
});

test.skipIf(!usingKernels())('packed folds agree with scalar QM31 at carry boundaries', () => {
  const p = 0x7fffffff;
  const q = (i: number): Q => [p - 1, (i & 1) * (p - 1), p - 1 - i, i];
  const pairs = Array.from({ length: 64 }, (_, i) => [q(i), q(63-i)] as const);
  const line = Uint32Array.from(pairs.flat(2));
  const x = Uint32Array.from(pairs, (_, i) => p - 1 - i);
  for (const alpha of [zero, q(0), q(63), [p - 1, p - 1, p - 1, p - 1] as Q]) {
    const expected = pairs.flatMap(([a,b], i) => plus(plus(a,b), times(scale(minus(a,b), x[i]!), alpha)));
    expect(fastFold(line, undefined, x, undefined, alpha, times(alpha, alpha)))
      .toEqual(Uint32Array.from(expected));
  }
});
