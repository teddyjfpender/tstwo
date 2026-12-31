import { tryArithmetic, commitTree, run, type Plan, extend } from './plan';
import {
  type PublicTerm,
  batches,
  bindClaims,
  drawRelations,
  interactionPlan,
  interactionMasks,
  lookupConstraints,
  isMultiplicityTable,
  tableCoefficients,
} from './logup';
import type { Rows, Positions } from './merkle';
import { blockSampler, fastComposition, fastTable } from './accelerator';
import { Poseidon252Channel } from '../channel/poseidon';
import { P, mulM31, addM31 } from '../fields/m31';
import { Blake2sChannel } from '../channel/blake2';
import { type Air, compile } from './air';
import { type Proof, type Config, encode, decode } from './codec';
import {
  type FriColumn,
  packedColumn,
  type LayerStore,
  type Transcript,
  draw,
  mix,
  proveFriPlan,
  verifyFri,
} from './fri';
import {
  type Q,
  type Point,
  Domain,
  at,
  basis,
  box,
  check,
  doubleBaseX,
  doubleX,
  equal,
  inv,
  inverse,
  one,
  plus,
  randomPoint,
  reverse,
  sample,
  scale,
  shiftedIndex,
  shiftedPoint,
  times,
  zero,
} from './math';
import { type Hash, Tree, emptyRoot, verifyTree } from './merkle';
import { prepareGroups, quotients } from './quotients';

export type { Air, Row, Expr } from './air';
export type { Config } from './codec';

/** Parameters belong to the verifier. Use mixLogSize for the Stwo Book transcript. */
export interface Options extends Config {
  /** Absorb config before any commitment (as in the Rust state machine). */
  mixConfig?: boolean;
  publicLookups?: readonly PublicTerm[];
  mixLogSize?: boolean;
  /** Pin the statement to a specific trace commitment when required. */
  traceRoot?: Uint8Array;
  /** Required and verifier-owned when the AIR reads public columns. */
  preprocessedRoot?: Uint8Array;
}
export type { PublicTerm } from './logup';
export type { Q } from './math';
export interface BatchProof {
  proof: Uint8Array;
  claimedSums: Q[];
}
const same = (a: Hash, b: Hash) => a.length === b.length && a.every((v, i) => v === b[i]);
const units: Q[] = [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
  [0, 0, 0, 1],
];
const rowReader = (cols: Uint32Array[]) => {
  const row = new Uint32Array(cols.length);
  return (i: number) => {
    for (let j = 0; j < cols.length; j++) row[j] = cols[j]![i]!;
    return row;
  };
};

// Cache immutable twiddles only. No witness data survives a proof.
const cache = new Map<number, Domain>();
function domain(log: number) {
  let d = cache.get(log);
  if (!d) {
    d = new Domain(log);
    if (log <= 16) cache.set(log, d);
  }
  return d;
}

export type Col = { log: number; mask: number[]; tree: number; idx: number };
type Layout = ReturnType<typeof setup>;
function setup(airs: readonly Air[], c: Options) {
  check(airs.length > 0, 'empty batch');
  const programs = airs.map(compile);
  const comp = Math.max(...programs.map((p) => p.comp)),
    log = Math.min(...programs.map((p) => p.log));
  check(
    [c.logLast, c.logBlowup, c.queries, c.powBits].every(Number.isSafeInteger) &&
      c.logLast >= 0 &&
      c.logLast <= 10 &&
      c.logLast <= log - 2 &&
      c.logBlowup >= 1 &&
      c.logBlowup <= 16 &&
      comp + c.logBlowup <= 30 &&
      c.queries > 0 &&
      c.queries <= 0xffffffff &&
      c.powBits >= 0 &&
      c.powBits <= 32,
    'invalid PCS config',
  );
  check(
    c.hash === undefined || c.hash === 'blake2s' || c.hash === 'poseidon252',
    'unsupported channel',
  );
  const ch = c.hash === 'poseidon252' ? Poseidon252Channel.create() : Blake2sChannel.create();
  const hasLookup = programs.some((p) => p.relations.length);
  check(hasLookup || !c.publicLookups?.length, 'unexpected public lookups');
  const trees: Col[][] = Array.from({ length: hasLookup ? 4 : 3 }, () => []);
  const fixed = new Map<string, Col>();
  const append = (tree: number, log: number, mask: number[]) => {
    const col = { log, mask, tree, idx: trees[tree]!.length };
    trees[tree]!.push(col);
    return col;
  };
  const components = programs.map((p) => {
    const input = p.offsets.map((mask, i) => {
      if (i >= p.fixed) return append(1, p.log, mask);
      const id = p.fixedIds[i]!;
      if (!fixed.has(id)) fixed.set(id, append(0, p.log, mask));
      const col = fixed.get(id)!;
      check(col.log === p.log, 'inconsistent public column height');
      return col;
    });
    const lookup = interactionMasks(p).map((mask) => append(2, p.log, mask));
    return { p, input, lookup };
  });
  const last = trees.length - 1;
  for (let i = 0; i < 4; i++) append(last, comp, [0]);
  check(
    fixed.size ? c.preprocessedRoot?.length === 32 : !c.preprocessedRoot,
    'incorrect preprocessed root configuration',
  );
  const root = c.preprocessedRoot ?? emptyRoot(c.hash);
  if (c.mixConfig) for (const v of [c.powBits, c.logBlowup, c.queries, c.logLast]) ch.mix_u64(v);
  mix(ch, root);
  if (c.mixLogSize) for (const p of programs) ch.mix_u64(p.log);
  const groups = new Map<number, Col[]>();
  for (const t of trees)
    for (const col of t) {
      const l = col.log + c.logBlowup;
      if (!groups.has(l)) groups.set(l, []);
      groups.get(l)!.push(col);
    }
  const sizes = [...groups.keys()].sort((a, b) => b - a);
  const total = programs.reduce((s, p) => s + p.constraints.length + batches(p), 0);
  return {
    ch,
    programs,
    components,
    trees,
    groups,
    sizes,
    total,
    comp,
    max: sizes[0]!,
    last,
    root,
    c,
    hasLookup,
  };
}

