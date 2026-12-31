import type { M31 } from '../../fields/m31';
import { N_LANES } from './m31';

/** Lane layout used by the Rust example fixtures. Real SIMD runs in WASM. */
export class BaseColumn {
  readonly data: M31[][] = [];
  private constructor(readonly length: number) {}
  static fromCpu(values: M31[]) {
    const column = new BaseColumn(values.length);
    for (let i = 0; i < values.length; i += N_LANES)
      column.data.push(values.slice(i, i + N_LANES));
    return column;
  }
  len() { return this.length; }
  toCpu() { return this.data.flat(); }
  private pack(i: number) {
    if (!Number.isInteger(i) || i < 0 || i >= this.length) throw RangeError('invalid lane');
    return this.data[Math.floor(i / N_LANES)]!;
  }
  at(i: number) { return this.pack(i)[i % N_LANES]!; }
  set(i: number, value: M31) { this.pack(i)[i % N_LANES] = value; }
}
