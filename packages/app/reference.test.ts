import { expect, test } from 'bun:test';
import pinned from '../cairo/vectors/proofs.json';
import book from '../../bench/measurements/browser/book-reference.json';
import { bookSweeps } from './book-sweeps';
import { backends, fixtures } from './measurements';
import reference from '../../bench/measurements/browser/reference.json';
import scaling from '../../bench/measurements/browser/scaling-reference.json';
import { sweeps } from './sweep';

test('archived local measurements include each workload and the pinned fixtures', () => {
  const sizes = Object.entries(sweeps).flatMap(([axis, sweep]) =>
    sweep.sizes.map(size => `bitwise-${axis}-${size}`));
  expect(Object.keys(reference.cases).sort()).toEqual([...fixtures.keys()].sort());
  expect(Object.keys(scaling.cases).sort()).toEqual(sizes.sort());
  // These measurements predate the expanded ranges and are never bundled in the app.
  for (const [axis, sweep] of Object.entries(bookSweeps))
    expect(sweep.sizes.some(n => Object.hasOwn(book.cases, `book-${axis}-${n}`))).toBe(true);
  for (const report of [reference, scaling, book]) {
    expect(report.machine).toMatch(/\S/);
    expect(report.browser).toMatch(/\S/);
  }
});

for (const [id, samples] of Object.entries({ ...reference.cases, ...scaling.cases, ...book.cases })) {
  test(`all recorded backends agree on the proof for ${id}`, () => {
    expect(new Set(samples.map(s => s.backend))).toEqual(new Set(backends));
    if (id.startsWith('book-')) {
      for (const backend of backends) {
        const rows = samples.filter(s => s.backend === backend);
        expect(rows.map(s => s.run)).toEqual([1, 2]);
        expect(rows.map(s => s.lanes)).toEqual(backend === 'simd' ? [1, 1] : [8, 8]);
      }
    }
    const { bytes, sha256, steps } = samples[0]!;
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    for (const count of [bytes, steps]) {
      expect(Number.isSafeInteger(count)).toBe(true);
      expect(count).toBeGreaterThan(0);
    }
    if (fixtures.has(id)) expect({ bytes, sha256 }).toEqual(pinned[id as keyof typeof pinned]);

    for (const sample of samples) {
      expect(sample).toMatchObject({ id, type: 'result', bytes, sha256, steps });
      for (const ms of [sample.vmMs, sample.proveMs, sample.verifyMs]) {
        expect(Number.isFinite(ms)).toBe(true);
        expect(ms).toBeGreaterThanOrEqual(0);
      }
      if (sample.backend === 'webgpu') {
        expect(sample.adapter).toMatch(/\S/);
        expect(sample.adapter).not.toMatch(/swiftshader|llvmpipe|lavapipe|software/i);
        expect(sample.upload).toBeGreaterThan(0);
        expect(sample.readback).toBeGreaterThan(0);
      } else {
        expect(sample.adapter).toBeUndefined();
        expect(sample.upload).toBe(0);
        expect(sample.readback).toBe(0);
      }
    }
  });
}
