import { bitReverseIndex } from "../../utils";
import type { Backend, Column } from "../index";
import type { BaseField } from "../../fields/m31";
import type { SecureField } from "../../fields/qm31";

/**
 * TypeScript implementation of the CpuBackend from `backend/cpu/mod.rs`.
 * This represents a CPU-based backend for cryptographic computations.
 */
export class CpuBackend implements Backend {
  /** Backend identifier for debugging */
  readonly name = "CpuBackend";

  /**
   * Bit reverse a column in place.
   * This is required for FRI operations and ColumnOps interface.
   */
  bitReverseColumn<T>(col: Column<T>): void {
    // Get the internal data and bit reverse it
    if (col instanceof CpuColumn) {
      bitReverse(col.getData());
    } else {
      // Fallback for other column implementations
      const data = col.toCpu();
      bitReverse(data);
      for (let i = 0; i < data.length; i++) {
        col.set(i, data[i]!);
      }
    }
  }

  createBaseFieldColumn(data: BaseField[]): Column<BaseField> {
    return new CpuColumn(data);
  }

  createSecureFieldColumn(data: SecureField[]): Column<SecureField> {
    return new CpuColumn(data);
  }
}

/**
 * BackendForChannel implementations to be added when channel types are available
 * TODO(Sonnet4): when Blake2sMerkleChannel is available, implement BackendForChannel<Blake2sMerkleChannel>
 * TODO(Sonnet4): when Poseidon252MerkleChannel is available, implement BackendForChannel<Poseidon252MerkleChannel>
 */

/** In-place bit reverse. Mirrors the Rust function `bit_reverse`. */
export function bitReverse<T>(arr: T[]): void {
  const n = arr.length;
  if (n === 0 || (n & (n - 1)) !== 0) {
    throw new Error("length is not power of two");
  }
  const logN = Math.floor(Math.log2(n));
  for (let i = 0; i < n; i++) {
    const j = bitReverseIndex(i, logN);
    if (j > i) {
      const tmp = arr[i];
      const tmpJ = arr[j];
      if (tmp !== undefined && tmpJ !== undefined) {
        arr[i] = tmpJ;
        arr[j] = tmp;
      }
    }
  }
}

/**
 * CPU implementation of Column trait using standard arrays.
 * This corresponds to the Rust `impl<T: Debug + Clone + Default> Column<T> for Vec<T>`.
 */
export class CpuColumn<T> implements Column<T> {
  private data: T[];

  constructor(data: T[]) {
    this.data = [...data]; // Clone the data for safety
  }

  /** Creates a column filled with default values. Mirrors `Vec::zeros`. */
  static zeros<T>(len: number, defaultFactory: () => T): CpuColumn<T> {
    return new CpuColumn(Array.from({ length: len }, defaultFactory));
  }

  static uninitialized<T>(len: number, defaultFactory: () => T): CpuColumn<T> {
    // In TypeScript, we can't have truly uninitialized memory, so we fill with defaults
    return new CpuColumn(Array.from({ length: len }, defaultFactory));
  }

  static fromArray<T>(data: T[]): CpuColumn<T> {
    return new CpuColumn(data);
  }

  zeros(len: number): Column<T> {
    // This requires a default factory, which we can't provide generically
    // This method should be called through the backend's factory methods
    throw new Error("Use backend factory methods to create columns");
  }

  uninitialized(len: number): Column<T> {
    // This requires a default factory, which we can't provide generically
    // This method should be called through the backend's factory methods
    throw new Error("Use backend factory methods to create columns");
  }

  len(): number {
    return this.data.length;
  }

  isEmpty(): boolean {
    return this.data.length === 0;
  }

  at(index: number): T {
    if (index < 0 || index >= this.data.length) {
      throw new Error(`Index ${index} out of bounds for length ${this.data.length}`);
    }
    return this.data[index]!; // Use non-null assertion since we've checked bounds
  }

  set(index: number, value: T): void {
    if (index < 0 || index >= this.data.length) {
      throw new Error(`Index ${index} out of bounds for length ${this.data.length}`);
    }
    this.data[index] = value;
  }

  toCpu(): T[] {
    return [...this.data];
  }

  /** Get internal data for operations (use with caution). */
  getData(): T[] {
    return this.data;
  }

  /** Iterate over the column values. */
  *[Symbol.iterator](): Iterator<T> {
    for (const item of this.data) {
      yield item;
    }
  }
}

export const cpuBackend = new CpuBackend();

// Export everything needed for the CPU backend
export { bitReverseIndex } from "../../utils";
