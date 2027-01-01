import { P, check, type SparseColumns } from '@tstwo/core/protocol';

// Only these freshly allocated, zero-filled tables can supply sparse row
// indices to the prover. Every write is an increment. Reject overflow
// before storing so a touched row can never return to zero.
export class MultiplicityColumn {
  readonly values: Uint32Array;
  private readonly limit: number;
  private rows?: number[];

  constructor(size: number, track: boolean) {
    this.values = new Uint32Array(size);
    this.limit = Math.min(4096, size >>> 6);
    if (track && size >= 1 << 14) this.rows = [];
  }

  add(row: number, copies = 1) {
    const previous = this.values[row];
    check(previous !== undefined, 'lookup out of range');
    const next = previous + copies;
    check(Number.isInteger(copies) && copies > 0 && next < P, 'invalid lookup multiplicity');
    if (!previous && this.rows) {
      if (this.rows.length === this.limit) this.rows = undefined;
      else this.rows.push(row);
    }
    this.values[row] = next;
  }

  // Publish only after the final producer has contributed its lookups.
  publish(sparse: SparseColumns) {
    if (this.rows) sparse.set(this.values, this.rows.sort((a, b) => a - b));
  }
}
