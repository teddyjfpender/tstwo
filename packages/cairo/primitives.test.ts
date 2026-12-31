import { test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import * as reference from '@scure/starknet';
import { constants } from '../core/src/channel/hades-constants';
import { prime, poseidonHashMany, poseidonSmall } from '../core/src/channel/hades';
import { pedersen } from './pedersen';

test('Hades constants, permutation, sponge and Pedersen agree with independent implementations', () => {
  expect(constants.length).toBe(273);
  constants.forEach((v, i) => {
    const hex = createHash('sha256').update('Hades' + i).digest('hex');
    expect(v).toBe(BigInt('0x' + hex) % prime);
  });
  const values = [0n, 1n, prime - 1n, 1n << 248n, (1n << 248n) - 1n, ...constants.slice(0, 12)];
  for (const [i, x] of values.entries()) {
    const y = values[values.length - 1 - i]!;
    expect(pedersen(x, y)).toBe(BigInt(reference.pedersen(x, y)));
    expect([...poseidonSmall([x,y,x])]).toEqual(reference.poseidonSmall([x,y,x]));
    expect(poseidonHashMany(values.slice(i))).toBe(reference.poseidonHashMany(values.slice(i)));
  }
  expect(() => pedersen(prime, 0n)).toThrow();
});
