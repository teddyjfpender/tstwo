import type { Program } from './air';
import type { Transcript } from './fri';
import { P } from '../fields/m31';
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
type Elements = Map<string, { z: Q; powers: Q[] }>;
type Fraction = { n: Q; d: Q };
type Registers = Uint32Array | Q[];
export const batches = (p: Program) => Math.ceil(p.relations.length / 2);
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
  check(e && e.powers.length === values.length, 'unknown public relation or arity');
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
  const a = p.relations[batch * 2]!,
    b = p.relations[batch * 2 + 1];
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
  const n = 2 ** p.log,
    out: Uint32Array[] = [];
  const sums = Array<Q>(n).fill(zero);
  const masks = p.offsets.map((mask) => mask.map((offset) => (offset ? new Uint32Array(n) : null)));
  for (let c = 0; c < masks.length; c++)
    for (let j = 0; j < masks[c]!.length; j++) {
      const dest = masks[c]![j];
      if (!dest) continue;
      for (let i = 0; i < n; i++)
        dest[circleIndex(i, p.log)] = circleIndex((i + p.offsets[c]![j]!) % n, p.log);
    }
  let claim = zero;
  for (let k = 0; k < batches(p); k++) {
    const fs: Fraction[] = [],
      prefix: Q[] = [];
    let product = one;
    for (let i = 0; i < n; i++) {
      const regs = p.base((col, m) => columns[col]![masks[col]![m]?.[i] ?? i]!);
      const f = fraction(p, el, regs, k);
      prefix.push(product);
      fs.push(f);
      product = times(product, f.d);
    }
    check(!equal(product, zero), 'zero lookup denominator');
    let acc = inverse(product);
    for (let i = n - 1; i >= 0; i--) {
      const f = fs[i]!;
      sums[i] = plus(sums[i]!, times(f.n, times(acc, prefix[i]!)));
      acc = times(acc, f.d);
    }
    if (k === batches(p) - 1) {
      claim = sums.reduce(plus, zero);
      const shift = scale(claim, inv(n));
      let prev = zero;
      for (let i = 0; i < n; i++) {
        const j = circleIndex(i, p.log);
        sums[j] = prev = plus(prev, minus(sums[j]!, shift));
      }
    }
    for (let j = 0; j < 4; j++) out.push(Uint32Array.from(sums, (v) => v[j]!));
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
