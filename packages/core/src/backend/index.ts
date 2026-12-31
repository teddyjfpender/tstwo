import type { BaseField } from '../fields/m31';
import type { SecureField } from '../fields/qm31';

export { CpuBackend } from './cpu';
export type { SimdBackend } from './simd';

export interface ColumnOps<F> {
  bitReverseColumn(col: Column<F>): void;
}

export interface Backend extends ColumnOps<BaseField> {
  createBaseFieldColumn(data: BaseField[]): Column<BaseField>;
  createSecureFieldColumn(data: SecureField[]): Column<SecureField>;
}

export type Col<B extends Backend, T> = Column<T>;

export interface Column<T> {
  zeros(len: number): Column<T>;
  
  uninitialized(len: number): Column<T>;
  
  toCpu(): T[];
  
  len(): number;
  
  isEmpty(): boolean;
  
  at(index: number): T;
  
  set(index: number, value: T): void;
}
