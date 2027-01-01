import { power } from './fields';
import type { ExtensionOf, Field } from './fields';
import { CM31 } from './cm31';
import { M31, P } from './m31';

export const P4: bigint = BigInt('21267647892944572736998860269687930881'); // (2 ** 31 - 1) ** 4
export const SECURE_EXTENSION_DEGREE = 4;

// R constant used in multiplication, mirroring Rust implementation
const R: CM31 = CM31.from_u32_unchecked(2, 1);

/** Custom error class for field operations to provide programmatic catchability. */
export class FieldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FieldError';
  }
}

/**
 * Extension field of CM31.
 * Equivalent to CM31[x] over (x^2 - 2 - i) as the irreducible polynomial.
 * Represented as ((a, b), (c, d)) of (a + bi) + (c + di)u.
 * This implementation exactly mirrors the Rust QM31 implementation.
 * See: https://github.com/starkware-libs/stwo/blob/main/crates/prover/src/core/fields/qm31.rs
 */
export class QM31 implements Field<QM31>, ExtensionOf<QM31> {
  readonly EXTENSION_DEGREE = 4;
  // Static constants mirroring the Rust API. These help integrate with code
  // that expects `SecureField.ZERO` and `SecureField.ONE` without calling the
  // corresponding methods.
  static readonly ZERO: QM31 = new QM31(CM31.zero(), CM31.zero());
  static readonly ONE: QM31 = new QM31(CM31.one(), CM31.zero());
  private constructor(public readonly c0: CM31, public readonly c1: CM31) {}
  clone(): QM31 { return new QM31(this.c0.clone(), this.c1.clone()); }
  private static validateComponent(value: number, componentName: string): void {
    if (!Number.isInteger(value) || value < 0 || value >= P) {
      throw new FieldError(`QM31.from_u32_unchecked: ${componentName} must be an integer in [0, P)`);
    }
  }
  static from_u32_unchecked(a: number, b: number, c: number, d: number): QM31 {
    QM31.validateComponent(a, 'first component');
    QM31.validateComponent(b, 'second component');
    QM31.validateComponent(c, 'third component');
    QM31.validateComponent(d, 'fourth component');
    return new QM31(CM31.from_u32_unchecked(a, b), CM31.from_u32_unchecked(c, d));
  }
  static from_m31(a: M31, b: M31, c: M31, d: M31): QM31 {
    return new QM31(CM31.from_m31(a, b), CM31.from_m31(c, d));
  }
  static from_m31_array(array: [M31, M31, M31, M31]): QM31 {
    return QM31.from_m31(array[0], array[1], array[2], array[3]);
  }
  static fromM31Array(array: [M31, M31, M31, M31]): QM31 { return QM31.from_m31_array(array); }
  static fromUnchecked(a: number, b: number, c: number, d: number): QM31 { return QM31.from_u32_unchecked(a, b, c, d); }
  to_m31_array(): [M31, M31, M31, M31] {
    return [this.c0.real, this.c0.imag, this.c1.real, this.c1.imag];
  }
  toM31Array(): [M31, M31, M31, M31] {
    return this.to_m31_array();
  }
  static from_partial_evals(evals: [QM31, QM31, QM31, QM31]): QM31 {
    let res = evals[0];
    res = res.add(evals[1].mul(QM31.from_u32_unchecked(0, 1, 0, 0)));
    res = res.add(evals[2].mul(QM31.from_u32_unchecked(0, 0, 1, 0)));
    res = res.add(evals[3].mul(QM31.from_u32_unchecked(0, 0, 0, 1)));
    return res;
  }
  add(rhs: QM31): QM31 {
    return new QM31(this.c0.add(rhs.c0), this.c1.add(rhs.c1));
  }
  addM31(rhs: M31): QM31 { return new QM31(this.c0.addM31(rhs), this.c1); }
  double(): QM31 { return new QM31(this.c0.double(), this.c1.double()); }
  sub(rhs: QM31): QM31 {
    return new QM31(this.c0.sub(rhs.c0), this.c1.sub(rhs.c1));
  }
  subM31(rhs: M31): QM31 { return new QM31(this.c0.subM31(rhs), this.c1); }
  neg(): QM31 { return new QM31(this.c0.neg(), this.c1.neg()); }
  mul(rhs: QM31): QM31;
  mul(rhs: M31): QM31;
  mul(rhs: QM31 | M31): QM31 {
    // Handle M31 multiplication
    if (rhs instanceof M31) {
      return this.mulM31(rhs);
    }
    // Handle QM31 multiplication
    // Special case optimizations for common values
    // (a + bu) * (c + du) = (ac + rbd) + (ad + bc)u
    // Exact port of Rust: self.0 * rhs.0 + R * self.1 * rhs.1, self.0 * rhs.1 + self.1 * rhs.0
    const ac_plus_rbd = this.c0.mul(rhs.c0).add(R.mul(this.c1).mul(rhs.c1));
    const ad_plus_bc = this.c0.mul(rhs.c1).add(this.c1.mul(rhs.c0));
    return new QM31(ac_plus_rbd, ad_plus_bc);
  }
  mulM31(rhs: M31): QM31 {
    // Special case optimizations
    return new QM31(this.c0.mulM31(rhs), this.c1.mulM31(rhs));
  }
  mul_cm31(rhs: CM31): QM31 { return new QM31(this.c0.mul(rhs), this.c1.mul(rhs)); }
  mulCM31(rhs: CM31): QM31 { return this.mul_cm31(rhs); }
  div(rhs: QM31): QM31 { return this.mul(rhs.inverse()); }
  divM31(rhs: M31): QM31 { return this.mulM31(rhs.inverse()); }
  square(): QM31 { return this.mul(this); }
  pow(exponent: number): QM31 { return power<QM31>(this, exponent, QM31.ONE, FieldError); }
  inverse(): QM31 {
    if (this.isZero()) {
      throw new FieldError("0 has no inverse");
    }
    // Special case optimization: inverse of one is one
    // (a + bu)^-1 = (a - bu) / (a^2 - (2+i)b^2)
    // Exact port of Rust implementation
    const denom = this.c0.square().sub(R.mul(this.c1.square()));
    const denomInverse = denom.inverse();
    return new QM31(this.c0.mul(denomInverse), this.c1.neg().mul(denomInverse));
  }
  complexConjugate(): QM31 { return new QM31(this.c0, this.c1.neg()); }
  equals(other: QM31): boolean {
    return this.c0.equals(other.c0) && this.c1.equals(other.c1);
  }
  static one(): QM31 { return QM31.ONE; }
  static zero(): QM31 { return QM31.ZERO; }
  isZero(): boolean { return this.c0.isZero() && this.c1.isZero(); }
  is_zero(): boolean { return this.isZero(); }
  static from(x: M31): QM31 { return new QM31(CM31.from(x), CM31.zero()); }
  tryIntoM31(): M31 | null {
    if (!this.c1.isZero()) {
      return null;
    }
    return this.c0.tryIntoM31();
  }
  static into_slice(elements: readonly QM31[]): Uint8Array {
    const result = new Uint8Array(elements.length * 16);
    const view = new DataView(result.buffer);
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i]!;
      view.setUint32(16 * i, el.c0.real.value, true);
      view.setUint32(16 * i + 4, el.c0.imag.value, true);
      view.setUint32(16 * i + 8, el.c1.real.value, true);
      view.setUint32(16 * i + 12, el.c1.imag.value, true);
    }
    return result;
  }
  toString(): string { return `(${this.c0}) + (${this.c1})u`; }
}

// Type alias to match Rust naming convention
export type SecureField = QM31;
