import { expect } from 'bun:test';
import { QM31, P4 } from '../../packages/core/src/fields/qm31';
import { CM31 } from '../../packages/core/src/fields/cm31';
import { vectors, secure, limbs, type Words } from './vectors';

type Pair = { a: Words; b: Words };
vectors('qm31', P4, 135, {
  add: ({ a, b }: Pair) => limbs(secure(a).add(secure(b))),
  sub: ({ a, b }: Pair) => limbs(secure(a).sub(secure(b))),
  mul({ a, b }: Pair, steps) {
    expect(steps).toEqual({ R_real: 2, R_imag: 1 });
    return limbs(secure(a).mul(secure(b)));
  },
  neg: ({ value }: { value: Words }) => limbs(secure(value).neg()),
  from_u32_unchecked: ({ values }: { values: Words }) => limbs(secure(values)),
  from_partial_evals({ evals: [a,b,c,d] }: { evals: [Words, Words, Words, Words] }) {
    return limbs(QM31.from_partial_evals([secure(a), secure(b), secure(c), secure(d)]));
  },
  inverse({ value }: { value: Words }, steps) {
    const x = secure(value), inverse = x.inverse();
    expect(limbs(x.mul(inverse))).toEqual([1, 0, 0, 0]);
    expect(steps).toEqual({ verification: [1, 0, 0, 0] });
    return limbs(inverse);
  },
  mul_cm31: ({ qm31, cm31 }: { qm31: Words; cm31: [number, number] }) =>
    limbs(secure(qm31).mul_cm31(CM31.from_u32_unchecked(...cm31))),
  into_slice: ({ elements }: { elements: Words[] }) => Array.from(QM31.into_slice(elements.map(secure))),
  zero: () => limbs(QM31.zero()),
  one: () => limbs(QM31.one()),
});
