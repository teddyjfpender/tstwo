/**
 * Accumulators for a random linear combination of circle polynomials.
 * Given N polynomials, u_0(P), ... u_{N-1}(P), and a random alpha, the combined polynomial is
 * defined as
 * f(p) = sum_i alpha^{N-1-i} u_i(P).
 */

import { M31, type BaseField } from '../fields/m31';
import type { CirclePoint } from '../circle';
import { QM31, type SecureField } from '../fields/qm31';
import type { Backend, ColumnOps } from '../backend';
import { SecureColumnByCoords } from '../fields/secure_columns';
import { CanonicCoset } from '../poly/circle/canonic';
import type { BitReversedOrder } from '../poly/circle/evaluation';
import { CircleEvaluation } from '../poly/circle/evaluation';
import { CirclePoly, SecureCirclePoly } from '../poly/circle';

/**
 * Accumulates N evaluations of u_i(P0) at a single point.
 * Computes f(P0), the combined polynomial at that point.
 * For n accumulated evaluations, the i'th evaluation is multiplied by alpha^(N-1-i).
 *
 * This is a 1:1 port of the Rust PointEvaluationAccumulator.
 *
 */
export class PointEvaluationAccumulator {
  private constructor(
    private readonly randomCoeff: SecureField,
    private accumulation: SecureField
  ) {
    // Validate inputs
    if (!randomCoeff || !accumulation) {
      throw new Error('PointEvaluationAccumulator: invalid field elements');
    }
  }

  /**
   * Creates a new accumulator.
   * `randomCoeff` should be a secure random field element, drawn from the channel.
   * **API hygiene:** Static factory method instead of direct constructor access
   */
  static new(randomCoeff: SecureField): PointEvaluationAccumulator {
    return new PointEvaluationAccumulator(randomCoeff, QM31.zero());
  }

  /** Accumulates u_i(P0), a polynomial evaluation at a P0 in reverse order. */
  accumulate(evaluation: SecureField): void {
    this.accumulation = this.accumulation.mul(this.randomCoeff).add(evaluation);
  }

  /** Finalize the accumulation and return the result. */
  finalize(): SecureField {
    return this.accumulation;
  }

  getCurrentAccumulation(): SecureField {
    return this.accumulation;
  }
}

/**
 * Accumulates evaluations of u_i(P), each at an evaluation domain of the size of that polynomial.
 * Computes the coefficients of f(P).
 *
 * This is a 1:1 port of the Rust DomainEvaluationAccumulator.
 *
 */
export class DomainEvaluationAccumulator<B extends ColumnOps<BaseField>> {
  private constructor(
    private randomCoeffPowers: SecureField[],
    /**
     * Accumulated evaluations for each log_size.
     * Each `sub_accumulation` holds the sum over all columns i of that log_size, of
     * `evaluation_i * alpha^(N - 1 - i)`
     * where `N` is the total number of evaluations.
     */
    private readonly subAccumulations: Array<SecureColumnByCoords<B> | null>
  ) {
    // Validate inputs
    if (!Array.isArray(randomCoeffPowers) || !Array.isArray(subAccumulations)) {
      throw new Error('DomainEvaluationAccumulator: invalid input arrays');
    }
  }

  /**
   * Creates a new accumulator.
   * `randomCoeff` should be a secure random field element, drawn from the channel.
   * `maxLogSize` is the maximum log_size of the accumulated evaluations.
   * **API hygiene:** Static factory method instead of direct constructor access
   */
  static new<B extends ColumnOps<BaseField>>(
    randomCoeff: SecureField,
    maxLogSize: number,
    totalColumns: number,
    backend: B
  ): DomainEvaluationAccumulator<B> {
    // Generate powers of the random coefficient
    const randomCoeffPowers = DomainEvaluationAccumulator.generateSecurePowers(
      randomCoeff,
      totalColumns
    );

    // Initialize sub-accumulations array
    const subAccumulations: Array<SecureColumnByCoords<B> | null> =
      new Array<SecureColumnByCoords<B> | null>(maxLogSize + 1).fill(null);

    return new DomainEvaluationAccumulator(randomCoeffPowers, subAccumulations);
  }

