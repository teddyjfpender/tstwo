import { tryArithmetic, commitTree, run, type Plan, type SparseColumns, extend } from './plan';
import { bindClaims, drawRelations, interactionPlan, lookupConstraints, type Elements } from './logup';
import {
  points, positions, rowReader, rowsBySize, select, setup, type Layout, type Options,
} from './layout';
import { composition } from './composition';
import type { Rows } from './merkle';
import { sampleColumns, type SampleRequest } from './sampling';
import { P } from '../fields/m31';
import type { Air } from './air';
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
  box,
  check,
  doubleX,
  equal,
  inv,
  inverse,
  plus,
  randomPoint,
  scale,
  shiftedPoint,
  times,
  zero,
} from './math';
import { type Hash, Tree, emptyRoot, verifyTree } from './merkle';
import { prepareGroups, quotients } from './quotients';

export type { Air, Row, Expr } from './air';
export type { Config } from './codec';
export type { Col, Options } from './layout';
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

// Collect nonzero row numbers while validating large witness columns.
// Stop recording dense columns early, but always check every input word.
function validate(v: Uint32Array, log: number, sparse?: SparseColumns) {
  check(v instanceof Uint32Array && v.length === 2 ** log, 'trace length mismatch');
  let i = 0;
  if (sparse && log >= 14) {
    const indices: number[] = [];
    const limit = Math.min(4096, v.length >>> 6);
    // Large trace lengths are multiples of eight. Check whole zero
    // groups first, then inspect each occupied group in row order.
    for (; i < v.length; i += 8) {
      if (!(v[i]! | v[i + 1]! | v[i + 2]! | v[i + 3]! |
            v[i + 4]! | v[i + 5]! | v[i + 6]! | v[i + 7]!)) continue;
      for (let j = i; j < i + 8; j++) {
        const x = v[j]!;
        if (x >= P) throw Error('noncanonical trace');
        if (x) indices.push(j);
      }
      if (indices.length > limit) {
        i += 8;
        break;
      }
    }
    if (indices.length <= limit) sparse.set(v, indices);
  }
  for (; i < v.length; i++) if (v[i]! >= P) throw Error('noncanonical trace');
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
    *draw() { return drawRelations(layout.ch, layout.programs); },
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
    draw: () => Plan<Elements>;
    bind: (el: Elements, sums: Q[]) => void;
    store?: LayerStore;
    cached?: { tree: Tree; polys: Uint32Array[]; ext: Uint32Array[]; rows?: Rows };
    progress?: (stage: string) => void;
  },
) {
  const { ch, trees, groups, sizes, root, hasLookup, c } = layout;
  const sparse: SparseColumns = new WeakMap();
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
        if (!isPoly) {
          const v = values[j]!;
          const positions = t === 2 ? sparse.get(v) : undefined;
          if (positions) {
            // Internal snapshots write exactly these rows into a fresh zero column.
            check(v.length === 2 ** l, 'trace length mismatch');
            for (const row of positions) check(v[row]! < P, 'noncanonical trace');
          } else validate(v, l, t === 1 && hasLookup ? sparse : undefined);
        }
        j++;
      }
      const part = yield* extend({
        columns: values.slice(i, j),
        from: isPoly ? undefined : get(l),
        to: get(l + c.logBlowup),
        sparse,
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
      ? yield* commitTree(Math.max(...rows.keys()), rows, c.hash, Math.max(...rows.keys()), protocol.store)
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
  const el = yield* protocol.draw();
  const claimedSums: Q[] = [];
  if (hasLookup) {
    const cols: Uint32Array[] = [];
    for (const { p, input, lookup } of layout.components)
      if (lookup.length) {
        const generated = yield* interactionPlan(
          p,
          el,
          input.map((col) => (col.tree === 0 ? preprocessed : trace)[col.idx]!),
          sparse,
        );
        cols.push(...generated.columns);
        claimedSums.push(generated.claim);
      }
    protocol.bind(el, claimedSums);
    yield* commit(cols);
    cols.length = 0;
  }
  protocol.progress?.('interaction');
  const alpha = draw(ch);
  yield* commit(
    yield* composition(
      layout,
      el,
      claimedSums,
      alpha,
      { trace, sparse, polys, extended },
      get,
      protocol.progress,
    ),
    true,
  );
  protocol.progress?.('composition');
  const point = randomPoint(draw(ch));
  const samples: Q[][][] = trees.map((t) => t.map(() => []));
  const requests = new Map<string, { point: Point; columns: SampleRequest[] }>();
  for (const l of sizes)
    for (const col of groups.get(l)!)
      for (const [mask, m] of col.mask.entries()) {
        const key = m === 0 ? 'zero' : col.log + '/' + m;
        let group = requests.get(key);
        if (!group) {
          group = { point: m ? shiftedPoint(point, col.log, m) : point, columns: [] };
          requests.set(key, group);
        }
        group.columns.push({ poly: select(polys, col), target: select(samples, col), mask });
      }
  for (const group of requests.values()) yield* sampleColumns(group.point, group.columns);
  requests.clear();
  yield { kind: 'release' as const, cols: polys.flat() };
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
      columns.set(l, new Uint32Array());
      continue;
    }
    const d = get(l),
      ps = points(cols, point),
      masks = cols.map((col) => col.mask),
      values = cols.map((col) => select(samples, col));
    const sources = cols.map((col) => select(extended, col));
    const row = rowReader(sources);
    const packed = packedColumn(d.size, protocol.store);
    const prepared = prepareGroups(values, masks, ps, random);
    const handled = yield* tryArithmetic({
      kind: 'quotient',
      n: d.size,
      groups: prepared,
      xTwiddles: d.forward[1]!,
      yTwiddles: d.forward[0]!,
      cols: sources,
      out: packed,
    });
    if (handled !== true)
      for (let i = 0; i < d.size; i += 32768) {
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
    const rows = i === 0 && protocol.cached?.rows
      ? protocol.cached.rows
      : rowsBySize(t, extended[i]!, c.logBlowup);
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
  return Tree.commit(Math.max(...rows.keys()), rows, hash).root;
}
