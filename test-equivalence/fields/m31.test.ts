import { expect } from 'bun:test';
import { M31, P, pow2147483645 } from '../../packages/core/src/fields/m31';
import { vectors } from './vectors';

type Pair = { a: number; b: number };
type Scalar = { value: number };
const field = M31.from_u32_unchecked;
vectors('m31', P, 452, {
  add: ({ a, b }: Pair) => field(a).add(field(b)).value,
  sub({ a, b }: Pair, steps) {
    expect(steps).toEqual({ intermediate_sum: a + P - b });
    return field(a).sub(field(b)).value;
  },
  mul({ a, b }: Pair, steps) {
    expect(steps).toEqual({ product_u64: BigInt(a) * BigInt(b) });
    return field(a).mul(field(b)).value;
  },
  neg: ({ a }: { a: number }) => field(a).neg().value,
  from_u32_unchecked: ({ value }: Scalar) => field(value).value,
  from_i32: ({ value }: Scalar) => M31.from(value).value,
  from_u32: ({ value }: Scalar) => M31.from(value).value,
  partial_reduce: ({ value }: Scalar) => M31.partialReduce(value).value,
  reduce({ value }: { value: string | number }, steps) {
    const x = BigInt(value), a = x >> 31n, first = x + a + 1n, b = first >> 31n;
    expect(steps).toEqual({ shifted1: Number(a), step1: String(first), shifted2: Number(b), step2: String(x + b) });
    return M31.reduce(x).value;
  },
  inverse({ value }: Scalar, steps) {
    const x = field(value), inverse = x.inverse();
    expect(x.mul(inverse).value).toBe(1);
    expect(steps).toEqual({ verification_product: 1 });
    return inverse.value;
  },
  pow2147483645({ value }: Scalar, steps) {
    const inverse = pow2147483645(field(value)).value;
    expect(steps).toEqual({ expected_inverse: inverse });
    return inverse;
  },
  into_slice: ({ elements }: { elements: number[] }) => Array.from(M31.intoSlice(elements.map(field))),
  zero: () => M31.zero().value,
  one: () => M31.one().value,
  is_zero: ({ value }: Scalar) => field(value).isZero(),
  complex_conjugate: ({ value }: Scalar) => field(value).complexConjugate().value,
});