  /**
   * Gets accumulators for some sizes.
   * `nColsPerSize` is an array of pairs (logSize, nCols).
   * For each entry, a ColumnAccumulator is returned, expecting to accumulate `nCols`
   * evaluations of size `logSize`.
   */
  columns<const N extends number>(
    nColsPerSize: Array<[number, number]>
  ): ColumnAccumulator<B>[] {
    // Validate that log sizes are unique
    const logSizes = nColsPerSize.map(([logSize]) => logSize);
    const uniqueLogSizes = new Set(logSizes);
    if (uniqueLogSizes.size !== logSizes.length) {
      throw new Error('DomainEvaluationAccumulator.columns: duplicate log sizes not allowed');
    }

    const result: ColumnAccumulator<B>[] = [];

    for (const [logSize, nCols] of nColsPerSize) {
      if (logSize < 0 || logSize >= this.subAccumulations.length) {
        throw new Error(`DomainEvaluationAccumulator.columns: invalid log_size ${logSize}`);
      }

      // Extract random coefficients for this column group
      if (this.randomCoeffPowers.length < nCols) {
        throw new Error('DomainEvaluationAccumulator.columns: not enough random coefficients');
      }

      const randomCoeffs = this.randomCoeffPowers.splice(-nCols, nCols);

      // Get or create the sub-accumulation for this log size
      if (!this.subAccumulations[logSize]) {
        this.subAccumulations[logSize] = SecureColumnByCoords.zeros(1 << logSize);
      }

      const col = this.subAccumulations[logSize]!;
      result.push(new ColumnAccumulator(randomCoeffs, col));
    }

    return result;
  }

  logSize(): number {
    return this.subAccumulations.length - 1;
  }

  /** Computes f(P) as coefficients. */
  finalize(): SecureCirclePoly<B> {
    if (this.randomCoeffPowers.length !== 0) {
      throw new Error('DomainEvaluationAccumulator.finalize: not all random coefficients were used');
    }

    // The circle basis is nested. Add shorter coefficient prefixes directly,
    // avoiding a forward transform and leaving the accumulated values intact.
    const combine = (coordinate: number) => {
      let sum: M31[] | undefined;
      for (let log = this.logSize(); log >= 0; log--) {
        const values = this.subAccumulations[log]?.columns[coordinate];
        if (!values) continue;
        const coefficients = log === 0 ? values.slice() :
          new CircleEvaluation<B, M31, BitReversedOrder>(
            CanonicCoset.new(log).circleDomain(), values
          ).interpolate().coeffs;
        if (!sum) sum = coefficients;
        else for (let i = 0; i < coefficients.length; i++)
          sum[i] = sum[i]!.add(coefficients[i]!);
      }
      return new CirclePoly<B>(sum ?? new Array<M31>(2 ** this.logSize()).fill(M31.zero()));
    };
    return new SecureCirclePoly([combine(0), combine(1), combine(2), combine(3)]);
  }

  static generateSecurePowers(felt: SecureField, nPowers: number): SecureField[] {
    const powers: SecureField[] = [];
    let current = QM31.one();

    for (let i = 0; i < nPowers; i++) {
      powers.push(current);
      current = current.mul(felt);
    }

    return powers;
  }
}

/**
 * A domain accumulator for polynomials of a single size.
 */
export class ColumnAccumulator<B extends ColumnOps<BaseField>> {
  /**
   * Constructor for ColumnAccumulator.
   * Note: This is public as it's used internally by DomainEvaluationAccumulator
   */
  constructor(
    public readonly randomCoeffPowers: SecureField[],
    public readonly col: SecureColumnByCoords<B>
  ) {
    // Validate inputs
    if (!Array.isArray(randomCoeffPowers) || !col) {
      throw new Error('ColumnAccumulator: invalid inputs');
    }
  }

  /**
   * Accumulate a value at a specific index.
   * **Type safety:** Validates index bounds
   */
  accumulate(index: number, evaluation: SecureField): void {
    if (index < 0 || index >= this.col.len()) {
      throw new Error(`ColumnAccumulator.accumulate: index ${index} out of bounds (length: ${this.col.len()})`);
    }

    const currentValue = this.col.at(index);
    const newValue = currentValue.add(evaluation);
    this.col.set(index, newValue);
  }
}
