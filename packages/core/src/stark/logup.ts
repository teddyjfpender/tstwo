import { run, tryArithmetic, type Plan, type SparseColumns } from './plan';
import { packedAir, packedScan } from './packed-air';
import type { Program } from './air';
import type { Transcript } from './transcript';
import { P, addM31, subM31, mulM31 } from '../fields/m31';
import {
  type Q,
  box,
  unbox,
  check,
  times,
  scale,
  plus,
  minus,
  inverse,
  inv,
  reverse,
  one,
  zero,
  equal,
} from './math';

/** Public fractions expected to equal the sum of all components' lookup claims. */
export interface PublicTerm {
  id: string;
  values: readonly number[];
  multiplicity: number;
}
export type Elements = Map<string, { z: Q; powers: Q[]; padded?: boolean }>;
type Fraction = { n: Q; d: Q };
type Registers = Uint32Array | Q[];
export const batches = (p: Program) => Math.ceil(p.relations.length / p.batchSize);
export function interactionMasks(p: Program) {
  return Array.from({ length: batches(p) * 4 }, (_, i) =>
    i < batches(p) * 4 - 4 ? [0] : [2 ** p.log - 1, 0],
  );
}
export function drawRelations(ch: Transcript, programs: Program[]): Elements {
  const elements: Elements = new Map();
  for (const p of programs)
    for (const { id, values } of p.relations) {
      if (!elements.has(id)) {
        const [z, alpha] = ch.draw_felts(2).map(unbox);
        const powers = [one];
        while (powers.length < values.length) powers.push(times(powers[powers.length - 1]!, alpha!));
        elements.set(id, { z: z!, powers });
      }
      check(elements.get(id)!.powers.length === values.length, 'inconsistent lookup arity');
    }
  return elements;
}
function lift(v: Q | number): Q {
  return typeof v === 'number' ? [v, 0, 0, 0] : v;
}
function combine(el: Elements, id: string, values: readonly number[], regs?: Registers) {
  const e = el.get(id);
  check(
    e && (e.padded ? e.powers.length >= values.length : e.powers.length === values.length),
    'unknown public relation or arity',
  );
  let sum = zero;
  for (let i = 0; i < values.length; i++) {
    const key = values[i]!,
      v = regs ? regs[key]! : key;
    sum = plus(sum, typeof v === 'number' ? scale(e.powers[i]!, v) : times(e.powers[i]!, v));
  }
  return minus(sum, e.z);
}
export function bindClaims(ch: Transcript, el: Elements, claims: Q[], terms: readonly PublicTerm[]) {
  const canonical = (x: number) => Number.isInteger(x) && x >= 0 && x < P;
  check(
    claims.every((q) => q.length === 4 && q.every(canonical)),
    'invalid lookup claims',
  );
  let sum = zero;
  for (const term of terms) {
    check(term.values.every(canonical) && canonical(term.multiplicity), 'invalid public lookup');
    sum = plus(sum, scale(inverse(combine(el, term.id, term.values)), term.multiplicity));
  }
  check(equal(sum, claims.reduce(plus, zero)), 'lookup sum does not match public statement');
  ch.mix_felts(claims.map(box));
}
function fraction(p: Program, el: Elements, regs: Registers, batch: number): Fraction {
  const a = p.relations[batch * p.batchSize]!,
    b = p.batchSize === 2 ? p.relations[batch * 2 + 1] : undefined;
  const n = lift(regs[a.multiplicity]!),
    d = combine(el, a.id, a.values, regs);
  if (!b) return { n, d };
  const d2 = combine(el, b.id, b.values, regs);
  return { n: plus(times(n, d2), times(lift(regs[b.multiplicity]!), d)), d: times(d, d2) };
}
export function circleIndex(i: number, log: number) {
  const j = i % 2 === 0 ? i / 2 : 2 ** log - 1 - (i - 1) / 2;
  return reverse(j, log);
}
export function interaction(p: Program, el: Elements, columns: Uint32Array[]) {
  return run(interactionPlan(p, el, columns));
}
type Generated = { columns: Uint32Array[]; claim: Q };
export function* interactionPlan(
  p: Program, el: Elements, columns: Uint32Array[], sparse?: SparseColumns,
): Plan<Generated> {
  if (isMultiplicityTable(p)) return yield* tableInteraction(p, el, columns, sparse);
  const n = 2 ** p.log, count = batches(p);
  const out = Array.from({ length: count * 4 }, () => new Uint32Array(n));
  if (packedAir(p, el, columns, out)) {
    const last = out.slice(-4);
    return { columns: out, claim: scanColumns(p.log, last) };
  }
  const sums = Array<Q>(n).fill(zero);
  const masks = p.offsets.map((mask) => mask.map((offset) => (offset ? new Uint32Array(n) : null)));
  for (let c = 0; c < masks.length; c++)
    for (let j = 0; j < masks[c]!.length; j++) {
      const dest = masks[c]![j];
      if (!dest) continue;
      for (let i = 0; i < n; i++)
        dest[circleIndex(i, p.log)] = circleIndex((i + p.offsets[c]![j]!) % n, p.log);
    }
  // Keep the intermediate registers for a bounded tile. A Cairo row can
  // contain thousands of operations shared by dozens of lookup batches.
  const tile = Math.min(n, 1024, Math.max(1, Math.floor(2 ** 20 / p.ops.length)));
  const rows = Array.from({ length: tile }, () => new Uint32Array(p.ops.length));
  for (let start = 0; start < n; start += tile) {
    const end = Math.min(n, start + tile);
    for (let i = start; i < end; i++)
      rows[i - start]!.set(p.base((col, m) => columns[col]![masks[col]![m]?.[i] ?? i]!));
    for (let k = 0; k < count; k++) {
      const fs: Fraction[] = [],
        prefix: Q[] = [];
      let product = one;
      for (let i = start; i < end; i++) {
        const f = fraction(p, el, rows[i - start]!, k);
        prefix.push(product);
        fs.push(f);
        product = times(product, f.d);
      }
      check(!equal(product, zero), 'zero lookup denominator');
      let acc = inverse(product);
      for (let i = end - 1; i >= start; i--) {
        const f = fs[i - start]!;
        sums[i] = plus(sums[i]!, times(f.n, times(acc, prefix[i - start]!)));
        acc = times(acc, f.d);
        if (k < count - 1) for (let h = 0; h < 4; h++) out[4 * k + h]![i] = sums[i]![h]!;
      }
    }
  }
  const claim = sums.reduce(plus, zero),
    shift = scale(claim, inv(n));
  let prev = zero;
  for (let i = 0; i < n; i++) {
    const j = circleIndex(i, p.log);
    prev = plus(prev, minus(sums[j]!, shift));
    for (let h = 0; h < 4; h++) out[out.length - 4 + h]![j] = prev[h]!;
  }
  return { columns: out, claim };
}
export function lookupConstraints(
  p: Program,
  el: Elements,
  regs: Registers,
  shift: Q,
  read: (column: number, mask: number) => Q,
) {
  const values: Q[] = [];
  let previous = zero;
  for (let k = 0; k < batches(p); k++) {
    const f = fraction(p, el, regs, k);
    const last = k === batches(p) - 1;
    const cur = read(4 * k, last ? 1 : 0);
    let diff = minus(cur, previous);
    if (last) diff = plus(minus(diff, read(4 * k, 0)), shift);
    values.push(minus(times(diff, f.d), f.n));
    previous = cur;
  }
  return values;
}

