import { expect } from 'bun:test';
import { CM31, P2 } from '../../packages/core/src/fields/cm31';
import { vectors } from './vectors';

type Pair = { a_real: number; a_imag: number; b_real: number; b_imag: number };
type Complex = { real: number; imag: number };
const field = ({ real, imag }: Complex) => CM31.from_u32_unchecked(real, imag);
const parts = (x: CM31) => ({ real: x.real.value, imag: x.imag.value });
const left = (p: Pair) => CM31.from_u32_unchecked(p.a_real, p.a_imag);
const right = (p: Pair) => CM31.from_u32_unchecked(p.b_real, p.b_imag);

vectors('cm31', P2, 220, {
  add: (p: Pair) => parts(left(p).add(right(p))),
  sub: (p: Pair) => parts(left(p).sub(right(p))),
  mul(p: Pair, steps) {
    const { a_real: a, a_imag: b, b_real: c, b_imag: d } = p;
    const product = (x: number, y: number) => BigInt(x) * BigInt(y);
    expect(steps).toEqual({ ac: product(a,c), bd: product(b,d), ad: product(a,d), bc: product(b,c) });
    return parts(left(p).mul(right(p)));
  },
  inverse(p: Complex, steps) {
    const x = field(p), inverse = x.inverse();
    expect(parts(x.mul(inverse))).toEqual({ real: 1, imag: 0 });
    expect(steps).toEqual({ verification_real: 1, verification_imag: 0 });
    return parts(inverse);
  },
  neg: (p: Complex) => parts(field(p).neg()),
  from_u32_unchecked: (p: Complex) => parts(field(p)),
  complex_conjugate: (p: Complex) => parts(field(p).complexConjugate()),
  into_slice: ({ elements }: { elements: Complex[] }) => Array.from(CM31.intoSlice(elements.map(field))),
  zero: () => parts(CM31.zero()),
  one: () => parts(CM31.one()),
});