function select<T>(tree: T[][], col: Col) {
  return tree[col.tree]![col.idx]!;
}
function positions(layout: Pick<Layout, 'sizes' | 'max'>, qs: number[]) {
  const pos: Positions = new Map();
  for (const l of layout.sizes) pos.set(l, [...new Set(qs.map((i) => i >>> (layout.max - l)))]);
  return pos;
}
function points(cols: Col[], p: Point) {
  const map = new Map([[0, p]]);
  for (const col of cols)
    for (const m of col.mask) if (!map.has(m)) map.set(m, shiftedPoint(p, col.log, m));
  return map;
}
type Elements = ReturnType<typeof drawRelations>;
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
  check(
    equal(sum, combine(samples[layout.last]!.map((v) => v[0]!))),
    'AIR constraints not satisfied',
  );
}

function* composition(
  layout: Layout,
  el: Elements,
  claims: Q[],
  alpha: Q,
  trace: readonly Uint32Array[],
  evalAt: (col: Col, log: number) => Uint32Array,
  get: (log: number) => Domain,
  progress?: (s: string) => void,
): Plan<Uint32Array[]> {
  const weights: Q[] = [one];
  while (weights.length < layout.total) weights.push(times(weights[weights.length - 1]!, alpha));
  weights.reverse();
  const result = units.map(() => new Uint32Array(2 ** layout.comp));
  // Interpolation is linear. Sum the evaluations at one height before
  // transforming, then merge their coefficient prefixes in canonical order.
  const buckets = new Map<number, Uint32Array[]>();
  let start = 0,
    ci = 0;
  for (const { p, input, lookup } of layout.components) {
    if (p.log >= 22) progress?.('table');
    const d = get(p.comp),
      cols = units.map(() => new Uint32Array(d.x.length));
    const base = input.map((col) => evalAt(col, p.comp));
    const extra = lookup.map((col) => evalAt(col, p.comp));
    const shift = lookup.length ? scale(claims[ci++]!, inv(2 ** p.log)) : zero;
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
      let x = d.x[i]!;
      for (let j = 1; j < p.log; j++) x = doubleBaseX(x);
      if (!reciprocals.has(x)) reciprocals.set(x, inv(x));
      return reciprocals.get(x)!;
    };
    const table = isMultiplicityTable(p);
    const gpuTable = table && block >= 32768 && p.batchSize <= 2;
    if (!gpuTable) yield { kind: 'host', cols: base.concat(extra) };
    // A multiplicity column vanishes identically iff its trace does.
    if (table && input.slice(p.fixed).every((col) => trace[col.idx]!.every((x) => x === 0))) {
      start += batches(p);
      continue;
    }
    const delta = (block - 1) * 2 ** (p.comp - p.log - 1),
      bits = p.comp - 1,
      mask = (1 << bits) - 1;
    const previous = (i: number) =>
      2 * reverse((reverse(i >>> 1, bits) + (i & 1 ? -delta : delta)) & mask, bits) + (i & 1);
    const coefficients = table ? tableCoefficients(p, el) : [];
    const accelerated =
      table &&
      ((gpuTable &&
        (yield {
          kind: 'air',
          n: d.x.length,
          block,
          fixed: p.fixed,
          step: p.batchSize,
          coefficients,
          weights: weights.slice(start, start + batches(p)),
          shift,
          cols: base.concat(extra),
          out: cols,
          inverse: reciprocalAt,
          previous,
        }) === true) ||
        fastTable(
          p,
          base,
          extra,
          weights,
          start,
          cols,
          shift,
          coefficients,
          reciprocalAt,
          previous,
        ));
    if (!accelerated && !fastComposition(p, base, weights, start, cols, reciprocalAt))
      for (let i = 0; i < d.x.length; i += block) {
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
    if (p.log >= 22) progress?.('evaluated');
    start += p.constraints.length + batches(p);
    const prior = buckets.get(p.comp);
    if (!prior) buckets.set(p.comp, cols);
    else
      for (let k = 0; k < 4; k++) {
        const dst = prior[k]!,
          src = cols[k]!;
        if (!(yield* tryArithmetic({kind:'sum',src,dst})))
          for (let i = 0; i < src.length; i++) dst[i] = addM31(dst[i]!, src[i]!);
      }
  }
  for (const [log, columns] of [...buckets].sort(([a], [b]) => a - b))
    for (let k = 0; k < 4; k++) {
      const dst=result[k]!, src=columns[k]!, domain=get(log);
      if (yield* tryArithmetic({kind:'sum',src,dst,domain})) continue;
      const poly=domain.transform(src,true);
      for (let i = 0; i < poly.length; i++) dst[i] = addM31(dst[i]!, poly[i]!);
    }
  return result;
}

