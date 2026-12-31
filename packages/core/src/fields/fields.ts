import type { M31 } from './m31';

/** Interface for field operations requiring exponentiation */
export interface FieldExpOps<T> {
  square(): T;
  pow(exp: number): T;
  inverse(): T;
  mul(other: T): T;
  clone(): T;
}

export function power<T extends FieldExpOps<T>>(base: T, exp: number, result: T, Failure: new (message:string) => Error = Error): T {
  if (!Number.isInteger(exp) || exp < 0) throw new Failure("Exponent must be a non-negative integer");
  for (let bits = BigInt(exp); bits; bits >>= 1n) {
    if (bits & 1n) result = result.mul(base);
    base = base.square();
  }
  return result;
}

/** Interface for field operations */
export interface Field<T> extends FieldExpOps<T> {
  add(other: T): T;
  sub(other: T): T;
  neg(): T;
  equals(other: T): boolean;
  isZero(): boolean;
  complexConjugate(): T;
  double(): T;
}

/** Interface for field extension */
export interface ExtensionOf<F, T extends Field<T>> extends Field<T> {
  readonly EXTENSION_DEGREE: number;
}

/** Interface for types that can be converted to a byte array */
export interface IntoSlice<T> {
  intoSlice(elements: T[]): Uint8Array;
}

/** Interface for complex conjugate operation */
export interface ComplexConjugate<T> {
  complexConjugate(): T;
}

/** Prefix products and one inversion. Preserve inputs when the arrays alias. */
export function batchInverseClassic<T extends FieldExpOps<T>>(column: T[], dst: T[]): void {
  const n = column.length;
  if (dst.length < n) {
    throw new Error('Destination array is too small');
  }

  if (n === 0) {
    return;
  }

  // First pass
  if (column === dst) column = column.slice();
  dst[0] = column[0]!.clone();
  for (let i = 1; i < n; i++) {
    dst[i] = dst[i - 1]!.mul(column[i]!);
  }

  // Inverse cumulative product
  let currInverse = dst[n - 1]!.inverse();

  // Second pass
  for (let i = n - 1; i > 0; i--) {
    dst[i] = dst[i - 1]!.mul(currInverse);
    currInverse = currInverse.mul(column[i]!);
  }
  dst[0] = currInverse;
}

export const batchInverseInPlace = batchInverseClassic;

export function batchInverse<T extends FieldExpOps<T>>(column: T[]): T[] {
  const dst = new Array<T>(column.length);
  batchInverseClassic(column, dst);
  return dst;
}

export function batchInverseChunked<T extends FieldExpOps<T>>(
  column: T[],
  dst: T[],
  chunkSize: number
): void {
  if (column.length > dst.length) {
    throw new Error('Destination array is too small');
  }

  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new RangeError('Invalid chunk size');
  // Process each chunk
  for (let i = 0; i < column.length; i += chunkSize) {
    const end = Math.min(i + chunkSize, column.length);
    const inverses = batchInverse(column.slice(i, end));
    for (let j = i; j < end; j++) dst[j] = inverses[j - i]!;
  }
}

export const FieldUtils = {
  uninitVec<T>(size: number) { return new Array<T>(size); },
  typedArrayToArray<T>(values: Uint8Array | Uint32Array, convert: (val: number) => T) {
    return Array.from(values, convert);
  }
};

export const TestUtils = {
  testBatchInverse(elements: M31[]) {
    return batchInverse(elements).every((v, i) => v.equals(elements[i]!.inverse()));
  },
  testBatchInverseChunked(elements: M31[], chunkSize: number) {
    const result = new Array<M31>(elements.length);
    batchInverseChunked(elements, result, chunkSize);
    return result.every((v, i) => v.equals(elements[i]!.inverse()));
  }
};
