import { addM31, mulM31 } from '../fields/m31';
import { fastComposition } from './accelerator';
import { select, type Col, type Layout } from './layout';
import { batches, isMultiplicityTable, lookupConstraints, tableCoefficients, type Elements } from './logup';
import {
  doubleBaseX, inv, one, plus, previousIndex, scale, shiftedIndex, times, zero, type Domain, type Q,
} from './math';
import { fastTable, packedAir } from './packed-air';
import { extend, tryArithmetic, type Plan, type SparseColumns } from './plan';

interface CommittedColumns {
  trace: readonly Uint32Array[];
  sparse: SparseColumns;
  polys: Uint32Array[][];
  extended: Uint32Array[][];
}

const limbs = (size: number) => Array.from({ length: 4 }, () => new Uint32Array(size));

function addColumns(dst: Uint32Array, src: Uint32Array, count: number) {
  for (let i = 0; i < count; i++) dst[i] = addM31(dst[i]!, src[i]!);
}

// Build the four coefficient columns in transcript order. A component
// can run on the device, in WASM tiles or in the scalar row interpreter.
export function* composition(
  layout: Layout,
  el: Elements,
  claims: Q[],
  alpha: Q,
  { trace, sparse, polys, extended }: CommittedColumns,
  get: (log: number) => Domain,
  progress?: (s: string) => void,
): Plan<Uint32Array[]> {
  const weights: Q[] = [one];
  while (weights.length < layout.total) weights.push(times(weights[weights.length - 1]!, alpha));
  weights.reverse();
  const result: Uint32Array[] = limbs(2 ** layout.comp);
  // Interpolation is linear. Sum the evaluations at one height before
  // transforming, then merge their coefficient prefixes in canonical order.
  const buckets = new Map<number, Uint32Array[]>();
  let start = 0,
    ci = 0;
  for (const { p, input, lookup } of layout.components) {
    if (p.log >= 22) progress?.('table');
    const shift = lookup.length ? scale(claims[ci++]!, inv(2 ** p.log)) : zero;
    const table = isMultiplicityTable(p);
    // A multiplicity column vanishes identically iff its trace does.
    if (table && input.slice(p.fixed).every(col => {
      const v = trace[col.idx]!, indices = sparse.get(v);
      return indices ? !indices.length : v.every(x => x === 0);
    })) {
      start += batches(p);
      continue;
    }
    const d = get(p.comp),
      cols = limbs(d.size);
    // A component can need a different evaluation domain from the PCS.
    // Extend just those columns together, preserving resident coefficients
    // for later sampling and releasing the temporary evaluations after use.
    const alternate = (col: Col) => col.log + layout.c.logBlowup !== p.comp;
    const other = input.concat(lookup).filter(alternate);
    const temporary = other.length
      ? (yield* extend({ columns: other.map(col => select(polys, col)), to: d })).evals : [];
    let cursor = 0;
    const evalAt = (col: Col) => alternate(col) ? temporary[cursor++]! : select(extended, col);
    const base = input.map(evalAt);
    const extra = lookup.map(evalAt);
    // The vanishing polynomial is constant within each bit-reversed coset.
    const block = 2 ** p.log;
    const reciprocals = new Map<number, number>();
    let row = 0;
    const read = (col: number, m: number) =>
      base[col]![shiftedIndex(row, p.comp, p.log, input[col]!.mask[m]!)]!;
    const readExtra = (k: number, j: number): Q => {
      const i = shiftedIndex(row, p.comp, p.log, lookup[k]!.mask[j]!);
      return [extra[k]![i]!, extra[k + 1]![i]!, extra[k + 2]![i]!, extra[k + 3]![i]!];
    };
    const reciprocalAt = (i: number) => {
      // All tiles start at a multiple of four in bit-reversed order.
      let x = d.forward[1]![i >>> 2]!;
      for (let j = 1; j < p.log; j++) x = doubleBaseX(x);
      if (!reciprocals.has(x)) reciprocals.set(x, inv(x));
      return reciprocals.get(x)!;
    };
    const gpuTable = table && block >= 32768 && p.batchSize <= 2;
    const gpuConstraints = !lookup.length && block >= 32768 &&
      p.offsets.every(m => m.length === 1 && m[0] === 0) &&
      (yield* tryArithmetic({
        kind: 'air', n: d.size, block, cols: base, out: cols, inverse: reciprocalAt,
        constraints: p.constraints, bytecode: p.bytecode,
        weights: weights.slice(start, start + p.constraints.length),
      }));
    if (!gpuTable && !gpuConstraints) yield { kind: 'host', cols: base.concat(extra) };
    const coefficients = table ? tableCoefficients(p, el) : [];
    const accelerated = table
      ? (gpuTable &&
        (yield {
          kind: 'air',
          n: d.size,
          block,
          fixed: p.fixed,
          step: p.batchSize,
          coefficients,
          weights: weights.slice(start, start + batches(p)),
          shift,
          cols: base.concat(extra),
          out: cols,
          inverse: reciprocalAt,
          previous: i => previousIndex(i, block),
        }) === true) ||
        fastTable(p, base, extra, weights, start, cols, shift, coefficients, reciprocalAt)
      : gpuConstraints || packedAir(p, el, base, cols, {
          weights, start, shift, lookup: extra, reciprocal: reciprocalAt,
        });
    if (!accelerated && !fastComposition(p, base, weights, start, cols, reciprocalAt))
      for (let i = 0; i < d.size; i += block) {
        const reciprocal = reciprocalAt(i);
        for (row = i; row < i + block; row++) {
          const regs = p.base(read);
          let a = 0,
            b = 0,
            c = 0,
            e = 0;
          for (let j = 0; j < p.constraints.length; j++) {
            const v = regs[p.constraints[j]!]!,
              w = weights[start + j]!;
            a = addM31(a, mulM31(w[0], v));
            b = addM31(b, mulM31(w[1], v));
            c = addM31(c, mulM31(w[2], v));
            e = addM31(e, mulM31(w[3], v));
          }
          if (lookup.length) {
            let t: Q = [a, b, c, e],
              j = start + p.constraints.length;
            for (const v of lookupConstraints(p, el, regs, shift, readExtra))
              t = plus(t, times(v, weights[j++]!));
            [a, b, c, e] = t;
          }
          cols[0]![row] = mulM31(a, reciprocal);
          cols[1]![row] = mulM31(b, reciprocal);
          cols[2]![row] = mulM31(c, reciprocal);
          cols[3]![row] = mulM31(e, reciprocal);
        }
      }
    if (temporary.length) yield { kind: 'release', cols: temporary };
    if (p.log >= 22) progress?.('evaluated');
    start += p.constraints.length + batches(p);
    const prior = buckets.get(p.comp);
    if (!prior) buckets.set(p.comp, cols);
    else
      for (let k = 0; k < 4; k++) {
        const dst = prior[k]!,
          src = cols[k]!;
        if (!(yield* tryArithmetic({ kind: 'sum', src, dst }))) addColumns(dst, src, src.length);
      }
  }
  let prefix = 0;
  for (const [log, columns] of [...buckets].sort(([a], [b]) => a - b)) {
    const domain = get(log);
    for (let k = 0; k < 4; k++) {
      const dst = result[k]!,
        src = columns[k]!;
      if (yield* tryArithmetic({ kind: 'sum', src, dst, domain, prefix })) continue;
      const poly = domain.transform(src, true);
      // The suffix has no prior contributions. The tallest polynomial
      // already owns a full result buffer, so keep it in place.
      addColumns(poly, dst, prefix);
      if (poly.length === dst.length) result[k] = poly;
      else dst.set(poly);
    }
    prefix = domain.size;
  }
  return result;
}
