import { test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import * as reference from '@scure/starknet';
import { prime } from '@tstwo/core/protocol';
import { mod } from './felt';
import { pedersen } from './pedersen';

test('felt reduction is canonical at both ends of the field', () => {
  for (const multiple of [-prime, -2n, -1n, 0n, 1n, 2n, prime]) {
    expect(mod(multiple * prime - 1n)).toBe(prime - 1n);
    expect(mod(multiple * prime)).toBe(0n);
    expect(mod(multiple * prime + 1n)).toBe(1n);
  }
});

test('Pedersen agrees with the independent Starknet implementation', () => {
  const samples = Array.from({ length: 12 }, (_, i) => {
    const hex = createHash('sha256').update('Hades' + i).digest('hex');
    return BigInt('0x' + hex) % prime;
  });
  const values = [0n, 1n, prime - 1n, 1n << 248n, (1n << 248n) - 1n, ...samples];
  for (const [i, x] of values.entries()) {
    const y = values[values.length - 1 - i]!;
    expect(pedersen(x, y)).toBe(BigInt(reference.pedersen(x, y)));
  }
  expect(() => pedersen(prime, 0n)).toThrow();
});
