import type { Air } from './air';
import { encode } from './codec';
import { extendByHeight } from './commitment';
import { composition } from './composition';
import { provingDomain } from './domains';
import { packedColumn, proveFriPlan, type FriColumn, type LayerStore } from './fri';
import { points, positions, rowReader, rowsBySize, select, setup, type Layout, type Options } from './layout';
import { bindClaims, drawRelations, interactionPlan, type Elements } from './logup';
import { check, randomPoint, shiftedPoint, type Domain, type Point, type Q } from './math';
import { emptyRoot, sameHash, type Hash, type Rows, type Tree } from './merkle';
import { commitTree, run, tryArithmetic, type Plan, type SparseColumns } from './plan';
import { prepareGroups, quotients } from './quotients';
import { sampleColumns, type SampleRequest } from './sampling';
import { draw, mix, mixSamples } from './transcript';
import { checkSamples } from './verify';

export interface BatchProof {
  proof: Uint8Array;
  claimedSums: Q[];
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
    /** Proof-local rows recorded by a frontend while writing its own zero-initialized counters. */
    sparse?: SparseColumns;
    cached?: { tree: Tree; polys: Uint32Array[]; ext: Uint32Array[]; rows?: Rows };
    progress?: (stage: string) => void;
  },
) {
  const { ch, trees, groups, sizes, root, hasLookup, c } = layout;
  const sparse: SparseColumns = protocol.sparse ?? new WeakMap();
  const domains = new Map<number, Domain>();
  const get = (log: number) => {
    if (!domains.has(log)) domains.set(log, provingDomain(log, layout.comp + c.logBlowup));
    return domains.get(log)!;
  };
  const polys: Uint32Array[][] = [],
    extended: Uint32Array[][] = [],
    commitments: (Tree | undefined)[] = [],
    roots: Hash[] = [];
  function* commit(values: readonly Uint32Array[], isPoly = false): Plan<void> {
    const t = roots.length,
      cols = trees[t]!;
    const source = isPoly ? 'coefficients' : t === 2 ? 'interaction' : 'trace';
    const indices = hasLookup && (t === 1 || t === 2) ? sparse : undefined;
    const { coefficients, evals } = yield* extendByHeight(cols, values, c.logBlowup, get, source, indices);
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
    if (t === 0) check(sameHash(digest, root), 'incorrect public columns');
    else mix(ch, digest);
    if (t === 1 && c.traceRoot) check(sameHash(digest, c.traceRoot), 'unexpected trace commitment');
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
  mixSamples(ch, samples);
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
    if (!handled) {
      const tile = Math.min(d.size, 32768);
      const xs = new Uint32Array(tile), ys = new Uint32Array(tile);
      for (let i = 0; i < d.size; i += tile) {
        d.coordinates(i, xs, ys);
        const chunk = quotients(
          values,
          masks,
          ps,
          random,
          xs,
          ys,
          (j) => row(i + j),
          packed.subarray(i * 4, (i + tile) * 4),
          sources.map((col) => col.subarray(i, i + tile)),
          prepared,
        );
        for (let k = 0; k < chunk.length; k++) packed.set(chunk[k]!, 4 * (i + k));
      }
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
