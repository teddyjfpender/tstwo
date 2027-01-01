import { Tree, type Rows } from '../../src/stark/merkle';
import { test, expect } from 'bun:test';
import { mulM31, P } from '../../src/fields/m31';
import { columnLeaves, fastBatchInverse, fastLevel, hashPacked, usingKernels } from '../../src/stark/accelerator';
import { batchInverse } from '../../src/stark/math';
import { blake2s } from '../../src/vcs/digests';

const kernels = test.skipIf(!usingKernels());

test('packed Merkle workers reject incomplete batches before using the shared arena', () => {
  const input = new Uint8Array(64), output = new Uint8Array(128);
  for (const [rows, width] of [[4, 0], [0, 4], [3, 4], [8, 1], [4, 5], [4, 1.5]] as const)
    expect(() => hashPacked(rows, width, input, output)).toThrow('invalid packed hash batch');
});

kernels('packed reciprocals handle partial tiles, rejection and subsequent reuse', () => {
  const input = Uint32Array.from({ length: 2 * 4096 + 20 }, (_, i) => P - 1 - i);
  const expected = input.slice();
  const output = fastBatchInverse(input)!;
  expect(output.every((v, i) => mulM31(v, input[i]!) === 1)).toBe(true);
  expect(input).toEqual(expected);
  for (let vectors = 1; vectors <= 4; vectors++) {
    const tail = input.subarray(0, 4096 + vectors * 4);
    expect(fastBatchInverse(tail)).toEqual(output.subarray(0, tail.length));
  }
  for (const i of [0, 4095, 4096, 8193, input.length - 1]) {
    input[i] = 0;
    expect(() => batchInverse(input)).toThrow('0 has no inverse');
    input[i] = expected[i]!;
  }
  expect(batchInverse(input)).toEqual(output);
  const odd = input.subarray(1);
  expect(fastBatchInverse(odd)).toBeUndefined();
  expect(batchInverse(odd)).toEqual(output.subarray(1));
});

kernels('mixed-height nodes hash their own child pair before the column values', () => {
  const n = 4096;
  const children = Uint8Array.from({ length: 64 * n }, (_, i) => (i >>> 6) + (i >>> 14) + 7 * i);
  for (const width of [1, 2, 3, 4, 5, 6, 7, 8, 10, 16, 32, 40, 54, 57, 64, 77, 128]) {
    const cols = Array.from({ length: width }, (_, j) =>
      Uint32Array.from({ length: n }, (_, i) => j * n + i));
    const leaves = columnLeaves(n, cols)!;
    const result = columnLeaves(n, cols, children)!;
    for (const i of [0, 127, 128, 2047, 2048, 4095]) {
      const pair = children.subarray(64 * i, 64 * (i + 1));
      const values = new Uint8Array(Uint32Array.from(cols.map(c => c[i]!)).buffer);
      expect(leaves.subarray(32 * i, 32 * (i + 1))).toEqual(blake2s(values));
      expect(result.subarray(32 * i, 32 * (i + 1))).toEqual(blake2s(Uint8Array.of(...pair, ...values)));
    }
    if (width === 4) {
      const limbs = Uint32Array.from({ length: n * 4 }, (_, i) => cols[i % 4]![i >>> 2]!);
      expect(columnLeaves(n, [limbs], children)).toEqual(result);
    }
  }
  const col = new Uint32Array(n);
  expect(columnLeaves(n, [col, col, col.subarray(1)], children)).toBeUndefined();
  expect(columnLeaves(n, [col], children.subarray(1))).toBeUndefined();
});

kernels('streamed trees match retained levels and every mixed-height opening', () => {
  for (const sparse of [false, true]) {
    const dense = 17, log = sparse ? dense + 2 : dense;
    const rows: Rows = new Map();
    rows.columns = new Map();
    for (let l = dense + 1; l <= log; l++) rows.set(l, () => [0, 0, 0, 0]);
    for (const [l, width] of [[dense, 4], [16, 1], [14, 8], [13, 2], [11, 4]] as const) {
      const columns = Array.from({ length: width }, (_, j) =>
        Uint32Array.from({ length: 2 ** l }, (_, i) => l * 50007 + j * 31 + i));
      rows.set(l, i => columns.map(c => c[i]!));
      if (l === dense && sparse) {
        const limbs = Uint32Array.from({ length: 4 << l }, (_, i) => columns[i % 4]![i >>> 2]!);
        rows.columns.set(l, [limbs]);
      } else rows.columns.set(l, columns);
    }
    const expected = new Tree(log, new Map(rows), 'blake2s', dense);
    const tree = Tree.commit(log, rows, 'blake2s', dense);
    expect(tree.levels[dense]).toBeUndefined();
    expect(tree.levels[13]).toEqual(expected.levels[13]!);
    expect(tree.root).toEqual(expected.root);
    const single = new Map([[log, [1]]]);
    expect(tree.open(single)).toEqual(expected.open(single));
    if (!sparse) {
      const roots = new Uint8Array(32 << 13);
      Tree.fillFrontier(log, 13, rows, roots);
      expect(roots).toEqual(expected.levels[13]!.slice());
    }
    const positions = new Map([
      [log, [0, 1, 15, 17, 127, 128, 32767, 32768, 65535, 65536, 2 ** log - 1]],
      [16, [0, 42, 1024, 16383, 16384]],
      [14, [72, 79, 8000]],
    ]);
    expect(tree.open(positions)).toEqual(expected.open(positions));
  }
});

kernels('a callback inside the SIMD frontier still participates in every opening', () => {
  const log = 17;
  const values = Uint32Array.from({ length: 4 << log }, (_, i) => Math.imul(123457, i) >>> 1);
  const rows: Rows = new Map([
    [log, (i: number) => values.subarray(4 * i, 4 * i + 4)],
    [log - 3, (i: number) => Uint32Array.of(i, i + 1, 0, 0)],
  ]);
  rows.columns = new Map([[log, [values]]]);
  const full = new Tree(log, rows);
  const packed = Tree.commit(log, rows);
  expect(packed.levels[log]).toBeUndefined();
  expect(packed.levels[log - 1]).toBeUndefined();
  expect(packed.levels[log - 2]).toEqual(full.levels[log - 2]!);
  expect(packed.root).toEqual(full.root);
  const positions = new Map([[log, [0, 23, 65535, (1 << log) - 1]], [log - 3, [0, 7, 1000]]]);
  expect(packed.open(positions)).toEqual(full.open(positions));
});

kernels('variable-width SIMD rows stop at their own partial or exact block boundary', () => {
  for (const width of [2, 3, 6, 7, 15, 19, 22, 23, 33, 56, 64, 70, 127, 264]) {
    const words = Uint32Array.from({ length: 12 * width }, (_, i) => Math.imul(i, 0x9e3779b9));
    const row = (i: number) => words.subarray(i * width, (i + 1) * width);
    const leaves = fastLevel(12, width, undefined, row)!;
    for (let i = 0; i < 12; i++)
      expect(leaves.subarray(i * 32, (i + 1) * 32)).toEqual(blake2s(new Uint8Array(row(i).slice().buffer)));
  }
});
