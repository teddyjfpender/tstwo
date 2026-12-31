import { Tree } from './merkle';
import type { Domain } from './math';

export type TreeArgs = ConstructorParameters<typeof Tree>;
export type Transform = { columns: readonly Uint32Array[]; from?: Domain; to: Domain };
export type Extended = { coefficients: Uint32Array[]; evals: Uint32Array[] };
export type Job =
  | { kind: 'tree'; args: TreeArgs }
  | { kind: 'transform'; args: Transform };
export type Plan<T> = Generator<Job, T, Tree | Extended>;

export function* commitTree(...args: TreeArgs): Plan<Tree> {
  const result = yield { kind: 'tree', args };
  if (!(result instanceof Tree)) throw Error('expected tree');
  return result;
}
export function* extend(args: Transform): Plan<Extended> {
  const result = yield { kind: 'transform', args };
  if (result instanceof Tree) throw Error('expected extension');
  return result;
}
export function execute(job: Job) {
  switch (job.kind) {
    case 'tree': return new Tree(...job.args);
    case 'transform': {
      const { columns, from, to } = job.args;
      const coefficients = columns.map(v => from ? from.transform(v, true) : v);
      return { coefficients, evals: coefficients.map(v => to.transform(v, false)) };
    }
  }
}
export function run<T>(plan: Plan<T>): T {
  let step = plan.next();
  while (!step.done) step = plan.next(execute(step.value));
  return step.value;
}
