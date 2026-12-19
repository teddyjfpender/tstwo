import { compile } from '../stark/air';
import { Domain, box, doubleX, doubleBaseX, inv, scale, unbox } from '../stark/math';
import { QM31 } from '../fields/qm31';
import type { BaseField } from '../fields/m31';
import type { SecureField } from '../fields/qm31';
import type { CirclePoint } from '../circle';
import { TreeVec } from '../pcs/utils';
import type { ColumnVec } from '../fri';
import type { Component, ComponentProver, Trace } from '../air';
import type { ColumnOps } from '../backend';
import type { PointEvaluationAccumulator, DomainEvaluationAccumulator } from '../air/accumulator';

/**
 * Core trait for evaluating constraints at a single row.
 * This is a 1:1 port of the Rust EvalAtRow trait.
 */
export interface EvalAtRow {
  /** The field type holding values of columns for the component */
  F?: any; // Will be bound to specific field types

  /** Extension field type for security */
  EF?: any; // Will be bound to specific extension field types

  /**
   * Returns the next mask value for the first interaction at offset 0.
   */
  nextTraceMask(): any; // Returns F type

  /**
   * Adds a constraint to the evaluation.
   */
  addConstraint(constraint: any): void; // Takes EF type
}

/**
 * Framework evaluation trait for components.
 * This is a 1:1 port of the Rust FrameworkEval trait.
 */
export interface FrameworkEval {
  logSize(): number;
  maxConstraintLogDegreeBound(): number;
  evaluate<E extends EvalAtRow>(evaluator: E): E;
}

/**
 * A component defined solely in terms of the constraints framework.
 * This provides implementations for Component and ComponentProver traits.
 */
export class FrameworkComponent<E extends FrameworkEval> implements Component, ComponentProver<any> {
  private constructor(
    private evaluator: E,
    private claimedSum: SecureField,
    private traceLocations?: TreeVec<any>,
    private preprocessedIndices?: number[],
  ) {}

  /**
   * Creates a new FrameworkComponent with proper validation.
   * This follows the private constructor pattern for world-leading API hygiene.
   */
  static create<E extends FrameworkEval>(
    evaluator: E,
    claimedSum: SecureField,
    traceLocations?: TreeVec<any>,
    preprocessedIndices?: number[],
  ): FrameworkComponent<E> {
    if (!evaluator) {
      throw new Error('FrameworkComponent: evaluator is required');
    }
    if (!claimedSum) {
      throw new Error('FrameworkComponent: claimedSum is required');
    }

    return new FrameworkComponent(
      evaluator,
      claimedSum,
      traceLocations || TreeVec.new([[], []]),
      preprocessedIndices || [],
    );
  }

  // Component interface implementation
  private program() {
    // Legacy FrameworkEval exposes F and EF as type markers. Its arithmetic
    // runs on the same expression recorder as the byte-oriented prover.
    return compile(this.evaluator);
  }

  nConstraints(): number {
    return this.program().constraints.length;
  }

  maxConstraintLogDegreeBound(): number {
    return this.evaluator.maxConstraintLogDegreeBound();
  }

  traceLogDegreeBounds(): TreeVec<ColumnVec<number>> {
    const { offsets, log } = this.program();
    return TreeVec.new([[], offsets.map(() => log)]);
  }

  maskPoints(point: CirclePoint<SecureField>): TreeVec<ColumnVec<CirclePoint<SecureField>[]>> {
    return TreeVec.new([[], this.program().offsets.map(() => [point])]);
  }

  preprocessedColumnIndices(): ColumnVec<number> {
    return this.preprocessedIndices || [];
  }

  evaluateConstraintQuotientsAtPoint(
    point: CirclePoint<SecureField>,
    mask: TreeVec<ColumnVec<SecureField[]>>,
    evaluationAccumulator: PointEvaluationAccumulator,
  ): void {
    const program = this.program();
    const values = mask.get(1).map((column) => column.map(unbox));
    let x = unbox(point.x);
    for (let i = 1; i < program.log; i++) x = doubleX(x);
    const divisor = box(x).inverse();
    for (const v of program.secure(values)) evaluationAccumulator.accumulate(box(v).mul(divisor));
  }

  // ComponentProver interface implementation
  evaluateConstraintQuotientsOnDomain(
    trace: Trace<any>,
    evaluationAccumulator: DomainEvaluationAccumulator<any>,
  ): void {
    const program = this.program();
    const { comp, log, constraints } = program;
    const domain = new Domain(comp);
    const polynomials = trace.polys.get(1);
    if (polynomials.length !== program.offsets.length) throw new Error('trace width mismatch');
    const columns = polynomials.map((poly) =>
      domain.transform(
        Uint32Array.from(poly.coeffs, (v) => v.value),
        false,
      ),
    );
    const acc = evaluationAccumulator.columns([[comp, constraints.length]])[0]!;
    const weights = acc.randomCoeffPowers.slice().reverse().map(unbox);
    for (let i = 0; i < domain.x.length; i++) {
      let x = domain.x[i]!;
      for (let j = 1; j < log; j++) x = doubleBaseX(x);
      const values = program.base((col) => columns[col]![i]!);
      let sum = QM31.zero();
      for (let j = 0; j < constraints.length; j++)
        sum = sum.add(box(scale(weights[j]!, values[constraints[j]!]!)));
      acc.accumulate(i, box(scale(unbox(sum), inv(x))));
    }
  }

  /**
   * Gets the underlying evaluator.
   */
  getEvaluator(): E {
    return this.evaluator;
  }

  /**
   * Gets the claimed sum.
   */
  getClaimedSum(): SecureField {
    return this.claimedSum;
  }
}
