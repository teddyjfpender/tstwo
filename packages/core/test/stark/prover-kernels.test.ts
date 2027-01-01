import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Blake2sChannel } from '../../src/channel/blake2';
import { P } from '../../src/fields/m31';
import {
  blockSampler, disableProverKernels, enableProverKernels, fastFold, fastQuotient, usingKernels,
} from '../../src/stark/accelerator';
import { compile } from '../../src/stark/air';
import { batches, circleIndex, drawRelations, lookupConstraints, tableCoefficients } from '../../src/stark/logup';
import {
  Domain, basis, inv, minus, one, plus, previousIndex, randomPoint, sample, scale, shiftedIndex,
  times, zero, type Q,
} from '../../src/stark/math';
import { fastTable, packedScan } from '../../src/stark/packed-air';
import { run } from '../../src/stark/plan';
import { prepareGroups, quotients } from '../../src/stark/quotients';
import { sampleColumns, type SampleRequest } from '../../src/stark/sampling';

const kernelTest = test.skipIf(!usingKernels());
const word = (i: number) => (i % 5 === 0 ? 0 : i % 7 === 0 ? P - 1 : (Math.imul(i, 123457789) >>> 0) % P);
const q = (i: number): Q => [word(i), word(i + 1), word(i + 2), word(i + 3)];

test('sampling shares basis prefixes and restores mask order across resident and host columns', () => {
  const point = randomPoint(q(21));
  const target: Q[] = [], expected: Q[] = [];
  const columns: SampleRequest[] = [16, 15, 14, 10, 4].map((log, i) => {
    const poly = Uint32Array.from({ length: 2 ** log }, (_, i) => word(i + log));
    const mask = 4 - i;
    expected[mask] = sample(poly, basis(point, log));
    return { poly, target, mask };
  });
  run(sampleColumns(point, columns));
  expect(target).toEqual(expected);

  target.length = 0;
  const plan = sampleColumns(point, columns);
  const job = plan.next();
  if (job.done || job.value.kind !== 'sample') throw Error('expected a batched sample job');
  const { low, columns: large } = job.value;
  expect(large.map(c => c.poly.length)).toEqual([65536, 32768]);
  const resident = large[0]!;
  resident.blocks = new Uint32Array(16);
  for (let i = 0; i < 4; i++)
    resident.blocks.set(sample(resident.poly.subarray(i * low.length, (i + 1) * low.length), low), 4 * i);
  resident.poly.fill(0); // Host copy unavailable for the device result.
  expect(plan.next(true).done).toBe(true);
  expect(target).toEqual(expected);
});

kernelTest('packed samples handle maximum products and a partial final batch after reusing scratch', () => {
  const n = 16384;
  const low = Array.from({ length: n }, (_, i): Q => [P - 1, i, P - 1 - i, i % 2]);
  const evaluate = blockSampler(low)!;
  const single = new Uint32Array(4);
  for (const m of [0, 1, 173]) {
    const poly = Uint32Array.from({ length: n }, (_, i) => P - 1 - m * i);
    expect(evaluate(poly, single)).toBe(true);
    expect(single).toEqual(Uint32Array.from(sample(poly, low)));
  }
  const poly = Uint32Array.from({ length: n * 65 }, (_, i) => word(i));
  const blocks = new Uint32Array(4 * 65);
  expect(() => evaluate(poly, single)).toThrow('invalid polynomial blocks');
  new Domain(12).transform(poly.subarray(0, 4096), true);
  expect(evaluate(poly, blocks)).toBe(true);
  for (const i of [0, 31, 32, 63, 64]) {
    const expected = sample(poly.subarray(i * n, (i + 1) * n), low);
    expect(blocks.subarray(4 * i, 4 * (i + 1))).toEqual(Uint32Array.from(expected));
  }
});

kernelTest('FRI folds keep both contributions and the alpha-squared weight in packed lanes', () => {
  const n = 256;
  const line = Array.from({ length: 2 * n }, (_, i) => q(i));
  const circle = Array.from({ length: 2 * n }, (_, i) => q(3 * i + 1));
  const x = Uint32Array.from({ length: n }, (_, i) => word(19 * i));
  const y = Uint32Array.from({ length: n }, (_, i) => word(31 * i));
  const alpha = q(14), alpha2 = times(alpha, alpha);
  const fold = (a: Q, b: Q, tw: number) =>
    plus(plus(a, b), times(scale(minus(a, b), tw), alpha));
  const expected = Array.from(x, (tw, i) =>
    plus(
      times(fold(line[2 * i]!, line[2 * i + 1]!, tw), alpha2),
      fold(circle[2 * i]!, circle[2 * i + 1]!, y[i]!),
    ),
  );
  const words = new Uint32Array(4 * n + 2).fill(P), tile = words.subarray(1, -1);
  expect(fastFold(Uint32Array.from(line.flat()), Uint32Array.from(circle.flat()), x, y, alpha, alpha2, tile))
    .toBe(tile);
  expect(tile).toEqual(Uint32Array.from(expected.flat()));
  expect([words[0], words[words.length - 1]]).toEqual([P, P]);
});

