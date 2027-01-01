import { expect, test } from 'bun:test';
import { selectFixture, sweepPoint, sweeps } from './sweep';

test('each scaling series has strictly increasing, addressable input sizes', () => {
  for (const [axis, { sizes }] of Object.entries(sweeps)) {
    let previous = 0;
    for (const size of sizes) {
      expect(size).toBeGreaterThan(previous);
      expect(sweepPoint(`bitwise-${axis}-${size}`)).toEqual({ axis, size });
      previous = size;
    }
  }
});

test('only canonical sweep IDs can generate new programs', () => {
  for (const id of [
    'bitwise', 'bitwise-linear-65', 'bitwise-linear-064', 'bitwise-words-65536',
    'bitwise-iterations-1024', 'bitwise-iterations-1.0', 'bitwise-unknown-1', 'poseidon-words-64',
  ]) expect(sweepPoint(id)).toBeUndefined();
});

test('missing reference and changed bitwise templates fail closed', () => {
  const id = 'bitwise-iterations-1';
  expect(() => selectFixture([], id)).toThrow('No Rust reference');
  const fixture = { id: 'bitwise', program: { data: [] }, expected: { bytes: 1, sha256: 'old' } };
  expect(() => selectFixture([fixture], 'bitwise-iterations-1024')).toThrow('No Rust reference');
  expect(() => selectFixture([fixture], id)).toThrow('bitwise program changed');
});
