import { Tree, type Rows } from '../src/stark/merkle';
import { columnFrontier } from '../src/stark/packed-merkle';
import { compile } from '../src/stark/air';
import { Domain, batchInverse, one, zero, type Q } from '../src/stark/math';
import { fastTable, packedScan } from '../src/stark/packed-air';
import {
  blockSampler, columnLeaves, disableProverKernels, enableParallelKernels, fastFold, fastLevel, fastQuotient,
} from '../src/stark/accelerator';
import { existsSync, readFileSync } from 'node:fs';
import { rejects } from 'node:assert/strict';
import { test, expect } from 'bun:test';
import { createLanes, type serveLane } from '../src/stark/lanes';
import { blake2s } from '../src/vcs/digests';

const wasm = new URL('../../../kernels/target/threads.wasm', import.meta.url);
type Start = Parameters<typeof serveLane>[0];

// Exercise the coordinator's real tile sizes while keeping the expected
// values independent of the kernels and the order of worker completion.
function checkParallelArithmetic() {
  const domain = new Domain(18), coefficients = new Uint32Array(1 << 17);
  coefficients[0] = 17;
  const values = domain.transform(coefficients, false);
  expect(values.every(x => x === 17)).toBe(true);
  expect(domain.transform(values, true).subarray(0, coefficients.length)).toEqual(coefficients);

  // Both workers have a partial last block of three SIMD vectors.
  // A zero in either block must reach the coordinator before publication.
  const denominators = new Uint32Array(65536 + 24).fill(1);
  for (const i of [denominators.length / 2 - 1, denominators.length - 1]) {
    denominators[i] = 0;
    expect(() => batchInverse(denominators)).toThrow('0 has no inverse');
    denominators[i] = 1;
  }
  expect(batchInverse(denominators)).toEqual(denominators);

  const n = 16384;
  const low = Array<Q>(n).fill([1, 2, 3, 4]);
  const poly = Uint32Array.from({ length: 8 * n }, (_, i) => 1 + Math.floor(i / n));
  const blocks = new Uint32Array(32);
  expect(blockSampler(low)!(poly, blocks)).toBe(true);
  expect(blocks).toEqual(Uint32Array.from(blocks, (_, i) => n * (1 + (i >> 2)) * (1 + i % 4)));

  const cols = Array.from({ length: 4 }, (_, i) => new Uint32Array(n).fill(i + 1));
  expect(packedScan(14, cols)).toEqual([n, 2 * n, 3 * n, 4 * n]);
  for (const col of cols) expect(col.every(x => x === 0)).toBe(true);

  const xs = cols[0]!, ys = cols[1]!, src = Uint32Array.from(xs, (_, i) => i + 1);
  const out = new Uint32Array(4 * n);
  // At this sample point a denominator is one for x=0 and zero for x=1.
  // Reject a failed coordinator or worker without publishing partial output.
  for (const sources of [[src], undefined]) {
    const evaluate = () => fastQuotient(one, [0, 0, 1, 0], zero, zero, [one], [0], xs, ys,
      i => [src[i]!], out, undefined, sources);
    out.fill(7);
    for (const i of [3, n - 1]) {
      xs[i] = 1;
      expect(evaluate).toThrow('zero denominator');
      expect(out.every(x => x === 7)).toBe(true);
      xs[i] = 0;
    }
    expect(evaluate()).toEqual([]);
    expect(out.every((x, i) => x === (i % 4 ? 0 : 1 + (i >> 2)))).toBe(true);
  }

  const line = Uint32Array.from({ length: 8 * n }, (_, i) => i);
  expect(fastFold(line, undefined, xs, undefined, zero, zero, out)).toBe(out);
  expect(out.every((x, i) => x === 16 * (i >> 2) + 2 * (i % 4) + 4)).toBe(true);
}

