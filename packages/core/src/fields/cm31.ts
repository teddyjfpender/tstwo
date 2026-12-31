import { power } from './fields';
import type { ExtensionOf, Field } from './fields';
import { M31, P } from './m31';

// Constants
export const P2: bigint = BigInt('4611686014132420609'); // (2^31 - 1)^2

/**
 * Complex extension field of M31.
 * Equivalent to M31[x] over (x^2 + 1) as the irreducible polynomial.
 * Represented as (a, b) of a + bi.
 */
export class CM31 implements Field<CM31>, ExtensionOf<M31, CM31> {
  readonly EXTENSION_DEGREE = 2;
  static readonly ZERO: CM31 = new CM31(M31.ZERO, M31.ZERO);
  static readonly ONE: CM31 = new CM31(M31.ONE, M31.ZERO);
  private constructor(public readonly real: M31, public readonly imag: M31) {}
  clone(): CM31 { return new CM31(this.real.clone(), this.imag.clone()); }
  static from_u32_unchecked(a: number, b: number): CM31 {
    if (!Number.isInteger(a) || a < 0 || a >= P) {
      throw new Error("CM31.from_u32_unchecked: real part must be an integer in [0, P)");
    }
    if (!Number.isInteger(b) || b < 0 || b >= P) {
      throw new Error("CM31.from_u32_unchecked: imaginary part must be an integer in [0, P)");
    }
    return new CM31(M31.from_u32_unchecked(a), M31.from_u32_unchecked(b));
  }
  static fromUnchecked(a: number, b: number): CM31 { return CM31.from_u32_unchecked(a, b); }
  static from_m31(a: M31, b: M31): CM31 { return new CM31(a, b); }
  static fromM31(a: M31, b: M31): CM31 { return CM31.from_m31(a, b); }
  add(rhs: CM31): CM31 {
    return new CM31(this.real.add(rhs.real), this.imag.add(rhs.imag));
  }
  double(): CM31 { return new CM31(this.real.double(), this.imag.double()); }
  addM31(rhs: M31): CM31 { return new CM31(this.real.add(rhs), this.imag); }
  sub(rhs: CM31): CM31 {
    return new CM31(this.real.sub(rhs.real), this.imag.sub(rhs.imag));
  }
  subM31(rhs: M31): CM31 { return new CM31(this.real.sub(rhs), this.imag); }
  neg(): CM31 { return new CM31(this.real.neg(), this.imag.neg()); }
  mul(rhs: CM31): CM31 {
    // Special case optimizations for common values
    // (a + bi) * (c + di) = (ac - bd) + (ad + bc)i
    const realPart = this.real.mul(rhs.real).sub(this.imag.mul(rhs.imag));
    const imagPart = this.real.mul(rhs.imag).add(this.imag.mul(rhs.real));
    return new CM31(realPart, imagPart);
  }
  mulM31(rhs: M31): CM31 {
    // Special case optimizations
    return new CM31(this.real.mul(rhs), this.imag.mul(rhs));
  }
  inverse(): CM31 {
    if (this.isZero()) {
      throw new Error("0 has no inverse");
    }
    // Special case optimization: inverse of one is one
    // 1 / (a + bi) = (a - bi) / (a^2 + b^2)
    const conjugate = new CM31(this.real, this.imag.neg());
    const norm = this.real.square().add(this.imag.square());
    return conjugate.mulM31(norm.inverse());
  }
  square(): CM31 {
    // Special case optimizations
    // (a + bi)^2 = (a^2 - b^2) + 2abi
    const realPart = this.real.square().sub(this.imag.square());
    const imagPart = this.real.mul(this.imag).double();
    return new CM31(realPart, imagPart);
  }
  div(rhs: CM31): CM31 { return this.mul(rhs.inverse()); }
  divM31(rhs: M31): CM31 {
    const rhsInverse = rhs.inverse();
    return new CM31(this.real.mul(rhsInverse), this.imag.mul(rhsInverse));
  }
  pow(exponent: number): CM31 { return power<CM31>(this, exponent, CM31.ONE); }
  complexConjugate(): CM31 { return new CM31(this.real, this.imag.neg()); }
  equals(other: CM31): boolean {
    return this.real.equals(other.real) && this.imag.equals(other.imag);
  }
  static one(): CM31 { return CM31.ONE; }
  static zero(): CM31 { return CM31.ZERO; }
  isZero(): boolean { return this.real.isZero() && this.imag.isZero(); }
  static from(x: M31): CM31 { return new CM31(x, M31.ZERO); }
  tryIntoM31(): M31 | null {
    if (!this.imag.isZero()) {
      return null;
    }
    return this.real;
  }
  static intoSlice(elements: CM31[]): Uint8Array {
    const result = new Uint8Array(elements.length * 8);
    const view = new DataView(result.buffer);
    elements.forEach(({ real, imag }, i) => {
      view.setUint32(8 * i, real.value, true);
      view.setUint32(8 * i + 4, imag.value, true);
    });
    return result;
  }
  toString(): string { return `${this.real} + ${this.imag}i`; }
}
