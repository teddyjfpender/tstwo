import { extendColumns } from './packed-domain';
import { Tree } from './merkle';
import type { Domain, Q } from './math';

export type TreeArgs = ConstructorParameters<typeof Tree>;
/** Proof-local row indices of nonzero entries, in ascending order. */
export type SparseColumns = WeakMap<Uint32Array, readonly number[]>;
export type Transform = {
  columns: readonly Uint32Array[];
  from?: Domain;
  to: Domain;
  sparse?: SparseColumns;
};
export type Extended = { coefficients: Uint32Array[]; evals: Uint32Array[] };
export type Arithmetic =
  | {
      kind: 'scan';
      n: number;
      shift: Q;
      cols: Uint32Array[];
      out: Uint32Array[];
      /** Distinct occupied rows across all four limbs, including any cancellations. */
      rows?: readonly number[];
    }
  | ({
      kind: 'air';
      n: number;
      weights: Q[];
      cols: Uint32Array[];
      out: Uint32Array[];
      inverse: (i: number) => number;
      block: number;
    } & (
      | { bytecode: Uint32Array; constraints: number[] }
      | {
          fixed: number;
          step: number;
          coefficients: Q[][];
          shift: Q;
          previous: (i: number) => number;
        }
    ))
  | {
      kind: 'quotient';
      n: number;
      groups: SampleGroup[];
      xTwiddles: Uint32Array;
      yTwiddles: Uint32Array;
      cols: Uint32Array[];
      out: Uint32Array;
    }
  | {
      kind: 'fold';
      n: number;
      hasCircle: boolean;
      alpha: Q;
      alpha2: Q;
      line: Uint32Array;
      circle: Uint32Array;
      x: Uint32Array;
      y: Uint32Array;
      out: Uint32Array;
      frontier: Uint8Array;
    };
export interface SampleGroup {
  cols: number[];
  weights: Q[];
  power: Q;
  slope: Q;
  intercept: Q;
  x: Q;
  y: Q;
}
export interface SampleColumn {
  poly: Uint32Array;
  /** Present only for a column evaluated on the device. */
  blocks?: Uint32Array;
}
export interface Grind {
  kind: 'grind';
  n: number;
  bits: number;
  digest: Uint8Array;
  nonce?: bigint;
}
export type Job =
  | Arithmetic
  | Grind
  // The destination is zero from prefix onward when interpolation merges
  // contributions in ascending order of height.
  | { kind: 'sum'; src: Uint32Array; dst: Uint32Array; domain?: Domain; prefix?: number }
  | { kind: 'sample'; low: Q[]; columns: SampleColumn[] }
  | { kind: 'release'; cols: Uint32Array[] }
  | { kind: 'host'; cols: Uint32Array[] }
  | { kind: 'open'; max: number; qs: number[] }
  | { kind: 'tree'; args: TreeArgs }
  | { kind: 'transform'; args: Transform };
export type Plan<T> = Generator<Job, T, Tree | Extended | boolean>;

export function* commitTree(...args: TreeArgs): Plan<Tree> {
  const result = yield { kind: 'tree', args };
  if (!(result instanceof Tree)) throw Error('expected tree');
  return result;
}
export function* extend(args: Transform): Plan<Extended> {
  const result = yield { kind: 'transform', args };
  if (typeof result === 'boolean' || result instanceof Tree) throw Error('expected extension');
  return result;
}
export function execute(job: Job) {
  switch (job.kind) {
    case 'sum':
    case 'sample':
    case 'grind':
    case 'release':
    case 'open':
    case 'host':
    case 'scan':
    case 'air':
    case 'quotient':
    case 'fold':
      return false;
    case 'tree':
      return Tree.commit(...job.args);
    case 'transform': {
      const packed = extendColumns(job.args);
      if (packed) return packed;
      const { columns, from, to } = job.args;
      const coefficients = columns.map((v) => (from ? from.transform(v, true) : v));
      return { coefficients, evals: coefficients.map((v) => to.transform(v, false)) };
    }
  }
}
/** Synchronous schedulers can fetch query-dependent public data at opening time. */
export function run<T>(plan: Plan<T>, open?: (qs: number[], max: number) => void): T {
  let step = plan.next();
  while (!step.done) {
    const job = step.value;
    if (job.kind === 'open') open?.(job.qs, job.max);
    step = plan.next(execute(job));
  }
  return step.value;
}

export function* tryArithmetic(job: Arithmetic | Extract<Job, { kind: 'sum' }>): Plan<boolean> {
  return (yield job) === true;
}
