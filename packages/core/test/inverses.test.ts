import { test, expect } from 'bun:test';
import { P } from '../src/fields/m31';
import { box, inv, inverse, one, times, unbox, zero, type Q } from '../src/stark/math';

test('unboxed inverse agrees with the field API and multiplicative identity', () => {
  let seed = 13579;
  const next = () => seed = ((Math.imul(seed, 1664525) + 1013904223) >>> 0) % P;
  const inputs: Q[] = [one, [0,1,0,0], [0,0,1,0], [0,0,0,1], [P-1,P-1,P-1,P-1]];
  for (let i = 0; i < 512; i++) inputs.push([next(),next(),next(),next()]);
  for (const q of inputs) {
    expect(inverse(q)).toEqual(unbox(box(q).inverse()));
    expect(times(inverse(q),q)).toEqual(one);
  }
  expect(() => inverse(zero)).toThrow();
  expect(() => inv(0)).toThrow();
});