// Share a prepared lookup matrix across lanes and both padded cosets.
function checkParallelTable() {
  const p = compile({
    logSize: () => 13,
    maxConstraintLogDegreeBound: () => 14,
    evaluate(row) {
      const x = row.preprocessed('x');
      for (let k = 0; k < 8; k++)
        row.addRelation('r', [x.add(row.constant(k))], row.constant(0).sub(row.nextTraceMask()));
    },
  });
  const n = 2 ** p.comp;
  const out = Array.from({ length: 4 }, () => new Uint32Array(n));
  const columns = [Uint32Array.from({ length: n }, (_, i) => i + 1)];
  const coefficients: Q[][] = [];
  for (let k = 0; k < 8; k++) {
    columns.push(new Uint32Array(n).fill(k + 1));
    coefficients.push([[k, 0, 0, 0], one]);
  }
  const extra = Array.from({ length: 16 }, () => new Uint32Array(n));
  const scale = (i: number) => i < n / 2 ? 1 : 3;
  expect(fastTable(p, columns, extra, Array<Q>(4).fill(one), 0, out, zero, coefficients, scale)).toBe(true);
  // With zero running sums, each multiplicity multiplies its partner's denominator.
  expect(out[0]!.every((v, i) => {
    let sum = 0;
    for (let k = 0; k < 8; k++) sum += (k + 1) * (i + 1 + (k ^ 1));
    return v === scale(i) * sum;
  })).toBe(true);
  for (const limb of out.slice(1)) expect(limb.every(x => x === 0)).toBe(true);
}

