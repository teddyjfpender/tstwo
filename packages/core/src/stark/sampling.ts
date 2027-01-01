import { blockSampler } from './accelerator';
import { basis, doubleX, one, plus, sample, times, zero, type Point, type Q } from './math';
import type { Plan, SampleColumn } from './plan';

export interface SampleRequest extends SampleColumn {
  target: Q[];
  mask: number;
}

// Columns visit a point in descending height order. A smaller polynomial
// uses a prefix of both factors of the largest one's tensor-product basis.
export function* sampleColumns(point: Point, columns: SampleRequest[]): Plan<void> {
  const log = Math.log2(columns[0]!.poly.length);
  const low = basis(point, Math.min(log, 14));
  const high = [one];
  if (log > 14) {
    let x = point.x;
    for (let j = 1; j < log; j++) {
      if (j >= 14) for (let k = 0; k < 2 ** (j - 14); k++) high.push(times(high[k]!, x));
      x = doubleX(x);
    }
    // The device fills blocks for resident columns only. Keep each request's
    // original mask position even when different backends handle its siblings.
    yield { kind: 'sample', low, columns: columns.filter(c => c.poly.length > low.length) };
  }
  const packed = blockSampler(low);
  for (const { poly, blocks, target, mask } of columns) {
    if (poly.length <= low.length && (!packed || poly.length < 128)) {
      target[mask] = sample(poly, low);
      continue;
    }
    const count = Math.max(1, poly.length / low.length);
    const values = blocks ?? new Uint32Array(4 * count);
    const sampled = blocks !== undefined || packed?.(poly, values);
    let value = zero;
    for (let i = 0; i < count; i++) {
      const j = 4 * i;
      const part: Q = sampled
        ? [values[j]!, values[j + 1]!, values[j + 2]!, values[j + 3]!]
        : sample(poly.subarray(i * low.length, (i + 1) * low.length), low);
      value = i === 0 ? part : plus(value, times(high[i]!, part));
    }
    target[mask] = value;
  }
}
