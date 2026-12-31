import { tryArithmetic } from './plan';
import { commitTree, run, type Plan } from './plan';
import { fastGrind, fastFold } from './accelerator';
import { Poseidon252Channel } from '../channel/poseidon';
import { Poseidon252MerkleChannel } from '../vcs/poseidon252_merkle';
import { felt } from './poseidon';
import { Queries } from '../queries';
import { Block } from './hash';
import type { Blake2sChannel } from '../channel/blake2';
import { Blake2sHash, Blake2sHasher } from '../vcs/blake2_hash';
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
  unbox,
  zero,
} from './math';

import {
  Tree,
  type LayerStore,
  type Hash,
  type Positions,
  type Rows,
  foldPositions,
  pairs,
  verifyTree,
} from './merkle';

export type Transcript = Blake2sChannel | Poseidon252Channel;
export function mix(ch: Transcript, root: Hash) {
  if (ch instanceof Poseidon252Channel) return Poseidon252MerkleChannel.mixRoot(ch, felt(root));
  ch.updateDigest(Blake2sHasher.concatAndHash(ch.digest(), new Blake2sHash(root)));
}
export const draw = (ch: Transcript) => unbox(ch.draw_felt());

// A caller can bound a search by high nonce words. The default covers all u64 values.
export function grind(ch: Transcript, bits: number, highWords = 2 ** 32): bigint {
  check(Number.isSafeInteger(highWords) && highWords >= 0 && highWords <= 2 ** 32, 'invalid nonce range');
  if (ch instanceof Poseidon252Channel) {
    for (let i = 0n, end = BigInt(highWords) << 32n; i < end; i++) {
      const candidate = ch.clone();
      candidate.mix_u64(i);
      if (candidate.trailing_zeros() >= bits) return i;
    }
    throw new Error('nonce exhausted');
  }
  const block = new Block();
  const bytes = ch.digestBytes();
  const nonce = fastGrind(bytes, bits, highWords);
  if (nonce !== undefined) return nonce;
  const input = new DataView(bytes.buffer, bytes.byteOffset);
  for (let j = 0; j < 8; j++) block.words[j] = input.getUint32(4 * j, true);
  const digest = new Uint8Array(32),
    view = new DataView(digest.buffer);
  const mask = 2 ** bits - 1;
  for (let hi = 0; hi < highWords; hi++) {
    block.words[9] = hi;
    for (let lo = 0; lo < 2 ** 32; lo++) {
      block.words[8] = lo;
      block.write(40, view, 0);
      if ((view.getUint32(0, true) & mask) === 0) return (BigInt(hi) << 32n) + BigInt(lo);
    }
  }
  throw new Error('nonce exhausted');
}
function queries(ch: Transcript, c: Config, log: number, nonce: bigint) {
  ch.mix_u64(nonce);
  check(ch.trailing_zeros() >= c.powBits, 'invalid proof of work');
  return [...Queries.generate(ch, log, c.queries).positions];
}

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
export type FriColumn = Q[] | Uint32Array;
function read(v: FriColumn, i: number): Q {
  if (!v.length) return zero;
  if (!(v instanceof Uint32Array)) return v[i]!;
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
    if (v instanceof Uint32Array) {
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
  let line: FriColumn = [];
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
    const next: FriColumn = l >= 15 ? packedColumn(n, store) : new Array<Q>(n);
    if (
      !store &&
      !(ch instanceof Poseidon252Channel) &&
      l - 1 > c.logBlowup + c.logLast &&
      n >= 65536 &&
      next instanceof Uint32Array
    ) {
      const frontier = new Uint8Array(n / 2);
      const used = yield* tryArithmetic({
        kind: 'fold',
        n,
        alpha,
        alpha2,
        hasCircle: !!circle,
        line: line instanceof Uint32Array ? line : new Uint32Array(),
        circle: circle instanceof Uint32Array ? circle : new Uint32Array(),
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
    yield { kind: 'host' as const, cols: [line, circle].filter((v): v is Uint32Array => v instanceof Uint32Array) };
    for (let offset = 0; offset < n; offset += 65536) {
      const count = Math.min(n - offset, 65536);
      const part = (v: FriColumn) =>
        v instanceof Uint32Array
          ? v.subarray(8 * offset, 8 * (offset + count))
          : v.slice(2 * offset, 2 * (offset + count));
      const fast = fastFold(
        part(line),
        circle ? part(circle) : undefined,
        xt?.subarray(offset, offset + count),
        yt?.subarray(offset, offset + count),
        alpha,
        alpha2,
      );
      if (fast && next instanceof Uint32Array) {
        next.set(fast, 4 * offset);
        continue;
      }
      for (let j = 0; j < count; j++) {
        const i = 2 * (offset + j);
        let v: Q;
        if (fast) v = read(fast, j);
        else {
          v = xt ? fold(read(line, i), read(line, i + 1), alpha, xt[i / 2]!) : zero;
          if (circle)
            v = plus(
              times(v, alpha2),
              circle.length ? fold(read(circle, i), read(circle, i + 1), alpha, yt![i / 2]!) : zero,
            );
        }
        if (next instanceof Uint32Array) next.set(v, 4 * (offset + j));
        else next[offset + j] = v;
      }
    }
    line = next;
  }
  const last = finalPolynomial(
    line instanceof Uint32Array
      ? Array.from({ length: line.length / 4 }, (_, i) => read(line, i))
      : line,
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
  const nonce = grind(ch, c.powBits);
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