// Deliver one worker command at each coordinator wait. The real shared WASM
// instance, atomic counters and message handler run under a deterministic clock.
test.skipIf(!existsSync(wasm))(
  'lane model partitions work, retires failed pools and releases each worker once',
  async () => {
    const bytes = readFileSync(wasm);
    const undo: (() => void)[] = [];
    function replace(obj: object, key: string, value: unknown) {
      const original = Object.getOwnPropertyDescriptor(obj, key);
      undo.push(() =>
        original ? Object.defineProperty(obj, key, original) : Reflect.deleteProperty(obj, key),
      );
      Object.defineProperty(obj, key, { value, configurable: true });
    }
    const port = { onmessage: (_event: { data: Start }) => {} };
    let mode = 'ok',
      closed = 0,
      start: Start;
    const suspend = Error('parked');
    try {
      replace(globalThis, 'self', port);
      replace(globalThis, 'postMessage', () => {});
      await import('../src/stark/lane-worker');
      replace(
        globalThis,
        'Worker',
        class {
          onmessage!: () => void;
          onerror!: () => void;
          postMessage(message: Start) {
            start = message;
            if (mode === 'startup') this.onerror();
            else if (mode !== 'silent') this.onmessage();
          }
          terminate() {
            closed++;
          }
        },
      );
      replace(Atomics, 'wait', (c: Int32Array, index: number, previous: number) => {
        if (!index) {
          if (previous) throw suspend;
          return 'not-equal';
        }
        if (mode === 'stall') return 'timed-out';
        expect(c[1]).toBe(1);
        if (mode === 'error') c[2] = -1;
        expect(() => port.onmessage({ data: start })).toThrow(suspend);
        expect(c[1]).toBe(0);
        return 'ok';
      });
      for (const count of [1, 3, 16]) await rejects(createLanes(bytes, 'worker', count), /expected/);
      const standalone = readFileSync(new URL('./stwo.wasm', wasm));
      await rejects(enableParallelKernels(standalone, 'worker', 2), /shared threads.wasm/);
      // A half-length input crosses the split between shared and local stages.
      const domain = new Domain(16);
      const input = Uint32Array.from({ length: 32768 }, (_, i) => i * 19 + 7);
      const expected = domain.transform(input, false);
      await enableParallelKernels(bytes, 'worker', 2);
      try {
        // All stages beyond the lane span still have a single owner.
        expect(new Domain(16).forward).toEqual(domain.forward);
        const actual = domain.transform(input, false);
        expect(actual).toEqual(expected);
        const padded = new Uint32Array(65536);
        padded.set(input);
        expect(domain.transform(actual, true)).toEqual(padded);
        checkParallelArithmetic();
        checkParallelTable();
        // Distinct affine columns expose swapped lane, row and block offsets.
        for (const width of [16, 18, 22, 26, 32]) {
          const cols = Array.from({ length: width }, (_, j) =>
            Uint32Array.from({ length: 16384 }, (_, i) => i + j * 16384));
          const leaves = width === 16 || width === 32
            ? columnLeaves(16384, cols)!
            : fastLevel(16384, width, undefined, i => cols.map(c => c[i]!))!;
          for (const i of [0, 8191, 8192, 16383]) {
            const row = Uint32Array.from(cols.map(col => col[i]!));
            expect(leaves.slice(i * 32, (i + 1) * 32)).toEqual(blake2s(new Uint8Array(row.buffer)));
          }
        }
        // A worker must never overwrite an intermediate digest that a
        // different lane has yet to consume at a higher level.
        const rows: Rows = new Map();
        rows.columns = new Map();
        for (const [log, width] of [[14, 16], [13, 2], [12, 5], [10, 1]] as const) {
          const cols = Array.from({ length: width }, (_, j) =>
            Uint32Array.from({ length: 2 ** log }, (_, i) => j * 37 + i + 19 * log));
          rows.columns.set(log, cols);
          rows.set(log, i => cols.map(col => col[i]!));
        }
        const expectedRoots = new Tree(14, new Map(rows)).levels[10]!;
        expect(columnFrontier(14, 10, rows)).toEqual(expectedRoots.slice());
        const child = Uint8Array.from({length: 32}, (_, j) => 7 * j);
        const packed = Uint32Array.from({ length: 65536 }, (_, i) => i * 31);
        const parents = columnLeaves(16384, [packed], child)!;
        for (const i of [0, 8191, 8192, 16383]) {
          const limbs = new Uint8Array(packed.buffer, i * 16, 16);
          expect(parents.slice(i * 32, (i + 1) * 32)).toEqual(blake2s(Uint8Array.of(...child, ...child, ...limbs)));
        }
        const hashes = fastLevel(16384, 1, undefined, i => [input[i]!])!;
        for (const i of [0, 8191, 8192, 16383])
          expect(hashes.slice(32 * i, 32 * i + 32)).toEqual(blake2s(new Uint8Array(input.slice(i, i + 1).buffer)));
      } finally { disableProverKernels(); }
      for (const outcome of ['ok', 'error', 'stall']) {
        mode = outcome;
        const pool = await createLanes(bytes, 'worker', 2);
        const send = (n: number) => pool.dispatch('hash1', n, 65536, 65792, 1);
        for (const n of [0, -8, 4, 7, NaN]) expect(() => send(n)).toThrow('invalid');
        expect(() => pool.dispatch('hash1', 8, ...Array<number>(26).fill(0))).toThrow('invalid');
        if (mode === 'ok') {
          pool.dispatch('grindRange', 8, 65536, 0, 0, 0);
          expect([...new Uint32Array(start!.memory.buffer, 65568, 2)]).toEqual([0, 4]);
          const words = new Uint32Array(start!.memory.buffer, 65536, 16);
          const output = new Uint8Array(start!.memory.buffer, 65792, 512);
          for (const n of [8, 16, 8]) {
            for (let i = 0; i < n; i++) words[i] = i + n;
            send(n);
            for (let i = 0; i < n; i++)
              expect(output.slice(i * 32, i * 32 + 32)).toEqual(
                blake2s(new Uint8Array(words.slice(i, i + 1).buffer)),
              );
          }
        } else {
          expect(() => send(8)).toThrow(mode === 'stall' ? 'timeout' : 'failed');
          expect(() => send(8)).toThrow('invalid');
        }
        pool.close();
        pool.close();
        expect(() => send(8)).toThrow('invalid');
      }
      mode = 'startup';
      await rejects(createLanes(bytes, 'worker', 2), /startup failed/);
      mode = 'silent';
      replace(globalThis, 'setTimeout', (callback: () => void) => queueMicrotask(callback));
      await rejects(createLanes(bytes, 'worker', 2), /startup timeout/);
      expect(closed).toBe(6);
    } finally {
      for (const restore of undo.reverse()) restore();
    }
  },
);
