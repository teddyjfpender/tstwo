import { expect, test } from 'bun:test';
import { bookSweeps } from './book-sweeps';
import { inputLabel, inputName, inputPoint, sweepIds } from './experiments';
import type { Sample } from './measurements';
import { bookMatch, browserPlot, formatPoint, measured, publishedPlot } from './plot-data';

const sample = (run: number, proveMs: number): Sample => ({
  id: 'book-fib-2048', type: 'result', backend: 'simd', lanes: 1,
  run, proveMs, steps: 20, vmMs: 3, verifyMs: 1, bytes: 320,
  sha256: 'f'.repeat(64), upload: 0, readback: 0,
});

test('latest and warm points update independently without filling missing inputs', () => {
  const runs: Sample[] = [
    sample(1, 100), sample(2, 10), sample(3, 40),
    { ...sample(1, 60), id: 'book-fib-4096' },
    { ...sample(2, 2), backend: 'webgpu' },
    { ...sample(2, 3), id: 'book-sha2-128' },
  ];
  const latest = browserPlot(runs, 'fib', 'latest', 'proveMs', ['simd', 'parallel']);
  expect(latest.series[0]!.values[0]).toEqual({ value: 40, sample: runs[2], size: 2048 });
  expect(latest.series[0]!.values[2]).toBeNull();
  expect(latest.series[1]!.values.some(measured)).toBe(false);
  expect(latest.newest).toBe(4096);
  const cold = browserPlot(runs, 'fib', 'cold', 'proveMs', ['simd']);
  expect(cold.series[0]!.values[0]).toMatchObject({ value: 100 });
  const warm = browserPlot(runs, 'fib', 'warm', 'proveMs', ['simd']);
  expect(warm.series[0]!.values[0]).toMatchObject({ value: 25, sample: runs[2] });
  expect(warm.series[0]!.values[1]).toBeNull();
  expect(warm.newest).toBe(2048);
  const rate = browserPlot(runs, 'fib', 'warm', 'throughput', ['simd']);
  expect(rate.series[0]!.values[0]).toMatchObject({ value: 1250 });
  expect(browserPlot([sample(1, 0)], 'fib', 'cold', 'throughput', ['simd']).series[0]!.values[0]).toBeNull();
});

test('each browser workload has an exact published match for the shared metrics only', () => {
  for (const [axis, sweep] of Object.entries(bookSweeps)) {
    const points = sweepIds(axis).map(inputPoint);
    expect(points).toEqual(sweep.sizes.map(size => ({ axis, size })));
    const last = sweep.sizes.at(-1)!;
    for (const metric of ['proveMs', 'verifyMs', 'bytes'] as const)
      expect(bookMatch(axis, metric, last)?.value).toBeGreaterThan(0);
    for (const metric of ['steps', 'peakGiB', 'vmMs', 'throughput'] as const)
      expect(bookMatch(axis, metric, last)).toBeUndefined();
  }
  expect(bookMatch('fib', 'proveMs', 2048)).toBeUndefined();
  expect(bookMatch('fib', 'proveMs', 32768)).toEqual({ size: 32768, value: 13198 });
  expect(bookMatch('linear', 'proveMs', 32768)).toBeUndefined();
  expect(inputName('mat-mul', 32)).toBe('32 × 32');
  expect(inputName('sha2-chain', 1)).toBe('1 hash');
  expect(inputLabel('sha3')).toContain('bytes');
});

test('published lines keep the input domain, missing cells and distinct failure states', () => {
  const plot = publishedPlot('fib', 'bytes', ['stwo', 'stone', 'jolt']);
  expect(plot.sizes).toHaveLength(8);
  const [stwo, stone, jolt] = plot.series;
  expect(formatPoint(stwo!.values[0], 'bytes', 'exact')).toBe('789,578 B');
  expect(formatPoint(stone!.values[2], 'bytes')).toBe('Out of memory');
  expect(formatPoint(jolt!.values[7], 'bytes')).toBe('Error');
  const steps = publishedPlot('sha2', 'steps', ['openvm']);
  expect(steps.newest).toBeUndefined();
  expect(formatPoint(steps.series[0]!.values[0], 'steps')).toBe('—');
  const peak = publishedPlot('fib', 'peakGiB', ['stwo']);
  expect(formatPoint(peak.series[0]!.values[0], 'peakGiB')).toBe('11.08 GiB');
});
