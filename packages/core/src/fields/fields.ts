import { M31 } from './m31';

/**
 * Interface for field operations requiring exponentiation
 */
export interface FieldExpOps<T> {
  square(): T;
  pow(exp: number): T;
  inverse(): T;
  mul(other: T): T;
  clone(): T;
}

/**
 * Interface for field operations
 */
export interface Field<T> extends FieldExpOps<T> {
  add(other: T): T;
  sub(other: T): T;
  neg(): T;
  equals(other: T): boolean;
  isZero(): boolean;
  complexConjugate(): T;
  double(): T;
}

/**
 * Interface for field extension
 */
export interface ExtensionOf<F, T extends Field<T>> extends Field<T> {
  readonly EXTENSION_DEGREE: number;
}

/**
 * Interface for types that can be converted to a byte array
 */
export interface IntoSlice<T> {
  intoSlice(elements: T[]): Uint8Array;
}

/**
 * Interface for complex conjugate operation
 */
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
    const columnChunk = column.slice(i, end);
    const dstChunk = dst.slice(i, end);
    
    batchInverseInPlace(columnChunk, dstChunk);
    
    // Copy results back to dst
    for (let j = 0; j < columnChunk.length; j++) {
      dst[i + j] = dstChunk[j]!;
    }
  }
}

/**
 * Helper utilities for field implementations
 */
export const FieldUtils = {
  /**
   * Create an empty array of the given size
   */
  uninitVec<T>(size: number): T[] {
    return new Array(size);
  },
  
  /**
   * Convert a TypedArray to a regular array
   */
  typedArrayToArray<T>(typedArray: Uint8Array | Uint32Array, converter: (val: number) => T): T[] {
    const result: T[] = [];
    for (let i = 0; i < typedArray.length; i++) {
      result.push(converter(typedArray[i]!));
    }
    return result;
  }
};

// Export the test utilities for testing the batch inversion functions
export const TestUtils = {
  /**
   * Test batch inverse functions
   */
  testBatchInverse(elements: M31[]): boolean {
    const expected = elements.map(e => e.inverse());
    const actual = batchInverse(elements);
    
    // Compare the results
    if (expected.length !== actual.length) {
      return false;
    }
    
    for (let i = 0; i < expected.length; i++) {
      if (!expected[i]!.equals(actual[i]!)) {
        return false;
      }
    }
    
    return true;
  },
  
  /**
   * Test batch inverse chunked
   */
  testBatchInverseChunked(elements: M31[], chunkSize: number): boolean {
    const expected = batchInverse(elements);
    const result: M31[] = Array(elements.length);
    
    // Initialize result array with dummy values
    for (let i = 0; i < result.length; i++) {
      result[i] = M31.zero();
    }
    
    batchInverseChunked(elements, result, chunkSize);
    
    // Compare the results
    if (expected.length !== result.length) {
      return false;
    }
    
    for (let i = 0; i < expected.length; i++) {
      if (!expected[i]!.equals(result[i]!)) {
        return false;
      }
    }
    
    return true;
  }
}; 