function validate(v: Uint32Array, log: number) {
  check(v instanceof Uint32Array && v.length === 2 ** log, 'trace length mismatch');
  for (let i = 0; i < v.length; i++) check(v[i]! < P, 'noncanonical trace');
}
function rowsBySize(cols: Col[], values: Uint32Array[], blowup: number) {
  const grouped = new Map<number, Uint32Array[]>();
  for (const col of cols) {
    const l = col.log + blowup;
    if (!grouped.has(l)) grouped.set(l, []);
    grouped.get(l)!.push(values[col.idx]!);
  }
  const rows: Rows = new Map();
  rows.columns = grouped;
  for (const [l, group] of grouped) rows.set(l, rowReader(group));
  return rows;
}

/** Columns follow component order. Shared public IDs occur once in first-use order. */
export function proveBatch(...args: Parameters<typeof batchPlan>) {
  return run(batchPlan(...args));
}
export function* batchPlan(
  airs: readonly Air[],
  trace: readonly Uint32Array[],
  c: Options,
  preprocessed: readonly Uint32Array[] = [],
): Plan<BatchProof> {
  const layout = setup(airs, c);
  const proof = yield* layoutPlan(layout, trace, preprocessed, {
    draw: () => drawRelations(layout.ch, layout.programs),
    bind: (el, sums) => bindClaims(layout.ch, el, sums, c.publicLookups ?? []),
  });
  return { proof: encode(proof.proof), claimedSums: proof.claimedSums };
}

