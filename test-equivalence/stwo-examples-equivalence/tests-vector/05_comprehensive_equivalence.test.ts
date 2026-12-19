import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { provingAnAir } from '../typescript-examples/05_proving_an_air';
import { verify } from '../../../packages/core/src/stark';

describe('Stwo Book proof interoperability', () => {
  const result = provingAnAir();
  const rust = new Uint8Array(readFileSync(new URL('../../stark/vectors/sheet.bin', import.meta.url)));
  test('matches the complete pinned Rust proof', () => {
    expect(result.columns.map((c) => Array.from(c.slice(0, 2)))).toEqual([
      [1, 7],
      [5, 11],
      [6, 84],
    ]);
    expect(result.config.securityBits()).toBe(8);
    expect(result.proof).toEqual(rust);
    expect(verify(result.component, rust, result.options)).toBe(true);
  });
  test('checks the size mix and the statement', () => {
    expect(verify(result.component, rust, { ...result.options, mixLogSize: false })).toBe(false);
    const other = provingAnAir({ col1_val0: 8, col1_val1: 9, col2_val0: 3, col2_val1: 5 });
    expect(other.proof).not.toEqual(rust);
    expect(verify(other.component, rust, other.options)).toBe(false);
  });
});
