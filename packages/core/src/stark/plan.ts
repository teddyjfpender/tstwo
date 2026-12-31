import { extendColumns } from './accelerator';
import { Tree } from './merkle';
import type { Domain, Q } from './math';

export type TreeArgs = ConstructorParameters<typeof Tree>;
export type Transform = { columns: readonly Uint32Array[]; from?: Domain; to: Domain };
export type Extended = { coefficients: Uint32Array[]; evals: Uint32Array[] };
export type Arithmetic =
  | { kind: 'scan'; n: number; shift: Q; cols: Uint32Array[]; out: Uint32Array[] }
  | {
      kind: 'air';
      n: number;
      fixed: number;
      step: number;
      coefficients: Q[][];
      weights: Q[];
      shift: Q;
      cols: Uint32Array[];
      out: Uint32Array[];
      inverse: (i: number) => number;
      previous: (i: number) => number;
      block: number;
    }
  | {
      kind: 'quotient';
      n: number;
      groups: SampleGroup[];
      x: Uint32Array;
      y: Uint32Array;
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
export type Job =
  | Arithmetic
  | { kind: 'sum'; src: Uint32Array; dst: Uint32Array; domain?: Domain }
  | { kind: 'sample'; poly: Uint32Array; low: Q[]; blocks: Uint32Array }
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
    case 'release':
    case 'open':
    case 'host':
    case 'scan':
    case 'air':
    case 'quotient':
    case 'fold':
      return false;
    case 'tree':
      return new Tree(...job.args);
    case 'transform': {
      const packed = extendColumns(job.args);
      if (packed) return packed;
      const { columns, from, to } = job.args;
      const coefficients = columns.map((v) => (from ? from.transform(v, true) : v));
      return { coefficients, evals: coefficients.map((v) => to.transform(v, false)) };
    }
  }
}
export function run<T>(plan: Plan<T>): T {
  let step = plan.next();
  while (!step.done) step = plan.next(execute(step.value));
  return step.value;
}

export function* tryArithmetic(job: Arithmetic | Extract<Job, { kind: 'sample' | 'sum' }>): Plan<boolean> {
  return (yield job) === true;
}
