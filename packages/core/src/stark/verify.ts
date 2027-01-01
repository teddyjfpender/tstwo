import type { Air } from './air';
import { decode, type Proof } from './codec';
import { verifyFri } from './fri';
import { points, positions, select, setup, type Layout, type Options } from './layout';
import { bindClaims, drawRelations, lookupConstraints, type Elements } from './logup';
import {
  at, check, doubleX, equal, inv, inverse, plus, randomPoint, scale, times, zero,
  type Point, type Q,
} from './math';
import { sameHash, verifyTree, type Rows } from './merkle';
import type { BatchProof } from './prover';
import { quotients } from './quotients';
import { draw, mix, mixSamples, type Transcript } from './transcript';

const units: Q[] = [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
  [0, 0, 0, 1],
];

function combine(parts: Q[]) {
  let v = zero;
  for (let k = 0; k < 4; k++) v = plus(v, times(parts[k]!, units[k]!));
  return v;
}
export function checkSamples(
  layout: Pick<Layout, 'components' | 'last'>,
  el: Elements,
  claims: Q[],
  samples: Q[][][],
  point: Point,
  alpha: Q,
) {
  let sum = zero,
    ci = 0;
  for (const { p, input, lookup } of layout.components) {
    let denom = point.x;
    for (let j = 1; j < p.log; j++) denom = doubleX(denom);
    const z = inverse(denom);
    const regs = p.secureRegs(input.map((col) => select(samples, col)));
    const push = (v: Q) => {
      sum = plus(times(sum, alpha), times(v, z));
    };
    for (const j of p.constraints) push(regs[j]!);
    if (lookup.length) {
      const shift = scale(claims[ci++]!, inv(2 ** p.log));
      const read = (k: number, j: number) =>
        combine(lookup.slice(k, k + 4).map((col) => select(samples, col)[j]!));
      for (const v of lookupConstraints(p, el, regs, shift, read)) push(v);
    }
  }
  check(equal(sum, combine(samples[layout.last]!.map((v) => v[0]!))), 'AIR constraints not satisfied');
}

export function verifyBatchOrThrow(airs: readonly Air[], batch: BatchProof, c: Options) {
  const layout = setup(airs, c);
  const { ch, trees, comp, root, hasLookup, last } = layout;
  const p = decode(
    batch.proof,
    c,
    trees.map((t) => t.map((col) => col.mask.length)),
    comp - c.logLast,
  );
  check(sameHash(p.roots[0]!, root), 'preprocessed root mismatch');
  if (c.traceRoot) check(sameHash(p.roots[1]!, c.traceRoot), 'unexpected trace commitment');
  mix(ch, p.roots[1]!);
  const el = drawRelations(ch, layout.programs);
  check(
    batch.claimedSums.length === layout.programs.filter((p) => p.relations.length).length,
    'incorrect lookup claim count',
  );
  if (hasLookup) {
    bindClaims(ch, el, batch.claimedSums, c.publicLookups ?? []);
    mix(ch, p.roots[2]!);
  }
  const alpha = draw(ch);
  mix(ch, p.roots[last]!);
  const point = randomPoint(draw(ch));
  checkSamples(layout, el, batch.claimedSums, p.samples, point, alpha);
  verifyOpenings(layout, p, point);
}

// Internal PCS entry for protocol frontends. The caller must separately
// check the out-of-domain AIR evaluation and supply the transcript.
export function verifyOpenings(
  layout: Pick<Layout, 'trees' | 'groups' | 'sizes' | 'max' | 'c'> & { ch: Transcript },
  p: Proof,
  point: Point,
) {
  const { ch, trees, groups, sizes, max, c } = layout;
  mixSamples(ch, p.samples);
  const random = draw(ch);
  verifyFri(ch, p, max, (qs) => {
    const pos = positions(layout, qs),
      cursor = trees.map(() => 0),
      readers = trees.map((): Rows => new Map());
    const answers = new Map<number, Map<number, Q>>();
    for (const l of sizes) {
      const cols = groups.get(l)!,
        indices = pos.get(l)!;
      const xs = new Uint32Array(indices.length),
        ys = new Uint32Array(indices.length);
      const rows = indices.map((idx, i) => {
        [xs[i], ys[i]] = at(l, idx);
        return [] as number[];
      });
      for (let t = 0; t < trees.length; t++) {
        const width = cols.filter((col) => col.tree === t).length;
        if (!width) continue;
        const group = new Map<number, number[]>(),
          values = p.values[t]!;
        for (let i = 0; i < indices.length; i++) {
          const a = cursor[t]!,
            b = a + width;
          check(b <= values.length, 'missing queried values');
          const row = values.slice(a, b);
          cursor[t] = b;
          group.set(indices[i]!, row);
          rows[i]!.push(...row);
        }
        readers[t]!.set(l, (i) => group.get(i)!);
      }
      const vals = quotients(
        cols.map((col) => select(p.samples, col)),
        cols.map((col) => col.mask),
        points(cols, point),
        random,
        xs,
        ys,
        (i) => rows[i]!,
      );
      answers.set(l, new Map(indices.map((j, i) => [j, vals[i]!])));
    }
    for (let t = 0; t < trees.length; t++) {
      check(cursor[t] === p.values[t]!.length, 'extra queried values');
      const r = readers[t]!;
      if (r.size) verifyTree(p.roots[t]!, Math.max(...r.keys()), r, pos, p.paths[t]!, c.hash);
      else check(!p.paths[t]!.length, 'unexpected empty tree witness');
    }
    return answers;
  });
}
export function verifyBatch(airs: readonly Air[], batch: BatchProof, c: Options) {
  try {
    verifyBatchOrThrow(airs, batch, c);
    return true;
  } catch {
    return false;
  }
}
export function verifyOrThrow(air: Air, bytes: Uint8Array, c: Options) {
  verifyBatchOrThrow([air], { proof: bytes, claimedSums: [] }, c);
}
export function verify(air: Air, bytes: Uint8Array, c: Options) {
  return verifyBatch([air], { proof: bytes, claimedSums: [] }, c);
}
