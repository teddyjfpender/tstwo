import { power } from './fields';
import type { Field } from './fields';

// Constants
export const MODULUS_BITS: number = 31;
export const N_BYTES_FELT: number = 4;
export const P: number = 2147483647; // 2^31 - 1

/** Unboxed arithmetic for canonical operands in [0, P). */
export function addM31(a: number, b: number): number {
  // After subtracting P the result is a signed 32-bit integer.
  const d = (a + b - P) | 0;
  return (d + ((d >> 31) & P)) | 0;
}

export function subM31(a: number, b: number): number {
  const diff = (a - b) | 0;
  return (diff + ((diff >> 31) & P)) | 0;
}

export function mulM31(a: number, b: number): number {
  // imul gives the exact low 31 bits. After removing those, the exact
  // product is a multiple of 2^31. Binary64 roundings here introduce
  // at most 768 absolute error (< 2^30). Adding half a limb recovers
  // the exact high limb even when a*b rounded across a limb boundary.
  const low = Math.imul(a, b) & P;
  const high = ((a * b - low + 0x40000000) / 0x80000000) | 0;
  return addM31(low, high);
}

/** M31 represents elements of a finite field with modulus 2^31-1 (prime field) */
export class M31 implements Field<M31> {
  public readonly value: number;
  static readonly ZERO: M31 = new M31(0);
  static readonly ONE: M31 = new M31(1);
  private constructor(value: number) {
    this.value = value;
  }
  clone(): M31 { return new M31(this.value); }
  static partialReduce(val: number): M31 {
    if (!Number.isInteger(val) || val < 0) {
      throw new Error("partialReduce: val must be a non-negative integer");
    }
    return new M31(val >= P ? val - P : val);
  }
  static reduce(val: number | bigint): M31 {
    if (typeof val === 'number' && !Number.isInteger(val)) throw Error("Value must be an integer");
    if (val < 0) throw Error("Value must be non-negative for reduce operation");
    return new M31(Number(BigInt(val) % BigInt(P)));
  }
  static from_u32_unchecked(val: number): M31 {
    if (!Number.isInteger(val) || val < 0 || val >= P) {
      throw new Error("from_u32_unchecked: val must be an integer in [0, P)");
    }
    return new M31(val >>> 0); // Ensure it's treated as unsigned 32-bit
  }
  static fromUnchecked(arg: number): M31 { return M31.from_u32_unchecked(arg); }
  neg(): M31 {
    if (this.value === 0) {
      return M31.ZERO;
    }
    return new M31(P - this.value);
  }
  inverse(): M31 {
    if (this.isZero()) {
      throw new Error("0 has no inverse");
    }
    return pow2147483645(this);
  }
  add(rhs: M31): M31 { return new M31(addM31(this.value, rhs.value)); }
  double(): M31 { return this.add(this); }
  sub(rhs: M31): M31 { return new M31(subM31(this.value, rhs.value)); }
  mul(rhs: M31): M31 { return new M31(mulM31(this.value, rhs.value)); }
  square(): M31 { return this.mul(this); }
  pow(exponent: number): M31 { return power<M31>(this, exponent, M31.ONE); }
  complexConjugate(): M31 { return this; }
  equals(other: M31): boolean { return this.value === other.value; }
  static one(): M31 { return M31.ONE; }
  static zero(): M31 { return M31.ZERO; }
  isZero(): boolean { return this.value === 0; }
  is_zero(): boolean { return this.isZero(); }
  static from(value: number): M31 {
    if (!Number.isInteger(value)) {
      throw new Error("M31.from: value must be an integer");
    }
    if (value >= 0 && value < P) return new M31(value || 0);
    const r = value % P;
    return new M31(r < 0 ? r + P : r || 0);
  }
  static intoSlice(elements: M31[]): Uint8Array {
    const result = new Uint8Array(elements.length * 4);
    const view = new DataView(result.buffer);
    for (let i = 0; i < elements.length; i++) {
      view.setUint32(i * 4, elements[i]!.value, true);
    }
    return result;
  }
  toString(): string { return this.value.toString(); }
}

// Type alias to match Rust naming convention
export type BaseField = M31;

/**
 * Computes `v^((2^31-1)-2)`.
 * Computes the multiplicative inverse of M31 elements with 37 multiplications vs naive 60 multiplications.
 * In a prime field with modulus p, Fermat's Little Theorem tells us that a^(p-1) ≡ 1 (mod p).
 * Thus, a^(p-2) ≡ a^(-1) (mod p).
 * For M31, p = 2^31-1, so we need to compute a^(2^31-3).
 */
export function pow2147483645(v: M31): M31 {
  return M31.from_u32_unchecked(powMinusTwo(v.value));
}

/** Same addition chain on canonical words, without allocating M31 temporaries. */
export function powMinusTwo(v: number): number {
  function squares(x: number, n: number) {
    for (let i = 0; i < n; i++) x = mulM31(x, x);
    return x;
  }
  const t0 = mulM31(squares(v, 2), v);
  const t1 = mulM31(squares(t0, 1), t0);
  const t2 = mulM31(squares(t1, 3), t0);
  const t3 = mulM31(squares(t2, 1), t0);
  const t4 = mulM31(squares(t3, 8), t3);
  const t5 = mulM31(squares(t4, 8), t3);
  return mulM31(squares(t5, 7), t2);
}