// The Cairo transcript mixes a statement and interaction PoW around
// the trace commitment, and fixes the order of the public columns.
export function* layoutPlan(
  layout: Layout,
  trace: readonly Uint32Array[],
  preprocessed: readonly Uint32Array[],
  protocol: {
    draw: () => Elements;
    bind: (el: Elements, sums: Q[]) => void;
    store?: LayerStore;
    cached?: { tree: Tree; polys: Uint32Array[]; ext: Uint32Array[] };
    progress?: (stage: string) => void;
  },
) {
  const { ch, trees, groups, sizes, root, hasLookup, c } = layout;
  const domains = new Map<number, Domain>();
  const get = (log: number) => {
    if (!domains.has(log)) domains.set(log, domain(log));
    return domains.get(log)!;
  };
  const polys: Uint32Array[][] = [],
    extended: Uint32Array[][] = [],
    commitments: (Tree | undefined)[] = [],
    roots: Hash[] = [];
  function* commit(values: readonly Uint32Array[], isPoly = false): Plan<void> {
    const t = roots.length,
      cols = trees[t]!;
    check(cols.length === values.length, 'trace width mismatch');
    const coefficients: Uint32Array[] = [],
      evals: Uint32Array[] = [];
    for (let i = 0; i < values.length; ) {
      const l = cols[i]!.log;
      let j = i;
      while (j < values.length && cols[j]!.log === l) {
        if (!isPoly) validate(values[j]!, l);
        j++;
      }
      const part = yield* extend({
        columns: values.slice(i, j),
        from: isPoly ? undefined : get(l),
        to: get(l + c.logBlowup),
      });
      for (let k = 0; k < j - i; k++) {
        coefficients.push(part.coefficients[k]!);
        evals.push(part.evals[k]!);
      }
      i = j;
    }
    polys.push(coefficients);
    extended.push(evals);
    if (protocol.store) protocol.progress?.('extended ' + t);
    const rows = rowsBySize(cols, evals, c.logBlowup);
    const tree = cols.length
      ? yield* commitTree(
          Math.max(...rows.keys()),
          rows,
          c.hash,
          Math.max(...rows.keys()),
          protocol.store,
        )
      : undefined;
    commitments.push(tree);
    const digest = tree?.root ?? emptyRoot(c.hash);
    roots.push(digest);
    if (t === 0) check(same(digest, root), 'incorrect public columns');
    else mix(ch, digest);
    if (t === 1 && c.traceRoot) check(same(digest, c.traceRoot), 'unexpected trace commitment');
  }
  if (protocol.cached) {
    const { polys: p, ext, tree } = protocol.cached;
    polys.push(p);
    extended.push(ext);
    commitments.push(tree);
    roots.push(tree.root);
  } else yield* commit(preprocessed);
  yield* commit(trace);
  protocol.progress?.('trace committed');
  const el = protocol.draw();
  const claimedSums: Q[] = [];
  if (hasLookup) {
    const cols: Uint32Array[] = [];
    for (const { p, input, lookup } of layout.components)
      if (lookup.length) {
        const generated = yield* interactionPlan(
          p,
          el,
          input.map((col) => (col.tree === 0 ? preprocessed : trace)[col.idx]!),
        );
        cols.push(...generated.columns);
        claimedSums.push(generated.claim);
      }
    protocol.bind(el, claimedSums);
    yield* commit(cols);
    cols.length = 0;
  }
  protocol.progress?.('interaction');
  // Some components need an alternate evaluation domain on the CPU.
  for (const {p, input, lookup} of layout.components) {
    const other = input.concat(lookup).filter(col => col.log + c.logBlowup !== p.comp);
    if (other.length) yield {kind:'host' as const, cols:other.map(col=>select(polys,col))};
  }
  const alpha = draw(ch);
  yield* commit(
    yield* composition(
      layout,
      el,
      claimedSums,
      alpha,
      trace,
      (col, l) =>
        col.log + c.logBlowup === l
          ? select(extended, col)
          : get(l).transform(select(polys, col), false),
      get,
      protocol.progress,
    ),
    true,
  );
  protocol.progress?.('composition');
  const point = randomPoint(draw(ch));
  const samples: Q[][][] = trees.map((t) => t.map(() => []));
  const bases = new Map<string, Q[]>();
  for (const l of sizes) {
    const cols = groups.get(l)!,
      ps = points(cols, point);
    for (const col of cols)
      for (const m of col.mask) {
        const key = m === 0 ? 'zero' : col.log + '/' + m;
        if (!bases.has(key)) bases.set(key, basis(ps.get(m)!, Math.min(col.log, 14)));
        const low = bases.get(key)!,
          poly = select(polys, col);
        if (col.log <= 14) select(samples, col).push(sample(poly, low));
        else {
          // Tensor-product basis: reuse the low factors in each block.
          let x = ps.get(m)!.x;
          const high = [one];
          for (let j = 1; j < col.log; j++) {
            if (j >= 14) for (let k = 0; k < 2 ** (j - 14); k++) high.push(times(high[k]!, x));
            x = doubleX(x);
          }
          let v = zero;
          const blocks = new Uint32Array(4 * high.length);
          const sampled = yield* tryArithmetic({ kind: 'sample', poly, low, blocks });
          const fast = !sampled && col.log >= 17 ? blockSampler(low) : undefined;
          for (let i = 0; i < high.length; i++) {
            const block = poly.subarray(i * 16384, (i + 1) * 16384);
            const j = 4 * i;
            const part: Q = sampled ? [blocks[j]!,blocks[j+1]!,blocks[j+2]!,blocks[j+3]!]
              : fast ? fast(block) : sample(block, low);
            v = plus(v, times(high[i]!, part));
          }
          select(samples, col).push(v);
        }
      }
  }
  yield {kind:'release' as const, cols:polys.flat()};
  polys.length = 0;
  checkSamples(layout, el, claimedSums, samples, point, alpha);
  protocol.progress?.('samples');
  ch.mix_felts(samples.flat(2).map(box));
  const random = draw(ch),
    columns = new Map<number, FriColumn>();
  const foldTables = new Map<number, Pick<Domain, 'backward'>>();
  for (const l of sizes) {
    const cols = groups.get(l)!.filter((col) => col.mask.length);
    if (!cols.length) {
      columns.set(l, []);
      continue;
    }
    const d = get(l),
      ps = points(cols, point),
      masks = cols.map((col) => col.mask),
      values = cols.map((col) => select(samples, col));
    const sources = cols.map((col) => select(extended, col));
    const row = rowReader(sources);
    if (l < 15) {
      columns.set(l, quotients(values, masks, ps, random, d.x, d.y, row));
      continue;
    }
    const packed = packedColumn(d.x.length, protocol.store);
    const prepared = prepareGroups(values, masks, ps, random);
    const handled = yield* tryArithmetic({
      kind: 'quotient',
      n: d.x.length,
      groups: prepared,
      x: d.x,
      y: d.y,
      cols: sources,
      out: packed,
    });
    if (handled !== true)
      for (let i = 0; i < d.x.length; i += 32768) {
        const chunk = quotients(
          values,
          masks,
          ps,
          random,
          d.x.subarray(i, i + 32768),
          d.y.subarray(i, i + 32768),
          (j) => row(i + j),
          packed.subarray(i * 4, (i + 32768) * 4),
          sources.map((col) => col.subarray(i, i + 32768)),
          prepared,
        );
        for (let k = 0; k < chunk.length; k++) packed.set(chunk[k]!, 4 * (i + k));
      }
    if (l > 16) {
      foldTables.set(l, { backward: d.backward.slice(0, 2) });
      domains.delete(l);
    }
    columns.set(l, packed);
    if (protocol.store && l >= 20) protocol.progress?.('quotient ' + l);
  }
  protocol.progress?.('quotients');
  const {
    layers,
    last: final,
    nonce,
    qs,
  } = yield* proveFriPlan(ch, c, columns, (l) => foldTables.get(l) ?? get(l), protocol.store);
  const pos = positions(layout, qs);
  const values = trees.map((t, i) => {
    const out: number[] = [];
    const rows = rowsBySize(t, extended[i]!, c.logBlowup);
    for (const l of sizes) {
      const read = rows.get(l);
      if (!read) continue;
      for (const j of pos.get(l)!) {
        const r = read(j);
        for (let k = 0; k < r.length; k++) out.push(r[k]!);
      }
    }
    return out;
  });
  const paths = commitments.map((t) => t?.open(pos) ?? []);
  return {
    proof: { config: c, roots, samples, paths, values, nonce, layers, last: final },
    claimedSums,
  };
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
  check(same(p.roots[0]!, root), 'preprocessed root mismatch');
  if (c.traceRoot) check(same(p.roots[1]!, c.traceRoot), 'unexpected trace commitment');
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
  ch.mix_felts(p.samples.flat(2).map(box));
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
export function prove(
  air: Air,
  trace: readonly Uint32Array[],
  c: Options,
  preprocessed: readonly Uint32Array[] = [],
) {
  const batch = proveBatch([air], trace, c, preprocessed);
  check(!batch.claimedSums.length, 'use proveBatch to retain lookup claims');
  return batch.proof;
}
export function verifyOrThrow(air: Air, bytes: Uint8Array, c: Options) {
  verifyBatchOrThrow([air], { proof: bytes, claimedSums: [] }, c);
}
export function verify(air: Air, bytes: Uint8Array, c: Options) {
  return verifyBatch([air], { proof: bytes, claimedSums: [] }, c);
}

/** Commit trace columns of possibly different heights in their original order. */
export function traceCommitment(
  trace: readonly Uint32Array[],
  logBlowup: number,
  hash?: Config['hash'],
): Uint8Array {
  check(
    trace.length && Number.isInteger(logBlowup) && logBlowup >= 1 && logBlowup <= 16,
    'invalid trace domain',
  );
  const cols = trace.map((v, idx) => {
    const log = Math.log2(v.length);
    check(Number.isInteger(log) && log >= 2 && log + logBlowup <= 30, 'invalid trace domain');
    validate(v, log);
    return { log, tree: 0, idx, mask: [0] };
  });
  const evals = cols.map(({ log, idx }) =>
    domain(log + logBlowup).transform(domain(log).transform(trace[idx]!, true), false),
  );
  const rows = rowsBySize(cols, evals, logBlowup);
  return new Tree(Math.max(...rows.keys()), rows, hash).root;
}