kernelTest('column quotients transpose every tail width and append a second sample group', () => {
  const d = new Domain(8);
  const points = new Map([[0, randomPoint(q(6))], [1, randomPoint(q(19))]]);
  const random = q(17);
  for (const width of [16, 17, 18, 51]) {
    const cols = Array.from({ length: width }, (_, j) =>
      Uint32Array.from({ length: d.size }, (_, i) => word(j * d.size + i)));
    const masks = cols.map((_, j) => j % 3 ? [0] : [0, 1]);
    const values = masks.map((ms, j) => ms.map(m => q(j + m * width)));
    const groups = prepareGroups(values, masks, points, random);
    const row = (i: number) => cols.map(c => c[i]!);
    const expected = Array.from(d.x, (_, i) => quotients(
      values, masks, points, random, d.x.subarray(i, i + 1), d.y.subarray(i, i + 1),
      () => row(i), undefined, undefined, groups,
    )[0]!);
    // A row reader appends the second group separately. With direct
    // column access the packed kernel fuses it into the destination.
    for (const sources of [cols, undefined]) {
      const out = new Uint32Array(4 * d.size).fill(P - 1);
      expect(quotients(values, masks, points, random, d.x, d.y, row, out, sources, groups)).toEqual([]);
      expect(out).toEqual(Uint32Array.from(expected.flat()));
    }
  }
});

kernelTest('each of the four quotient streams rejects a zero denominator', () => {
  const point: Q = [1, 0, 0, 0], y: Q = [0, 0, 1, 0];
  const xs = new Uint32Array(128), ys = new Uint32Array(128);
  const out = new Uint32Array(xs.length * 4);
  for (const sources of [[ys], undefined]) {
    const evaluate = () => fastQuotient(point, y, zero, zero, [point], [0], xs, ys,
      () => [0], out, undefined, sources);
    out.fill(7);
    for (const i of [0, 33, 66, 127]) {
      xs[i] = 1;
      expect(evaluate).toThrow('zero denominator');
      expect(out.every(x => x === 7)).toBe(true);
      xs[i] = 0;
    }
    expect(evaluate()).toEqual([]);
    expect(out.every(x => x === 0)).toBe(true);
  }
});

kernelTest('packed LogUp scans match an inclusive scalar scan across reflected chunk boundaries', () => {
  for (const log of [12, 16]) {
    const n = 2 ** log;
    const columns = [new Uint32Array(n), new Uint32Array(n).fill(P - 1),
      Uint32Array.from({ length: n }, (_, i) => word(i + 7)), new Uint32Array(n)];
    for (const i of [0, 15, 16, 255, 256, n / 2, n - 1]) columns[3]![circleIndex(i, log)] = P - i - 1;
    const total = columns.map(c => c.reduce((a, x) => (a + x) % P, 0)) as Q;
    const shift = scale(total, inv(n));
    const expected = columns.map((c, h) => {
      const out = new Uint32Array(n);
      let running = 0;
      for (let i = 0; i < n; i++) {
        const j = circleIndex(i, log);
        out[j] = running = (running + c[j]! + P - shift[h]!) % P;
      }
      expect(running).toBe(0);
      return out;
    });
    expect(packedScan(log, columns)).toEqual(total);
    expect(columns).toEqual(expected);
  }
});

test('one-step lookup masks preserve the coset and wrap on both circle halves', () => {
  for (let log = 2; log < 30; log++) {
    const block = 2 ** log;
    for (const comp of [log + 1, 30]) {
      const n = 2 ** comp;
      const rows = [0, 1, 2, 3, block - 1, block, block + 1, n - 2, n - 1];
      for (let i = 1; i < 64; i++) rows.push(word(i) % n);
      expect(rows.map(i => previousIndex(i, block)))
        .toEqual(rows.map(i => shiftedIndex(i, comp, log, block - 1)));
    }
  }
});

kernelTest('packed lookup gathers both aligned runs and tiles crossing a carry', () => {
  const p = compile({
    logSize: () => 17,
    maxConstraintLogDegreeBound: () => 18,
    evaluate(row) {
      const x = row.preprocessed('x');
      row.addRelation('r', [x], row.constant(0).sub(row.nextTraceMask()));
    },
  });
  const n = 2 ** p.comp, columns = [new Uint32Array(n), new Uint32Array(n)];
  const extra = Array.from({ length: 4 }, (_, h) => Uint32Array.from({ length: n }, (_, i) => i + h));
  const out = Array.from({ length: 4 }, () => new Uint32Array(n));
  expect(fastTable(p, columns, extra, [one], 0, out, zero, [[one, zero]], () => 1)).toBe(true);
  const expected = Uint32Array.from({ length: n }, (_, i) =>
    (P + i - shiftedIndex(i, p.comp, p.log, 2 ** p.log - 1)) % P);
  for (const limb of out) expect(limb).toEqual(expected);
});

