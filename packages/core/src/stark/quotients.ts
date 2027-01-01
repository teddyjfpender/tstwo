import type { SampleGroup } from './plan';
import { canPackQuotient, fastQuotient } from './accelerator';
import { addM31 as add, subM31 as sub, mulM31 as mul } from '../fields/m31';
import {
  type Point,
  type Q,
  batchInverse,
  conjugate,
  minus,
  one,
  plus,
  scale,
  times,
  zero,
  equal,
  check,
} from './math';

// Group in insertion order, exactly as IndexMap in ColumnSampleBatch.
// The slope and intercept terms are independent of the evaluation row.
export function quotients(
  samples: Q[][],
  offsets: number[][],
  points: Map<number, Point>,
  random: Q,
  xs: Uint32Array,
  ys: Uint32Array,
  row: (i: number) => ArrayLike<number>,
  destination?: Uint32Array,
  sources?: Uint32Array[],
  prepared?: SampleGroup[],
): Q[] {
  const groups = prepared ?? prepareGroups(samples, offsets, points, random);
  if (!groups.length) return Array<Q>(xs.length).fill(zero);
  // Repeated offsets give a group multiple weights for one source column.
  // Choose one output format before any group contributes to the accumulator.
  const packed = destination && groups.every(g => canPackQuotient(xs.length, g.weights.length))
    ? destination : undefined;
  let first = true;
  const out: Q[] = [];
  for (const { x, y, slope, intercept, weights, cols, power } of groups) {
    {
      const fast = fastQuotient(
        x,
        y,
        slope,
        intercept,
        weights,
        cols,
        xs,
        ys,
        row,
        packed,
        first ? undefined : power,
        packed ? sources : undefined,
      );
      if (packed) {
        check(fast !== undefined && fast.length === 0, 'unexpected packed quotient shape');
        first = false;
        continue;
      }
      if (fast) {
        if (groups.length === 1) return fast;
        if (!out.length) for (let i = 0; i < xs.length; i++) out.push(fast[i]!);
        else
          for (let i = 0; i < xs.length; i++) out[i] = plus(times(out[i] ?? zero, power), fast[i]!);
        continue;
      }
    }
    // D = (Re(x)-X) Im(y) - (Re(y)-Y) Im(x), a CM31 value.
    // Batch-invert the M31 norms, including when only verifying sparse rows.
    const re = new Uint32Array(xs.length),
      im = new Uint32Array(xs.length),
      norm = new Uint32Array(xs.length);
    for (let i = 0; i < xs.length; i++) {
      const a = sub(x[0], xs[i]!),
        b = sub(y[0], ys[i]!);
      const r = sub(sub(mul(a, y[2]), mul(x[1], y[3])), sub(mul(b, x[2]), mul(y[1], x[3])));
      const s = sub(add(mul(a, y[3]), mul(x[1], y[2])), add(mul(b, x[3]), mul(y[1], x[2])));
      re[i] = r;
      im[i] = s;
      norm[i] = add(mul(r, r), mul(s, s));
    }
    const inverses = batchInverse(norm);
    for (let i = 0; i < xs.length; i++) {
      const r = row(i);
      let a = 0,
        b = 0,
        c0 = 0,
        d = 0;
      for (let j = 0; j < cols.length; j++) {
        const v = r[cols[j]!]!,
          w = weights[j]!;
        a = add(a, mul(v, w[0]));
        b = add(b, mul(v, w[1]));
        c0 = add(c0, mul(v, w[2]));
        d = add(d, mul(v, w[3]));
      }
      const numerator = minus([a, b, c0, d], plus(scale(slope, ys[i]!), intercept));
      const reciprocal: Q = [mul(re[i]!, inverses[i]!), sub(0, mul(im[i]!, inverses[i]!)), 0, 0];
      out[i] = plus(times(out[i] ?? zero, power), times(numerator, reciprocal));
    }
  }
  return out;
}

export function prepareGroups(
  samples: Q[][],
  offsets: number[][],
  points: Map<number, Point>,
  random: Q,
) {
  const groups = new Map<number, { cols: number[]; values: Q[] }>();
  offsets.forEach((mask, col) =>
    mask.forEach((m, j) => {
      if (!groups.has(m)) groups.set(m, { cols: [], values: [] });
      const g = groups.get(m)!;
      g.cols.push(col);
      g.values.push(samples[col]![j]!);
    }),
  );
  const result: SampleGroup[] = [];
  for (const [m, { cols, values }] of groups) {
    const { x, y } = points.get(m)!;
    const c = minus(conjugate(y), y);
    check(!equal(c, zero), 'degenerate conjugate line');
    let power = one,
      slope = zero,
      intercept = zero;
    const weights: Q[] = [];
    for (const v of values) {
      power = times(power, random);
      const a = minus(conjugate(v), v), weight = times(power, c);
      slope = plus(slope, times(power, a));
      intercept = plus(intercept, times(weight, v));
      weights.push(weight);
    }
    // All samples in the group share y. Apply its contribution once to
    // the combined slope, using the same column weights as the row pass.
    intercept = minus(intercept, times(slope, y));
    result.push({ x, y, slope, intercept, weights, cols, power });
  }
  return result;
}
