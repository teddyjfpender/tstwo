import type { MultivariatePolyOracle } from './sumcheck';
import { UnivariatePoly, lift, foldMleEvals } from './utils';
import { QM31 as SecureField } from '../fields/qm31';
import { M31 } from '../fields/m31';
import type { Field } from '../fields/fields';

/**
 * Multilinear Extension stored as evaluations of a multilinear polynomial over the boolean
 * hypercube in bit-reversed order.
 */
export class Mle<F extends Field<F>> {
  private evals: F[];

  /**
   * Creates a [`Mle`] from evaluations of a multilinear polynomial on the boolean hypercube.
   * @throws Error if the number of evaluations is not a power of two.
   */
  constructor(evals: F[]) {
    if (evals.length === 0 || (evals.length & (evals.length - 1)) !== 0) {
      throw new Error('Number of evaluations must be a power of two');
    }
    this.evals = [...evals];
  }

  intoEvals(): F[] {
    return [...this.evals];
  }

  nVariables(): number {
    if (this.evals.length === 0) {
      return 0; // 0-variable MLE (constant)
    }
    return Math.log2(this.evals.length);
  }

  len(): number {
    return this.evals.length;
  }

  /** Get evaluation at index. */
  at(index: number): F {
    const value = this.evals[index];
    if (value === undefined) {
      throw new Error(`Index ${index} out of bounds`);
    }
    return value;
  }

  /** Set evaluation at index. */
  set(index: number, value: F): void {
    if (index < 0 || index >= this.evals.length) {
      throw new Error(`Index ${index} out of bounds`);
    }
    this.evals[index] = value;
  }

  /** Get a slice of evaluations. */
  slice(start: number, end?: number): F[] {
    return this.evals.slice(start, end);
  }

  /** Evaluates the multilinear polynomial at `point`. */
  evalAtPoint(point: SecureField[]): SecureField {
    if (point.length !== this.nVariables()) throw RangeError('wrong MLE dimension');
    const values = this.evals.map(lift);
    let half = values.length;
    for (const coordinate of point) {
      half /= 2;
      for (let i = 0; i < half; i++)
        values[i] = foldMleEvals(coordinate, values[i]!, values[i + half]!);
    }
    return values[0]!;
  }

  fixFirstVariable(assignment: SecureField): Mle<SecureField> {
    if (this.len() === 1) throw RangeError('constant MLE');
    const half = this.len() / 2;
    return new Mle(Array.from({ length: half }, (_, i) =>
      foldMleEvals(assignment, this.evals[i]!, this.evals[i + half]!)));
  }

  clone(): Mle<F> {
    return new Mle([...this.evals]);
  }
}

/** MLE implementation for SecureField that implements MultivariatePolyOracle. */
export class SecureMle extends Mle<SecureField> implements MultivariatePolyOracle {
  sumAsPolyInFirstVariable(claim: SecureField): UnivariatePoly<SecureField> {
    const x0 = SecureField.zero();
    const x1 = SecureField.one();

    // Sum the first half (when x_0 = 0)
    const halfLen = this.len() / 2;
    let y0 = SecureField.zero();
    for (let i = 0; i < halfLen; i++) {
      y0 = y0.add(this.at(i));
    }

    // The second half sum (when x_0 = 1) can be computed from claim
    const y1 = claim.sub(y0);

    return UnivariatePoly.interpolateLagrange([x0, x1], [y0, y1]);
  }

  fixFirstVariable(challenge: SecureField): SecureMle {
    return new SecureMle(super.fixFirstVariable(challenge).intoEvals());
  }
}
