import type { M31 } from '../../fields/m31';
import type { CpuBackend } from '../../backend/cpu';
import type { CircleDomain } from "./domain";
import type { BitReversedOrder } from "./evaluation";
import { CircleEvaluation } from "./evaluation";
import type { CirclePoly } from "./poly";
import type { PolyOps } from "./ops";
import type { ColumnOps } from "../../backend";
import type { TwiddleTree } from "../twiddles";
import { QM31 } from "../../fields/qm31";
import { SecureColumnByCoords } from "../../fields/secure_columns";

export const SECURE_EXTENSION_DEGREE = 4;

export class SecureCirclePoly<B extends ColumnOps<M31>> {
  constructor(public polys: [CirclePoly<B>, CirclePoly<B>, CirclePoly<B>, CirclePoly<B>]) {}

  evalAtPoint(point: Parameters<CirclePoly<B>["evalAtPoint"]>[0]) {
    return QM31.from_partial_evals(this.evalColumnsAtPoint(point) as [QM31, QM31, QM31, QM31]);
  }

  evalColumnsAtPoint(point: Parameters<CirclePoly<B>["evalAtPoint"]>[0]) {
    return this.polys.map((p) => p.evalAtPoint(point));
  }

  logSize(): number {
    return this.polys[0].logSize();
  }

  evaluateWithTwiddles(domain: CircleDomain, twiddles?: TwiddleTree<B, unknown>): SecureEvaluation<B, BitReversedOrder> {
    const evaluations = this.polys.map((p) => p.evaluateWithTwiddles(domain, twiddles));
    const columns = evaluations.map(evaluation => evaluation.values);

    return new SecureEvaluation(domain, new SecureColumnByCoords<B>(columns));
  }

  intoCoordinatePolys(): [CirclePoly<B>, CirclePoly<B>, CirclePoly<B>, CirclePoly<B>] {
    return this.polys;
  }
}

export class SecureEvaluation<B extends ColumnOps<M31>, EvalOrder> {
  constructor(public domain: CircleDomain, public values: SecureColumnByCoords<B>, private _evalOrder?: EvalOrder) {
    if (domain.size() !== values.len()) {
      throw new Error("SecureEvaluation: size mismatch");
    }
  }

  /**
   * Creates a new SecureEvaluation.
   * Static factory method to match Rust implementation.
   */
  static new<B extends ColumnOps<M31>, EvalOrder>(
    domain: CircleDomain,
    values: SecureColumnByCoords<B>
  ): SecureEvaluation<B, EvalOrder> {
    return new SecureEvaluation<B, EvalOrder>(domain, values);
  }

  intoCoordinateEvals() {
    const { domain, values } = this;
    return values.columns.map(c => new CircleEvaluation<B, M31, EvalOrder>(domain, c));
  }

  toCpu(): SecureEvaluation<CpuBackend, EvalOrder> {
    return new SecureEvaluation(this.domain, this.values.to_cpu(), this._evalOrder);
  }

  interpolateWithTwiddles(twiddles?: TwiddleTree<B, unknown>): SecureCirclePoly<B> {
    const domain = this.domain;
    const cols = this.values.columns;
    const polys = cols.map(c =>
      new CircleEvaluation<B, M31, BitReversedOrder>(domain, c).interpolateWithTwiddles(twiddles),
    );
    return new SecureCirclePoly<B>([polys[0]!, polys[1]!, polys[2]!, polys[3]!]);
  }
}
