import { expect, test } from 'bun:test';
import { fixtureName, laneCount, median, summaries, type Sample } from './measurements';

test('the history and proof labels distinguish program length from execution count', () => {
  expect(fixtureName('bitwise-linear-32768')).toBe('32,768 words · Executed code');
  expect(fixtureName('bitwise-words-32768')).toBe('32,768 words · Padded program');
  expect(fixtureName('bitwise-iterations-1')).toBe('1 iteration · Bitwise loop');
  expect(fixtureName('bitwise-iterations-512')).toBe('512 iterations · Bitwise loop');
  expect(fixtureName('bitwise')).toBe('Bitwise');
});

test('medians keep fixtures, backends and initial public preparation separate', () => {
  const sample: Sample = {
    id: 'bitwise', backend: 'simd', type: 'result', run: 1, lanes: 1,
    vmMs: 1, proveMs: 2500, verifyMs: 200, bytes: 20, sha256: 'digest', steps: 88,
    upload: 0, readback: 0,
  };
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

test('parallel defaults never exceed available logical processors', () => {
  expect([1, 2, 3, 5, 7, 12].map(n => laneCount(n, true))).toEqual([1, 2, 2, 4, 4, 8]);
  expect(laneCount(16, false)).toBe(1);
});
