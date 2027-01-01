import { commitTree, run, tryArithmetic, type Plan } from './plan';
import { fastFold } from './accelerator';
import { Poseidon252Channel } from '../channel/poseidon';
import { draw, grindPlan, mix, queries, type Transcript } from './transcript';
import type { Config, Layer, Proof } from './codec';
import {
  type Q,
  type Domain,
  at,
  box,
  check,
  doubleBaseX,
  equal,
  inv,
  minus,
  plus,
  reverse,
  scale,
  times,
  zero,
} from './math';

import {
  Tree,
  type LayerStore,
  type Positions,
  type Rows,
  foldPositions,
  pairs,
  verifyTree,
} from './merkle';

export { draw, grind, grindPlan, mix, type Transcript } from './transcript';

function fold(a: Q, b: Q, alpha: Q, reciprocal: number): Q {
  return plus(plus(a, b), times(alpha, scale(minus(a, b), reciprocal)));
}

// Interpolate a line polynomial in the x, double(x), ... basis.
// Rust stores the surviving coefficients in bit-reversed order.
function finalPolynomial(line: Q[], domain: Pick<Domain, 'backward'>, logLast: number) {
  const n = line.length,
    bound = 2 ** logLast;
  for (let h = 1, s = 1; h < n; h *= 2, s++) {
    const tw = domain.backward[s]!;
    for (let i = 0; i < n; i += 2 * h)
      for (let j = i; j < i + h; j++) {
        const a = line[j]!,
          b = line[j + h]!;
        line[j] = plus(a, b);
        line[j + h] = scale(minus(a, b), tw[i / (2 * h)]!);
      }
  }
  for (let i = bound; i < n; i++)
    check(equal(line[i]!, zero), 'invalid degree: FRI degree bound exceeded');
  const factor = inv(n);
  return Array.from({ length: bound }, (_, i) => scale(line[reverse(i, logLast)]!, factor));
}

function evaluateLast(coeffs: Q[], x: number): Q {
  if (coeffs.length === 1) return coeffs[0]!;
  const a = coeffs.slice();
  for (let h = a.length / 2; h >= 1; h /= 2) {
    for (let i = 0; i < h; i++) a[i] = plus(a[i]!, scale(a[i + h]!, x));
    x = doubleBaseX(x);
  }
  return a[0]!;
}

// Large FRI columns use contiguous coordinate limbs. Empty columns denote
// the all-zero quotient for a height without sampled columns.
export type FriColumn = Uint32Array;
function read(v: FriColumn, i: number): Q {
  if (!v.length) return zero;
  return [v[4 * i]!, v[4 * i + 1]!, v[4 * i + 2]!, v[4 * i + 3]!];
}
type FullLayer = { tree: Tree; columns: ReadonlyMap<number, FriColumn> };
function* commit(
  ch: Transcript,
  log: number,
  columns: ReadonlyMap<number, FriColumn>,
  store?: LayerStore,
): Plan<FullLayer> {
  const rows: Rows = new Map();
  rows.columns = new Map();
  let dense = -1;
  for (const [l, v] of columns) {
    if (v.length) dense = Math.max(dense, l);
    if (v.length) {
      rows.columns.set(l, [v]);
      const row = new Uint32Array(4);
      rows.set(l, (i) => {
        for (let j = 0; j < 4; j++) row[j] = v[4 * i + j]!;
        return row;
      });
    } else rows.set(l, (i) => read(v, i));
  }
  const tree = yield* commitTree(
    log,
    rows,
    ch instanceof Poseidon252Channel ? 'poseidon252' : 'blake2s',
    dense,
    store,
  );
  mix(ch, tree.root);
  return { tree, columns };
}
function open({ tree, columns }: FullLayer, qs: number[]): Layer {
  const positions: Positions = new Map();
  const witness: Q[] = [];
  for (const [l, v] of columns) {
    const known = new Set(qs.map((i) => i >>> (tree.log - l)));
    const indices = pairs([...known]);
    positions.set(l, indices);
    for (const i of indices) if (!known.has(i)) witness.push(read(v, i));
  }
  return { root: tree.root, hashes: tree.open(positions), witness };
}