kernelTest('packed lookup constraints agree with scalar evaluation for shared and distinct slopes', () => {
  const n = 512;
  // Cover odd tails, one complete group of four, and several groups.
  // Distinct slopes must always retain the ordinary relation evaluator.
  for (const [step, width] of [[1, 5], [2, 5], [2, 4], [2, 16]] as const) for (const common of [true, false]) {
    const p = compile({
      logSize: () => 8,
      maxConstraintLogDegreeBound: () => 9,
      lookupBatchSize: step,
      evaluate(row) {
        const x = row.preprocessed('x'), y = row.preprocessed('y');
        for (let j = 0; j < width; j++) {
          const t = x.mul(row.constant(common ? 1 : j + 1)).add(row.constant(j));
          row.addRelation('r', [t, y], row.constant(0).sub(row.nextTraceMask()));
        }
      },
    });
    const el = drawRelations(Blake2sChannel.create(), [p]);
    const columns = (count: number) => Array.from({ length: count }, (_, j) =>
      Uint32Array.from({ length: n }, (_, i) => word(j * n + i + 1)));
    const base = columns(p.offsets.length), extra = columns(4 * batches(p));
    const shift = q(29), weights = Array.from({ length: batches(p) + 1 }, (_, j) => q(j + 19));
    const out = Array.from({ length: 4 }, () => new Uint32Array(n));
    const previous = (i: number) => shiftedIndex(i, p.comp, p.log, n / 2 - 1);
    const scaleAt = (i: number) => i < n / 2 ? P - 1 : 37;
    expect(fastTable(p, base, extra, weights, 1, out, shift, tableCoefficients(p, el), scaleAt))
      .toBe(true);
    const expected = Array.from({ length: n }, (_, i) => {
      const regs = p.base(k => base[k]![i]!);
      const constraints = lookupConstraints(p, el, regs, shift, (column, mask) => {
        const r = column === extra.length - 4 && mask === 0 ? previous(i) : i;
        return [extra[column]![r]!, extra[column + 1]![r]!, extra[column + 2]![r]!, extra[column + 3]![r]!];
      });
      const value = constraints.reduce((v, t, j) => plus(v, times(t, weights[j + 1]!)), zero);
      return scale(value, scaleAt(i));
    });
    for (const [j, col] of out.entries()) expect(col).toEqual(Uint32Array.from(expected, v => v[j]!));
  }
});

kernelTest('paired FFT stages agree with scalar butterflies across cache and radix boundaries', () => {
  const wasm = readFileSync(new URL('../../../../kernels/target/stwo.wasm', import.meta.url));
  const transforms = () => [7, 8, 12, 13, 15].map(log => {
    const d = new Domain(log);
    const values = Uint32Array.from({ length: d.size }, (_, i) => word(i + 1));
    const outputs = [d.transform(values, true), d.transform(values, false)];
    for (const used of [1, 4, 8, d.size / 2])
      outputs.push(d.transform(values.subarray(0, used), false));
    return outputs;
  });
  const packed = transforms();
  disableProverKernels();
  try {
    expect(packed).toEqual(transforms());
  } finally {
    enableProverKernels(wasm);
  }
});

kernelTest('split FFT stages own disjoint offsets for every lane count and extension ratio', () => {
  type Range = (...args: number[]) => number;
  const bytes = readFileSync(new URL('../../../../kernels/target/stwo.wasm', import.meta.url));
  const f = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports as unknown as {
    memory: WebAssembly.Memory;
    transformRange: Range;
    mergeRange: Range;
  };
  const d = new Domain(14), n = d.x.length, ptr = 65536, tw = ptr + 4 * n;
  f.memory.grow(3);
  const input: Uint32Array = new Uint32Array(f.memory.buffer, ptr, n);
  const tables = new Uint32Array(f.memory.buffer, tw, n);
  const sparse = new Uint32Array(n);
  for (const i of [0, 255, 256, 2047, 4096, 8191, 8192, n - 1]) sparse[i] = P - 1 - i;
  for (const count of [2, 4, 8]) {
    const split = n / count;
    for (const inverse of [true, false]) {
      let offset = 0;
      for (const t of inverse ? d.backward : d.forward) {
        tables.set(t, offset);
        offset += t.length;
      }
      const cases = inverse ? [sparse, d.x] : [d.y, d.y.subarray(0, n / 2), d.x.subarray(0, split)];
      for (const values of cases) {
        input.fill(P - 1);
        input.set(values);
        // Schedule worker slices in opposite orders on the two sides of
        // the barrier. A cross-lane dependency would read stale values.
        const merge = () => {
          const width = split / count;
          for (let end = split; end > 0; end -= width)
            f.mergeRange(end - width, end, ptr, tw, n, Number(inverse), split, values.length);
        };
        if (!inverse) merge();
        for (let i = 0; i < n; i += split)
          f.transformRange(i, i + split, ptr, tw, n, Number(inverse), inverse ? inv(n) : 1, 1, split);
        if (inverse) merge();
        expect(input).toEqual(d.transform(values, inverse));
        if (inverse) expect(d.transform(input, false)).toEqual(values);
      }
    }
  }
});
