// Core circle polynomial structures.
import type { CircleDomain } from "./domain";
import { Domain, check } from "../../stark/math";
import { CirclePoly } from "./poly";
import type { PolyOps } from "./ops";
export type { ColumnOps } from "../../backend";
import type { ColumnOps, Column } from "../../backend";
import type { TwiddleTree } from "../twiddles";
import { M31 } from "../../fields"; // Import M31 type

import { CpuBackend, CpuColumn } from '../../backend/cpu';

export class DefaultColumnOps<F> implements ColumnOps<F> {
  bitReverseColumn(column: Column<F>) { new CpuBackend().bitReverseColumn(column); }
}

export class NaturalOrder { declare readonly order: 'natural'; }
export class BitReversedOrder { declare readonly order: 'reversed'; }

export class CircleEvaluation<B extends ColumnOps<F>, F, EvalOrder = NaturalOrder> {
  domain: CircleDomain;
  values: F[];
  private backend: ColumnOps<F>;

  private _evalOrder!: EvalOrder;

  constructor(domain: CircleDomain, values: F[], backend?: ColumnOps<F>) {
    if (domain.size() !== values.length) {
      throw new Error("CircleEvaluation: domain/values size mismatch");
    }
    this.domain = domain;
    this.values = values;
    this.backend = backend ?? new CpuBackend();
  }

  static new<B extends ColumnOps<F>, F, E = NaturalOrder>(
    domain: CircleDomain,
    values: F[],
    backend?: ColumnOps<F>
  ): CircleEvaluation<B, F, E> {
    return new CircleEvaluation<B, F, E>(domain, values, backend);
  }

  private reverse<Order>() {
    const column = new CpuColumn(this.values);
    this.backend.bitReverseColumn(column);
    const Evaluation = this.constructor as typeof CircleEvaluation;
    return new Evaluation<B, F, Order>(this.domain, column.getData(), this.backend);
  }

  bitReverse(this: CircleEvaluation<B, F, NaturalOrder>) {
    return this.reverse<BitReversedOrder>();
  }

  bitReverseBack(this: CircleEvaluation<B, F, BitReversedOrder>) {
    return this.reverse<NaturalOrder>();
  }

  interpolate<C extends ColumnOps<M31>>(this: CircleEvaluation<C, M31, BitReversedOrder>) {
    const ops = this.constructor as {
      precomputeTwiddles?(coset: CircleDomain['halfCoset']): TwiddleTree<C, unknown>;
    };
    return this.interpolateWithTwiddles(ops.precomputeTwiddles?.(this.domain.halfCoset));
  }

  interpolateWithTwiddles<C extends ColumnOps<M31>>(
    this: CircleEvaluation<C, M31, BitReversedOrder>, twiddles?: TwiddleTree<C, unknown>
  ) {
    const ops = this.constructor as {
      interpolate?(ev: CircleEvaluation<C, M31, BitReversedOrder>, tw?: TwiddleTree<C, unknown>): CirclePoly<C>;
    };
    if (ops.interpolate) return ops.interpolate(this, twiddles);
    check(this.domain.isCanonic(), "expected a canonical circle domain");
    const values = Uint32Array.from(this.values, value => {
      check(value instanceof M31, "expected M31 evaluations");
      return value.value;
    });
    const coeffs = new Domain(this.domain.logSize()).transform(values, true);
    return new CirclePoly<C>(Array.from(coeffs, M31.from_u32_unchecked));
  }

  toCpu() {
    const ops = this.constructor as { to_cpu?(values: F[]): F[] };
    return new CircleEvaluation<CpuBackend, F, EvalOrder>(this.domain, ops.to_cpu?.(this.values) ?? this.values.slice());
  }

  deref(): F[] {
    return this.values;
  }
}

/** A sub-evaluation referencing a subset of the values. */
export class CosetSubEvaluation<F> {
  constructor(private evaluation: F[], private offset: number, private step: number) {}

  at(index: number): F {
    const idx = (this.offset + index * this.step) & (this.evaluation.length - 1);
    return this.evaluation[idx]!;
  }

  // Array indexer helpers
  get(index: number): F {
    return this.at(index);
  }
}
