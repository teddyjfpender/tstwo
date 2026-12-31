import { M31 } from '../fields/m31';
import { QM31 } from '../fields/qm31';
import type { ColumnVec } from '../fri';
import { FrameworkComponent } from '../constraint_framework';
import type { FrameworkEval, EvalAtRow } from '../constraint_framework';
import type { TreeVec } from '../pcs/utils';
import { CanonicCoset } from '../poly/circle';
import { CircleEvaluation } from '../poly/circle/evaluation';
import type { BitReversedOrder } from '../poly/circle/evaluation';
import type { SimdBackend } from '../backend/simd';
export interface FibInput {
  a: M31;
  b: M31;
}
export class WideFibonacciEval implements FrameworkEval {
  constructor(
    private logNRows: number,
    private sequenceLength: number = 100
  ) {
    if (logNRows < 0) {
      throw new Error('WideFibonacciEval: logNRows must be non-negative');
    }
    if (sequenceLength < 2) {
      throw new Error('WideFibonacciEval: sequenceLength must be at least 2');
    }
  }
  static create(logNRows: number, sequenceLength: number = 100): WideFibonacciEval {
    return new WideFibonacciEval(logNRows, sequenceLength);
  }
  logSize(): number {
    return this.logNRows;
  }
  maxConstraintLogDegreeBound(): number {
    return this.logNRows + 1;
  }
  evaluate<E extends EvalAtRow>(evaluator: E): E {
    let a = evaluator.nextTraceMask();
    let b = evaluator.nextTraceMask();
    for (let i = 2; i < this.sequenceLength; i++) {
      const c = evaluator.nextTraceMask();
      const constraint = c.sub(a.square().add(b.square()));
      evaluator.addConstraint(constraint);
      a = b;
      b = c;
    }
    return evaluator;
  }
  getSequenceLength(): number {
    return this.sequenceLength;
  }
}
export class WideFibonacciComponent {
  private component: FrameworkComponent<WideFibonacciEval>;
  private constructor(component: FrameworkComponent<WideFibonacciEval>) {
    this.component = component;
  }
  static create(
    logNRows: number,
    sequenceLength: number = 100,
    claimedSum: QM31 = QM31.zero()
  ): WideFibonacciComponent {
    const evaluator = WideFibonacciEval.create(logNRows, sequenceLength);
    const component = FrameworkComponent.create(evaluator, claimedSum);
    return new WideFibonacciComponent(component);
  }
  nConstraints(): number {
    const sequenceLength = this.component.getEvaluator().getSequenceLength();
    return sequenceLength - 2;
  }
  maxConstraintLogDegreeBound(): number {
    return this.component.maxConstraintLogDegreeBound();
  }
  traceLogDegreeBounds(): TreeVec<ColumnVec<number>> {
    return this.component.traceLogDegreeBounds();
  }
  getComponent(): FrameworkComponent<WideFibonacciEval> {
    return this.component;
  }
  getEvaluator(): WideFibonacciEval {
    return this.component.getEvaluator();
  }
}
export function generateTrace(
  logSize: number,
  inputs: FibInput[]
): ColumnVec<CircleEvaluation<SimdBackend, M31, BitReversedOrder>> {
  const sequenceLength = 100;
  const size = 1 << logSize;
  const trace: M31[][] = [];
  for (let i = 0; i < sequenceLength; i++) {
    trace.push(new Array<M31>(size).fill(M31.zero()));
  }
  for (let vecIndex = 0; vecIndex < inputs.length; vecIndex++) {
    const input = inputs[vecIndex]!;
    let a = input.a;
    let b = input.b;
    trace[0]![vecIndex] = a;
    trace[1]![vecIndex] = b;
    for (let seqIndex = 2; seqIndex < sequenceLength; seqIndex++) {
      const newValue = a.square().add(b.square());
      trace[seqIndex]![vecIndex] = newValue;
      a = b;
      b = newValue;
    }
  }
  const domain = CanonicCoset.new(logSize).circleDomain();
  return trace.map(column => {
    return new CircleEvaluation(domain, column);
  });
}
export function generateTestTrace(logNInstances: number): ColumnVec<CircleEvaluation<SimdBackend, M31, BitReversedOrder>> {
  const nInstances = 1 << logNInstances;
  const inputs: FibInput[] = [];
  for (let i = 0; i < nInstances; i++) {
    inputs.push({
      a: M31.one(),
      b: M31.from(i)
    });
  }
  return generateTrace(logNInstances, inputs);
}
export function fibonacciConstraintEvaluator(logNRows: number): WideFibonacciEval {
  return WideFibonacciEval.create(logNRows, 100);
}
