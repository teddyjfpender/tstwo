import { QM31 } from "../../fields/qm31";
import { Domain, basis, box, check, sample, unbox } from "../../stark/math";
import type { CircleDomain } from "./domain";
import { CircleEvaluation, type BitReversedOrder } from "./evaluation";
import type { ColumnOps } from "./evaluation";
import type { PolyOps } from "./ops";
import { TwiddleTree } from "../twiddles";
import { M31 as BaseField } from "../../fields/m31";

/** A polynomial defined on a CircleDomain. */
export class CirclePoly<B extends ColumnOps<any>> {
  coeffs: any[]; // TODO: use proper Col<B, BaseField>
  private logSizeValue: number;

  constructor(coeffs: any[]) {
    if (coeffs.length === 0 || (coeffs.length & (coeffs.length - 1)) !== 0) {
      throw new Error("coeffs length must be a power of two");
    }
    this.coeffs = coeffs;
    this.logSizeValue = Math.log2(coeffs.length);
  }

  static new<B extends ColumnOps<any>>(coeffs: any[]): CirclePoly<B> {
    return new CirclePoly<B>(coeffs);
  }

  logSize(): number {
    return this.logSizeValue;
  }

  /** Alias for Rust-style `log_size` method name. */
  log_size(): number {
    return this.logSize();
  }

  evalAtPoint(point: any): any {
    const BClass: any = (this.constructor as any);
    if (BClass.eval_at_point) return BClass.eval_at_point(this, point);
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
    const BClass: any = (this.constructor as any);
    if (BClass.extend) return BClass.extend(this, logSize);
    check(Number.isInteger(logSize) && logSize >= this.logSize() && logSize <= 30, "invalid extension");
    const coeffs = this.coeffs.slice();
    while (coeffs.length < 2 ** logSize) coeffs.push(BaseField.ZERO);
    return new CirclePoly<B>(coeffs);
  }

  evaluate(domain: any): any {
    const BClass: any = (this.constructor as any);
    if (!BClass.evaluate) return this.evaluateCanonical(domain);
    const tw = BClass.precomputeTwiddles(domain.halfCoset);
    return BClass.evaluate(this, domain, tw);
  }

  evaluateWithTwiddles(domain: any, twiddles: TwiddleTree<B, any>): any {
    const BClass: any = (this.constructor as any);
    return BClass.evaluate ? BClass.evaluate(this, domain, twiddles) : this.evaluateCanonical(domain);
  }

  private evaluateCanonical(domain: CircleDomain) {
    check(domain.isCanonic(), "expected a canonical circle domain");
    const values = new Domain(domain.logSize()).transform(this.words(), false);
    return new CircleEvaluation<ColumnOps<BaseField>, BaseField, BitReversedOrder>(domain, Array.from(values, BaseField.from_u32_unchecked));
  }

  /** Check if the polynomial lies in the FFT space of size `2^logFftSize`. */
  isInFftSpace(logFftSize: number): boolean {
    const coeffs = [...this.coeffs];
    while (coeffs.length > 0 && typeof coeffs[coeffs.length - 1].isZero === "function" && coeffs[coeffs.length - 1].isZero()) {
      coeffs.pop();
    }
    const highest = 1 << logFftSize;
    return coeffs.length <= highest;
  }

  /** Check if the polynomial lies in the FRI space of size `2^logFftSize`. */
  isInFriSpace(logFftSize: number): boolean {
    const coeffs = [...this.coeffs];
    while (coeffs.length > 0 && typeof coeffs[coeffs.length - 1].isZero === "function" && coeffs[coeffs.length - 1].isZero()) {
      coeffs.pop();
    }
    const highest = (1 << logFftSize) + 1;
    return coeffs.length <= highest;
  }
}