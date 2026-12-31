import { createCairoProver } from './browser';
import { Tree } from '../core/src/stark/merkle';
import { frontierBytes, loadPages, pageBytes, publicRows } from './public';
import { test, expect } from 'bun:test';
import { Blake2sChannel } from '../core/src/channel/blake2';
import { compile, type Row } from '../core/src/stark/air';
import { grind, proveFri, type FriColumn } from '../core/src/stark/fri';
import { drawRelations, interaction, isMultiplicityTable } from '../core/src/stark/logup';
import { Domain, randomPoint, sample, zero, plus, scale, minus, times, type Q } from '../core/src/stark/math';
import { quotients } from '../core/src/stark/quotients';
import { readFileSync } from 'node:fs';
import { blockSampler, disableProverKernels, enableProverKernels, extendColumns, fastFold, fastQuotient, usingKernels } from '../core/src/stark/accelerator';
import { hashLevel } from '../core/src/stark/hash';
import { parallelHashing } from './parallel';
import { Poseidon252Channel } from '../core/src/channel/poseidon';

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

test.skipIf(!usingKernels())(
  'shared Merkle slots preserve row order across reuse and partial batches',
  async () => {
    const n = 262144 + 12;
    const children = Uint8Array.from({ length: 64 * n }, (_, i) => (i >>> 10) ^ i);
    const row = (i: number) => [i, i + 1, 7, i >>> 8];
    const publicRow = new Uint32Array(57);
    const wide = (i: number) => {
      publicRow[0] = i;
      publicRow[56] = i * 17;
      return publicRow;
    };
    const levels = () => [
      hashLevel(n, undefined, row),
      hashLevel(n, children),
      hashLevel(n, children, row),
      hashLevel(n, children, wide),
    ];
    const expected = levels();
    const stop = await parallelHashing(
      readFileSync(new URL('../../kernels/target/stwo.wasm', import.meta.url)),
      4,
    );
    try {
      expect(levels().every((v, i) => Buffer.from(v.buffer).equals(expected[i]!))).toBe(true);
    } finally {
      await stop();
    }
  },
  60000,
);
test.skipIf(!usingKernels())('packed low basis evaluation handles maximum M31 products', () => {
  const p = 0x7fffffff;
  const low = Array.from({ length: 16384 }, (_, i): Q => [p - 1, i, p - 1 - i, i % 2]);
  const run = blockSampler(low)!;
  for (const m of [0, 1, 173]) {
    const poly = Uint32Array.from({ length: low.length }, (_, i) => p - 1 - m * i);
    expect(run(poly)).toEqual(sample(poly, low));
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
  disableProverKernels();
  try {
    expect(fastQuotient(one, y, zero, zero, [one], [0], small, small, () => row)).toBeUndefined();
  } finally { enableProverKernels(readFileSync(new URL('../../kernels/target/stwo.wasm', import.meta.url))); }
}, 30000);

test('large zero transforms preserve shape and a final nonzero coefficient survives', () => {
  const d = new Domain(14);
  const input = new Uint32Array(16384);
  expect(d.transform(input.subarray(0, 8192), false)).toEqual(input);
  expect(d.transform(input, true)).toEqual(input);
  input[16383] = 1;
  expect(d.transform(d.transform(input, false), true)).toEqual(input);
});

const message = (e: Error) => e.message;

test('paged openings authenticate the requested subtree once per distinct index', async () => {
  const roots = new Uint8Array(frontierBytes);
  const ext = [25, 24, 23, 22].map(log => new Uint32Array(2 ** log));
  const rows = publicRows(ext);
  ext[0]![256] = 7;
  Tree.fillFrontier(25, 17, rows, roots, 1, 2);
  const p = { ext, tree: Tree.fromFrontier(25, 17, rows, roots) };
  ext[0]![256] = 0;
  const page = new Uint8Array(pageBytes);
  page[0] = 7;
  let reads = 0;
  const open = () => loadPages(p, (offset, length) => {
    expect([offset, length]).toEqual([frontierBytes + pageBytes, pageBytes]);
    reads++;
    return Promise.resolve(page);
  }, [256, 511], 25);
  await open();
  expect(reads).toBe(1);
  expect(ext[0]![256]).toBe(7);
  page[1] = 1;
  expect(await open().catch(message)).toBe('incorrect public page');
  expect(await loadPages(p, () => Promise.resolve(page.subarray(1)), [0], 25).catch(message))
    .toBe('invalid public page length');
});

test('public index reads exclude concurrent proofs and recover after failure', async () => {
  const readPublic = () => Promise.resolve(new Uint8Array());
  expect(await createCairoProver(true, { readPublic }).catch(message)).toBe('incompatible public data options');
  const prover = await createCairoProver(false, { readPublic });
  const prove = () => prover.prove(new Uint8Array()).catch(message);
  const first = prove();
  const second = prove();
  expect(() => prover.close()).toThrow('busy');
  expect(await second).toBe('prover busy');
  expect(await first).toBe('invalid public index');
  expect(await prove()).toBe('invalid public index');
  prover.close();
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