// Recognize pure multiplicity tables. The verifier still evaluates the
// original AIR. Each numerator must be -trace[k] and each denominator
// affine in the fixed columns alone, with no shifted inputs.
export function isMultiplicityTable(p: Program) {
  if (
    p.constraints.length ||
    !p.fixed ||
    p.offsets.length !== p.fixed + p.relations.length ||
    p.offsets.some((m) => m.length !== 1 || m[0] !== 0)
  )
    return false;
  const fixed: boolean[] = [];
  for (const [op, a, b] of p.ops)
    fixed.push(op === 'input' ? a < p.fixed : op === 'const' || (fixed[a]! && fixed[b]!));
  return p.relations.every((r, i) => {
    const [op, l, h] = p.ops[r.multiplicity]!,
      a = p.ops[l],
      b = p.ops[h];
    return (
      op === 'sub' &&
      a?.[0] === 'const' &&
      a[1] === 0 &&
      b?.[0] === 'input' &&
      b[1] === p.fixed + i &&
      r.values.every((k) => fixed[k])
    );
  });
}
export function tableCoefficients(p: Program, el: Elements) {
  return p.relations.map((r) => {
    const value = (i: number) =>
      combine(
        el,
        r.id,
        r.values,
        p.base((k) => Number(k === i)),
      );
    const base = value(-1);
    return [base, ...p.fixedIds.map((_, i) => minus(value(i), base))];
  });
}

