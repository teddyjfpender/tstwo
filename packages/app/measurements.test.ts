import { expect, test } from 'bun:test';
import { fixtureName, laneCount, median, medianSample, summaries, throughput, type Sample } from './measurements';

const sample: Sample = {
  id: 'bitwise', backend: 'simd', type: 'result', run: 1, lanes: 1,
  vmMs: 1, proveMs: 2500, verifyMs: 200, bytes: 20, sha256: 'digest', steps: 88,
  upload: 0, readback: 0,
};

test('the history and proof labels distinguish program length from execution count', () => {
  expect(fixtureName('bitwise-linear-32768')).toBe('32,768 words · Executed code');
  expect(fixtureName('bitwise-words-32768')).toBe('32,768 words · Padded program');
  expect(fixtureName('bitwise-iterations-1')).toBe('1 iteration · Bitwise loop');
  expect(fixtureName('bitwise-iterations-512')).toBe('512 iterations · Bitwise loop');
  expect(fixtureName('bitwise')).toBe('Bitwise');
});

test('medians keep fixtures, backends and initial public preparation separate', () => {
  const rows: Sample[] = [
    sample, { ...sample, run: 2, proveMs: 300 }, { ...sample, run: 3, proveMs: 200 },
    { ...sample, run: 2, id: 'poseidon' }, { ...sample, run: 2, backend: 'webgpu', proveMs: 12 },
  ];
  expect(summaries(rows, 'bitwise', true).map(r => [r.backend, r.count, r.proveMs]))
    .toEqual([['simd', 2, 250], ['webgpu', 1, 12]]);
  expect(summaries(rows, 'bitwise', false).map(r => r.proveMs)).toEqual([2500]);
  expect(summaries(rows, 'add_mod', true)).toEqual([]);
  expect(median([2, 15, 5])).toBe(5);
  expect(() => median([])).toThrow('Missing benchmark samples');
});

test('proof throughput retains precision and excludes unusable timer readings', () => {
  expect(throughput({ steps: 7, proveMs: 3 })).toBe(7000 / 3);
  expect(throughput({ steps: 0, proveMs: 10 })).toBe(0);
  for (const proveMs of [0, -1, NaN, Infinity]) expect(throughput({ steps: 1, proveMs })).toBeUndefined();
});

test('warm throughput takes the median of per-run rates and retains a real proof', () => {
  const fast = { ...sample, run: 2, steps: 1000, proveMs: 250 };
  const slow = { ...sample, run: 3, steps: 1000, proveMs: 1000 };
  const missing = { ...sample, run: 4, proveMs: 0 };
  const result = medianSample([fast, slow, missing], throughput);
  expect(result?.value).toBe(2500);
  expect([fast, slow]).toContain(result!.sample);
  expect(medianSample([missing], throughput)).toBeUndefined();
});

test('parallel defaults never exceed available logical processors', () => {
  expect([1, 2, 3, 5, 7, 12].map(n => laneCount(n, true))).toEqual([1, 2, 2, 4, 4, 8]);
  expect(laneCount(16, false)).toBe(1);
});
