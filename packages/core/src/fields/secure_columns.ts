import { M31 } from "./m31";
import { QM31, SECURE_EXTENSION_DEGREE } from "./qm31";
import type { ColumnOps } from "../backend";
import type { CpuBackend } from "../backend/cpu";

/** Column-major representation of secure field coordinates. */
export class SecureColumnByCoords<B extends ColumnOps<M31> = CpuBackend> {
  columns: M31[][];

  constructor(columns: M31[][]) {
    if (columns.length !== SECURE_EXTENSION_DEGREE) {
      throw new Error(`expected ${SECURE_EXTENSION_DEGREE} coordinate columns`);
    }
    const len = columns[0]!.length;
    if (!columns.every((c) => c.length === len)) {
      throw new Error("coordinate column length mismatch");
    }
    this.columns = columns.map((c) => c.slice());
  }

  static zeros<B extends ColumnOps<M31>>(len: number): SecureColumnByCoords<B> {
    const cols = Array.from({ length: SECURE_EXTENSION_DEGREE }, () =>
      Array.from({ length: len }, () => M31.zero()),
    );
    return new SecureColumnByCoords<B>(cols);
  }

  /** Unsafe constructor used when porting from Rust. In JS just returns zeros. */
  static uninitialized<B extends ColumnOps<M31>>(len: number): SecureColumnByCoords<B> {
    return SecureColumnByCoords.zeros<B>(len);
  }

  len(): number {
    return this.columns[0]!.length;
  }

  is_empty(): boolean {
    return this.len() === 0;
  }

  /**
   * Retrieves the QM31 element at the specified index.
   * @throws Error if the index is out of bounds.
   */
  at(index: number): QM31 {
    if (index < 0 || index >= this.len()) {
      throw new Error("Index out of bounds");
    }
    const coords = this.columns.map((c) => c[index]) as [M31, M31, M31, M31];
    return QM31.fromM31Array(coords);
  }

  /**
   * Sets the QM31 element at the specified index.
   * @throws Error if the index is out of bounds.
   */
  set(index: number, value: QM31): void {
    if (index < 0 || index >= this.len()) {
      throw new Error("Index out of bounds");
    }
    const vals = value.toM31Array();
    for (let i = 0; i < SECURE_EXTENSION_DEGREE; i++) {
      this.columns[i]![index] = vals[i]!;
    }
  }

  to_cpu(): SecureColumnByCoords<CpuBackend> {
    return new SecureColumnByCoords<CpuBackend>(this.columns);
  }

  /** Iterate over secure field values. */
  *[Symbol.iterator](): IterableIterator<QM31> {
    for (let i = 0; i < this.len(); i++) {
      yield this.at(i);
    }
  }

  static from(values: Iterable<QM31>): SecureColumnByCoords<CpuBackend> {
    const arr = Array.from(values);
    const cols = Array.from({ length: SECURE_EXTENSION_DEGREE }, () => [] as M31[]);
    for (const v of arr) {
      const coords = v.toM31Array();
      for (let i = 0; i < SECURE_EXTENSION_DEGREE; i++) {
        const coord = coords[i];
        if (coord !== undefined) {
          cols[i]!.push(coord);
        }
      }
    }
    return new SecureColumnByCoords<CpuBackend>(cols);
  }

  to_vec(): QM31[] {
    return Array.from(this);
  }
}