// The lookup compiler checks linearity and table recognition excludes
// trace-dependent denominators. Evaluate each affine form once per live
// entry without running unrelated register instructions on the same row.
function tableValue(weights: Q[], columns: Uint32Array[], row: number): Q {
  let [a, b, c, d] = weights[0]!;
  for (let i = 1; i < weights.length; i++) {
    const x = columns[i - 1]![row]!, w = weights[i]!;
    a = addM31(a, mulM31(x, w[0]));
    b = addM31(b, mulM31(x, w[1]));
    c = addM31(c, mulM31(x, w[2]));
    d = addM31(d, mulM31(x, w[3]));
  }
  return [a, b, c, d];
}

// Only occupied entries contribute to the running sum. This avoids
// allocating an extension-field fraction and inverse per unused entry.
function* tableInteraction(
  p: Program, el: Elements, cols: Uint32Array[], sparse?: SparseColumns,
): Plan<Generated> {
  const n = 2 ** p.log,
    out: Uint32Array[] = [],
    acc = [0, 1, 2, 3].map(() => new Uint32Array(n));
  const coefficients = tableCoefficients(p, el);
  let claim = zero, occupied = false;
  let touched = sparse && p.relations.length > 1 ? new Set<number>() : undefined;
  for (let k = 0; k < p.relations.length; k++) {
    const col = cols[p.fixed + k]!,
      weights = coefficients[k]!;
    const indices: number[] = [],
      ds: Q[] = [],
      ps: Q[] = [];
    let product = one;
    function flush() {
      let t = inverse(product);
      for (let j = indices.length - 1; j >= 0; j--) {
        const i = indices[j]!,
          delta = scale(times(t, ps[j]!), P - col[i]!);
        for (let h = 0; h < 4; h++) acc[h]![i] = addM31(acc[h]![i]!, delta[h]!);
        claim = plus(claim, delta);
        t = times(t, ds[j]!);
      }
      indices.length = ds.length = ps.length = 0;
      product = one;
    }
    const nonzero = sparse?.get(col);
    if (!nonzero) touched = undefined;
    for (let j = 0; j < (nonzero?.length ?? n); j++) {
      const i = nonzero ? nonzero[j]! : j;
      if (!col[i]) continue;
      occupied = true;
      if (touched) {
        touched.add(i);
        if (touched.size > 4096) touched = undefined;
      }
      const d = tableValue(weights, cols, i);
      indices.push(i);
      ds.push(d);
      ps.push(product);
      product = times(product, d);
      if (indices.length === 4096) flush();
    }
    if (indices.length) flush();
    if (k === p.relations.length - 1) {
      if (!occupied) {
        for (const c of acc) sparse?.set(c, []);
        return { columns: out.concat(acc), claim };
      }
      const shift = scale(claim, inv(n));
      const scanned: Uint32Array[] = [];
      // One relation already has a unique index. For wider tables the
      // union is sufficient even when several fractions cancel on one row.
      const rows = p.relations.length === 1 ? nonzero : touched && [...touched];
      if (yield* tryArithmetic({ kind: 'scan', n, shift, cols: acc, out: scanned, rows })) {
        out.push(...scanned);
        return { columns: out, claim };
      }
      scanColumns(p.log, acc, claim);
      out.push(...acc);
    } else if ((k + 1) % p.batchSize === 0) {
      // Intermediate lookup columns are cumulative snapshots. Copy only
      // occupied rows, removing cancellations separately for each limb.
      const rows = touched && [...touched].sort((a, b) => a - b);
      for (const c of acc) {
        if (!rows) {
          out.push(c.slice());
          continue;
        }
        const copy = new Uint32Array(n);
        const live = rows.filter(i => c[i] !== 0);
        for (const i of live) copy[i] = c[i]!;
        sparse!.set(copy, live);
        out.push(copy);
      }
    }
  }
  return { columns: out, claim };
}

// Consecutive circle indices are complements. Scan each limb in
// canonical order without floating-point remainders or strided tuples.
function scanColumns(log: number, columns: Uint32Array[], claim?: Q) {
  const packed = packedScan(log, columns);
  if (packed) return packed;
  const n = 2 ** log;
  const total = claim ?? columns.map(column => column.reduce(addM31, 0)) as Q;
  const shift = scale(total, inv(n));
  for (const [h, column] of columns.entries()) {
    const delta = shift[h]!;
    let prev = 0;
    for (let i = 0; i < n / 2; i++) {
      const j = reverse(i, log), k = n - 1 - j;
      column[j] = prev = addM31(prev, subM31(column[j]!, delta));
      column[k] = prev = addM31(prev, subM31(column[k]!, delta));
    }
  }
  return total;
}
