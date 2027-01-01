import { expect, test } from 'bun:test';
import { bookSweeps } from './book-sweeps';
import { inputLabel, inputName, inputPoint, proofsPerRun, rangeSizes, sweepIds } from './experiments';
import type { Sample } from './measurements';
import { browserPlot, formatPoint, measured } from './plot-data';

const sample = (run: number, proveMs: number): Sample => ({
  id: 'book-fib-32768', type: 'result', backend: 'simd', lanes: 1,
  run, proveMs, steps: 20, vmMs: 3, verifyMs: 1, bytes: 320,
  sha256: 'f'.repeat(64), upload: 0, readback: 0,
});

test('latest and warm points update independently without filling missing inputs', () => {
  const runs: Sample[] = [
    sample(1, 100), sample(2, 10), sample(3, 40),
    { ...sample(1, 60), id: 'book-fib-65536' },
    { ...sample(2, 2), backend: 'webgpu' },
    { ...sample(2, 3), id: 'book-sha2-256' },
  ];
  const latest = browserPlot(runs, 'fib', 'latest', 'proveMs', ['simd', 'parallel']);
  expect(latest.series[0]!.values[0]).toEqual({ value: 40, sample: runs[2]!, size: 32768 });
  expect(latest.series[0]!.values[2]).toBeNull();
  expect(latest.series[1]!.values.some(measured)).toBe(false);
  expect(latest.newest).toBe(65536);
  const cold = browserPlot(runs, 'fib', 'cold', 'proveMs', ['simd']);
  expect(cold.series[0]!.values[0]).toMatchObject({ value: 100 });
  const warm = browserPlot(runs, 'fib', 'warm', 'proveMs', ['simd']);
  expect(warm.series[0]!.values[0]).toMatchObject({ value: 25, sample: runs[2]! });
  expect(warm.series[0]!.values[1]).toBeNull();
  expect(warm.newest).toBe(32768);
  const rate = browserPlot(runs, 'fib', 'warm', 'throughput', ['simd']);
  expect(rate.series[0]!.values[0]).toMatchObject({ value: 1250 });
  expect(browserPlot([sample(1, 0)], 'fib', 'cold', 'throughput', ['simd']).series[0]!.values[0]).toBeNull();
});

test('the nine benchmark ranges contain all 88 powers of two and no timing data', () => {
  const domains: Record<string, [number, number, number]> = {
    fib: [32768, 4194304, 32], sha2: [256, 524288, 512], 'sha2-chain': [8, 32768, 2048],
    sha3: [256, 524288, 482], 'sha3-chain': [8, 32768, 4096],
    blake: [2048, 262144, 8], 'blake-chain': [128, 16384, 32],
    'mat-mul': [4, 128, 64], ec: [256, 32768, 128],
  };
  expect(Object.keys(bookSweeps)).toEqual(Object.keys(domains));
  let count = 0;
  for (const [axis, [min, max, parts]] of Object.entries(domains)) {
    const sizes: number[] = [];
    for (let n = min; n <= max; n *= 2) sizes.push(n);
    count += sizes.length;
    const plot = browserPlot([], axis, 'latest', 'proveMs', ['simd']);
    expect(plot.sizes).toEqual(sizes);
    expect(plot.series[0]!.values.every(p => p === null)).toBe(true);
    const ids = sweepIds(axis);
    expect(ids.map(inputPoint)).toEqual(sizes.map(size => ({ axis, size })));
    expect(proofsPerRun(ids[0]!)).toBe(1);
    expect(proofsPerRun(ids.at(-1)!)).toBe(parts);
  }
  expect(count).toBe(88);
  expect(inputName('mat-mul', 32)).toBe('32 × 32');
  expect(inputName('sha2-chain', 1)).toBe('1 hash');
  expect(inputLabel('sha3')).toContain('bytes');
});

test('subsets include both endpoints and keep other results out of the plot', () => {
  expect(rangeSizes('fib', 65536, 262144)).toEqual([65536, 131072, 262144]);
  const sizes = rangeSizes('fib', 65536, 65536);
  expect(sizes).toEqual([65536]);
  expect(sweepIds('fib', sizes)).toEqual(['book-fib-65536']);
  for (const bad of [rangeSizes('fib', 123), rangeSizes('fib', 65536, 32768)])
    expect(bad).toEqual(bookSweeps.fib!.sizes);
  const plot = browserPlot([sample(1, 12)], 'fib', 'latest', 'proveMs', ['simd'], sizes);
  expect(plot.newest).toBeUndefined();
  expect(plot.series[0]!.values).toEqual([null]);
});

test('large totals have readable units with exact inspection values', () => {
  const p = { sample: sample(1, 60000), value: 60000, size: 32768 };
  expect(formatPoint(p, 'proveMs')).toBe('1 min');
  expect(formatPoint(p, 'proveMs', 'exact')).toBe('60,000 ms');
  expect(formatPoint({ ...p, value: 3600000 }, 'proveMs')).toBe('1 h');
  expect(formatPoint({ ...p, value: 3600000 }, 'bytes')).toBe('3.6 MB');
  expect(formatPoint(null, 'proveMs')).toBe('—');
});