// The first tree commits to one circle quotient per distinct degree.
// Each smaller column joins the line accumulator at its own folded size.
export type { LayerStore };
export function packedColumn(n: number, store?: LayerStore) {
  return typeof store === 'object' && n >= 2 ** 20 ? store.allocate(4 * n) : new Uint32Array(4 * n);
}
export function* commitFriPlan(
  ch: Transcript,
  c: Config,
  columns: ReadonlyMap<number, FriColumn>,
  domain: (l: number) => Pick<Domain, 'backward'>,
  store?: LayerStore,
) {
  const max = Math.max(...columns.keys());
  const trees = [yield* commit(ch, max, columns, store)];
  let line: FriColumn = new Uint32Array();
  let pending: Tree | undefined;
  for (let l = max; l > c.logBlowup + c.logLast; l--) {
    if (pending) {
      mix(ch, pending.root);
      trees.push({ tree: pending, columns: new Map([[l, line]]) });
      pending = undefined;
    } else if (l < max) trees.push(yield* commit(ch, l, new Map([[l, line]]), store));
    const alpha = draw(ch),
      alpha2 = times(alpha, alpha),
      circle = columns.get(l);
    if (!line.length && !circle?.length) continue;
    const xt = line.length ? domain(l + 1).backward[1]! : undefined;
    const yt = circle?.length ? domain(l).backward[0]! : undefined;
    const n = 2 ** (l - 1);
    const next = packedColumn(n, store);
    if (
      !store &&
      !(ch instanceof Poseidon252Channel) &&
      l - 1 > c.logBlowup + c.logLast &&
      n >= 128
    ) {
      const frontier = new Uint8Array(n / 2);
      const used = yield* tryArithmetic({
        kind: 'fold',
        n,
        alpha,
        alpha2,
        hasCircle: !!circle,
        line,
        circle: circle ?? new Uint32Array(),
        x: xt ?? new Uint32Array(),
        y: yt ?? new Uint32Array(),
        out: next,
        frontier,
      });
      if (used === true) {
        pending = Tree.fromFrontier(
          l - 1,
          l - 7,
          new Map([[l - 1, (i: number) => next.subarray(4 * i, 4 * i + 4)]]),
          frontier,
        );
        line = next;
        continue;
      }
    }
    yield { kind: 'host' as const, cols: circle ? [line, circle] : [line] };
    for (let offset = 0; offset < n; offset += 65536) {
      const count = Math.min(n - offset, 65536);
      const part = (v: FriColumn) => v.subarray(8 * offset, 8 * (offset + count));
      if (fastFold(
        part(line),
        circle ? part(circle) : undefined,
        xt?.subarray(offset, offset + count),
        yt?.subarray(offset, offset + count),
        alpha,
        alpha2,
        next.subarray(4 * offset, 4 * (offset + count)),
      )) continue;
      for (let j = 0; j < count; j++) {
        const i = 2 * (offset + j);
        let v = xt ? fold(read(line, i), read(line, i + 1), alpha, xt[i / 2]!) : zero;
        if (circle)
          v = plus(
            times(v, alpha2),
            circle.length ? fold(read(circle, i), read(circle, i + 1), alpha, yt![i / 2]!) : zero,
          );
        next.set(v, 4 * (offset + j));
      }
    }
    line = next;
  }
  const last = finalPolynomial(
    Array.from({ length: line.length / 4 }, (_, i) => read(line, i)),
    domain(c.logBlowup + c.logLast + 1),
    c.logLast,
  );
  ch.mix_felts(last.map(box));
  return { trees, last, max };
}

export function proveFri(...args: Parameters<typeof proveFriPlan>) {
  return run(proveFriPlan(...args));
}
export function* proveFriPlan(
  ch: Transcript,
  c: Config,
  columns: ReadonlyMap<number, FriColumn>,
  domain: (l: number) => Pick<Domain, 'backward'>,
  store?: LayerStore,
) {
  const { trees, last, max } = yield* commitFriPlan(ch, c, columns, domain, store);
  const nonce = yield* grindPlan(ch, c.powBits);
  const qs = queries(ch, c, max, nonce);
  yield { kind: 'open' as const, qs, max };
  return { layers: openFri(trees, qs), last, nonce, qs };
}

export function openFri(trees: FullLayer[], qs: number[]) {
  let positions = qs;
  const layers = trees.map((t) => {
    const layer = open(t, positions);
    positions = foldPositions(positions);
    return layer;
  });
  return layers;
}

type Sparse = Map<number, Q>;
export function verifyFri(
  ch: Transcript,
  p: Proof,
  max: number,
  answers: (qs: number[]) => Map<number, Sparse>,
) {
  const alphas = p.layers.map((layer) => {
    mix(ch, layer.root);
    return draw(ch);
  });
  ch.mix_felts(p.last.map(box));
  let qs = queries(ch, p.config, max, p.nonce);
  verifyLayers(p, max, alphas, qs, answers(qs));
}

export function verifyLayers(
  p: Pick<Proof, 'config' | 'layers' | 'last'>,
  max: number,
  alphas: Q[],
  qs: number[],
  circles: Map<number, Sparse>,
) {
  let line: Sparse = new Map();
  for (let k = 0; k < p.layers.length; k++) {
    const layer = p.layers[k]!,
      l = max - k,
      alpha = alphas[k]!,
      alpha2 = times(alpha, alpha);
    const positions: Positions = new Map(),
      rows: Rows = new Map();
    let w = 0;
    for (const [size, values] of k === 0 ? circles : new Map([[l, line]])) {
      const indices = pairs([...values.keys()]);
      positions.set(size, indices);
      for (const i of indices)
        if (!values.has(i)) {
          check(w < layer.witness.length, 'missing FRI sibling');
          values.set(i, layer.witness[w++]!);
        }
      rows.set(size, (i) => values.get(i)!);
    }
    check(w === layer.witness.length, 'extra FRI sibling');
    verifyTree(layer.root, l, rows, positions, layer.hashes, p.config.hash);
    qs = foldPositions(qs);
    const next: Sparse = new Map(),
      circle = circles.get(l);
    for (const j of qs) {
      const i = j * 2;
      let v =
        k === 0 ? zero : fold(line.get(i)!, line.get(i + 1)!, alpha, inv(at(l + 1, 2 * i)[0]));
      if (circle)
        v = plus(
          times(v, alpha2),
          fold(circle.get(i)!, circle.get(i + 1)!, alpha, inv(at(l, i)[1])),
        );
      next.set(j, v);
    }
    line = next;
  }
  const log = p.config.logLast + p.config.logBlowup;
  for (const [i, v] of line)
    check(equal(v, evaluateLast(p.last, at(log + 1, 2 * i)[0])), 'incorrect final evaluation');
}
