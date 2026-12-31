import { QM31 } from "../../fields/qm31";
import { Domain, basis, box, check, sample, unbox } from "../../stark/math";
import type { CircleDomain } from "./domain";
import { CircleEvaluation, type BitReversedOrder } from "./evaluation";
import type { ColumnOps } from "./evaluation";
import type { PolyOps } from "./ops";
import type { TwiddleTree } from "../twiddles";
import { M31 as BaseField } from "../../fields/m31";

/** A polynomial defined on a CircleDomain. */
type Point = { x: BaseField | QM31; y: BaseField | QM31 };
type Hooks<B extends ColumnOps<BaseField>> = {
  eval_at_point?(p: CirclePoly<B>, point: Point): QM31;
  extend?(p: CirclePoly<B>, log: number): CirclePoly<B>;
  precomputeTwiddles?(coset: CircleDomain['halfCoset']): TwiddleTree<B, unknown>;
  evaluate?(p: CirclePoly<B>, domain: CircleDomain, tw?: TwiddleTree<B, unknown>): CircleEvaluation<B, BaseField, BitReversedOrder>;
};

export class CirclePoly<B extends ColumnOps<BaseField>> {
  coeffs: BaseField[];
  private logSizeValue: number;

  constructor(coeffs: BaseField[]) {
    if (coeffs.length === 0 || (coeffs.length & (coeffs.length - 1)) !== 0) {
      throw new Error("coeffs length must be a power of two");
    }
    this.coeffs = coeffs;
    this.logSizeValue = Math.log2(coeffs.length);
  }

  static new<B extends ColumnOps<BaseField>>(coeffs: BaseField[]): CirclePoly<B> {
    return new CirclePoly<B>(coeffs);
  }

  logSize(): number {
    return this.logSizeValue;
  }

  /** Alias for Rust-style `log_size` method name. */
  log_size(): number {
    return this.logSize();
  }

  private get hooks() { return this.constructor as Hooks<B>; }
  evalAtPoint(point: Point): QM31 {
    if (this.hooks.eval_at_point) return this.hooks.eval_at_point(this, point);
    const lift = (x: BaseField | QM31) => unbox(x instanceof BaseField ? QM31.from(x) : x);
    const terms = basis({x: lift(point.x), y: lift(point.y)}, this.logSize());
    return box(sample(this.words(), terms));
  }

  private words(): Uint32Array {
    return Uint32Array.from(this.coeffs, v => {
      check(v instanceof BaseField, "expected M31 coefficients");
      return v.value;
    });
  }

  extend(logSize: number): CirclePoly<B> {
    if (this.hooks.extend) return this.hooks.extend(this, logSize);
    check(Number.isInteger(logSize) && logSize >= this.logSize() && logSize <= 30, "invalid extension");
    const coeffs = this.coeffs.slice();
    while (coeffs.length < 2 ** logSize) coeffs.push(BaseField.ZERO);
    return new CirclePoly<B>(coeffs);
  }

  evaluateWithTwiddles(domain: CircleDomain, twiddles?: TwiddleTree<B, unknown>) {
    if (this.hooks.evaluate) return this.hooks.evaluate(this, domain, twiddles);
    check(domain.isCanonic(), "expected a canonical circle domain");
    const values = new Domain(domain.logSize()).transform(this.words(), false);
    return new CircleEvaluation<B, BaseField, BitReversedOrder>(domain, Array.from(values, BaseField.from_u32_unchecked));
  }

  /** Check if the polynomial lies in the FFT space of size `2^logFftSize`. */
  evaluate(domain: CircleDomain) {
    return this.evaluateWithTwiddles(domain, this.hooks.precomputeTwiddles?.(domain.halfCoset));
  }

  private zeroTail(start: number) {
    for (let i = start; i < this.coeffs.length; i++)
      if (!this.coeffs[i]!.isZero()) return false;
    return true;
  }
  isInFftSpace(log: number) { return this.zeroTail(2 ** log); }
  isInFriSpace(log: number) { return this.zeroTail(2 ** log + 1); }
}
