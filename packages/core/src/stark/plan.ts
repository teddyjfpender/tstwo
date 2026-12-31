import { Tree } from './merkle';
import type { Domain } from './math';

export type TreeArgs = ConstructorParameters<typeof Tree>;
export type Transform = { columns: readonly Uint32Array[]; from?: Domain; to: Domain };
export type Extended = { coefficients: Uint32Array[]; evals: Uint32Array[] };
export type Job = TreeArgs | Transform;
export type Plan<T> = Generator<Job, T, Tree | Extended>;

export function* commitTree(...args: TreeArgs): Plan<Tree> {
  return (yield args) as Tree;
}
export function execute(job: Job) {
  if (Array.isArray(job)) return new Tree(...job);
  const { columns, from, to } = job;
  const coefficients = columns.map(v => from ? from.transform(v, true) : v);
  return { coefficients, evals: coefficients.map(v => to.transform(v, false)) };
}
export function run<T>(plan: Plan<T>): T {
  let step = plan.next();
  while (!step.done) step = plan.next(execute(step.value));
  return step.value;
}
