import { usingKernels } from './kernel-runtime';
import { columnFrontier, columnLeaves } from './packed-merkle';
import { poseidonLevel, poseidonNode } from './poseidon';
import { hashLevel } from './hash';
import { blake2s } from '../vcs/digests';
import { check } from './math';

// A callback retains each digest level. A bounded store retains a frontier
// and allocates the immutable packed columns used to reconstruct openings.
export type LayerStore = ((log: number, data: Uint8Array) => Uint8Array) |
  { keep: number; allocate: (words: number) => Uint32Array };

export type HashKind = 'blake2s' | 'poseidon252';
export type Hash = Uint8Array;
export const sameHash = (a: Hash, b: Hash) => a.length === b.length && a.every((v, i) => v === b[i]);
export type Positions = Map<number, number[]>;
export type Rows = Map<number, (i: number) => ArrayLike<number>> & {
  columns?: Map<number, Uint32Array[]>;
};
export const foldPositions = (qs: number[]) => [...new Set(qs.map((i) => i >>> 1))];
export const pairs = (qs: number[]) => foldPositions(qs).flatMap((i) => [2 * i, 2 * i + 1]);
export const emptyRoot = (kind?: HashKind) =>
  kind === 'poseidon252' ? poseidonNode() : blake2s(new Uint8Array());

function node(left: Hash | undefined, right: Hash | undefined, row?: ArrayLike<number>): Hash {
  const offset = left ? 64 : 0;
  const bytes = new Uint8Array(offset + 4 * (row?.length ?? 0));
  if (left && right) {
    bytes.set(left);
    bytes.set(right, 32);
  }
  if (row) {
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < row.length; i++) view.setUint32(offset + i * 4, row[i]!, true);
  }
  return blake2s(bytes);
}

export class Tree {
  readonly levels: Uint8Array[] = [];
  // During a proof, committed columns stay immutable until the opening.
  // Keep one digest per group of up to 16 dense SIMD leaves. A caller
  // requesting stored levels or constructing a Tree directly owns its policy.
  static commit(log: number, rows: Rows, kind?: HashKind, dense = log, store?: LayerStore) {
    if (dense >= 17 && rows.columns && !store && kind !== 'poseidon252' && usingKernels()) {
      // A callback-only row (e.g. an empty FRI column) cannot enter the
      // packed kernel. Retain the frontier immediately above the gap so
      // it still consumes the callback and discards earlier digest levels.
      let keep = dense;
      while (keep > dense - 4 && (!rows.has(keep - 1) || rows.columns.has(keep - 1))) keep--;
      const uniform = Tree.uniform(log, dense, rows);
      const roots = columnFrontier(dense, keep, rows, uniform[dense + 1]);
      if (roots) {
        const tree = Tree.fromFrontier(log, keep, rows, roots);
        for (let l = dense + 1; l <= log; l++) tree.levels[l] = uniform[l]!;
        return tree;
      }
    }
    return new Tree(log, rows, kind, dense, store);
  }
  static fromLevels(levels: Uint8Array[]): Tree {
    check(levels.length > 0 && levels.every((v, i) => v.length === 32 * 2 ** i), 'invalid tree levels');
    return Object.assign(Object.create(Tree.prototype) as Tree, {
      log: levels.length - 1,
      root: levels[0]!,
      levels,
    });
  }
  // Dense BLAKE2s trees can discard the lowest levels when their rows
  // are immutable and cheap to reread. Each worker fills disjoint roots.
  static fillFrontier(log: number, keep: number, rows: Rows, roots: Uint8Array,
    start = 0, end = 2 ** keep) {
    check(keep >= 0 && keep <= log && roots.length === 32 * 2 ** keep, 'bad frontier');
    if (start === 0 && end === 2 ** keep) {
      const packed = columnFrontier(log, keep, rows);
      if (packed) {
        roots.set(packed);
        return;
      }
    }
    const batch = 2 ** Math.max(0, 19 - (log - keep));
    for (let i = start; i < end; i += batch) {
      let children: Uint8Array | undefined;
      for (let l = log; l >= keep; l--) {
        const stride = 2 ** (l - keep), read = rows.get(l);
        children = hashLevel(Math.min(batch, end - i) * stride, children,
          read ? j => read(i * stride + j) : undefined);
      }
      roots.set(children!, i * 32);
    }
  }
  static fromFrontier(log: number, keep: number, rows: Rows, roots: Uint8Array): Tree {
    check(roots.length === 32 * 2 ** keep && keep <= log, 'bad frontier');
    const levels: Uint8Array[] = [];
    levels[keep] = roots;
    for (let l = keep - 1; l >= 0; l--) {
      const columns = rows.columns?.get(l);
      const packed = columns && columnLeaves(2 ** l, columns, levels[l + 1]);
      levels[l] = packed ?? hashLevel(2 ** l, levels[l + 1], rows.get(l));
    }
    return Object.assign(Tree.fromLevels(levels), { log, source: rows });
  }
  // An empty high FRI column has the same subtree under every position.
  static uniform(log: number, dense: number, rows: Rows) {
    const levels: Uint8Array[] = [];
    for (let l = log; l > dense; l--) {
      const child = levels[l + 1];
      levels[l] = node(child, child, rows.get(l)?.(0));
    }
    return levels;
  }
  private source?: Rows;
  private digest(l: number, i: number): Hash {
    const level = this.levels[l];
    if (level) return level.length === 32 ? level : level.slice(32 * i, 32 * i + 32);
    const left = l < this.log ? this.digest(l + 1, i * 2) : undefined;
    const right = l < this.log ? this.digest(l + 1, i * 2 + 1) : undefined;
    return node(left, right, this.source!.get(l)?.(i));
  }
  readonly root: Hash;
  constructor(
    readonly log: number,
    rows: Rows,
    kind?: HashKind,
    denseThrough = log,
    store?: LayerStore,
  ) {
    let top = log;
    if (typeof store === 'object' && kind !== 'poseidon252' && denseThrough === log && log > store.keep) {
      const keep = Math.max(store.keep, log - 10);
      check(Number.isInteger(keep) && keep >= 0, 'invalid retained height');
      const roots = new Uint8Array(32 * 2 ** keep);
      Tree.fillFrontier(log, keep, rows, roots);
      this.source = rows;
      this.levels[keep] = roots;
      top = keep - 1;
    }
    for (let l = top; l >= 0; l--) {
      const n = l > denseThrough ? 1 : 2 ** l;
      const row = rows.get(l);
      let children = this.levels[l + 1];
      if (kind !== 'poseidon252') {
        const columns = rows.columns?.get(l);
        const hashed = columns && columnLeaves(n, columns, children);
        if (hashed) {
          this.levels[l] = typeof store === 'function' ? store(l, hashed) : hashed;
          continue;
        }
      }
      // Above the first nonzero quotient all subtrees are identical.
      if (children?.length === 32) {
        const repeated = new Uint8Array(n * 64);
        repeated.set(children);
        for (let i = 32; i < repeated.length; i *= 2) repeated.copyWithin(i, 0, i);
        children = repeated;
      }
      const level = (kind === 'poseidon252' ? poseidonLevel : hashLevel)(n, children, row);
      this.levels[l] = typeof store === 'function' ? store(l, level) : level;
    }
    this.root = this.levels[0]!;
  }
  open(positions: Positions): Hash[] {
    const witness: Hash[] = [];
    walk(this.log, positions, (l, indices, children) => {
      if (!children) return;
      const missing: number[] = [];
      for (let i = 0; i < children.length; i++) {
        if (children[i] !== -1) continue;
        const sibling = 2 * indices[i >>> 1]! + (i & 1);
        if (this.levels[l + 1] || !usingKernels()) witness.push(this.digest(l + 1, sibling));
        else missing.push(sibling);
      }
      if (missing.length) this.rebuild(l + 1, missing, witness);
    });
    return witness;
  }

  // Discarded siblings at a given height are disjoint. Hash all their
  // descendants in parallel, without touching any unrequested subtree.
  // The input order is the bottom-up witness order produced by walk().
  private rebuild(level: number, missing: number[], witness: Hash[]) {
    let dense = this.log;
    while (this.levels[dense]?.length === 32) dense--;
    const leafCount = 2 ** (dense - level);
    const batch = Math.floor(65536 / leafCount);
    if (batch < 4 || missing.length < 2) {
      for (const i of missing) witness.push(this.digest(level, i));
      return;
    }
    for (let start = 0; start < missing.length; start += batch) {
      const count = Math.min(batch, missing.length - start);
      const size = Math.ceil(count / 4) * 4;
      // Duplicate an existing request for the SIMD tail. This also
      // works with paged public data and partially downloaded GPU rows.
      const roots = missing.slice(start, start + count);
      while (roots.length < size) roots.push(roots[0]!);
      let children: Uint8Array | undefined;
      if (dense < this.log) {
        children = new Uint8Array(64 * size * leafCount);
        children.set(this.levels[dense + 1]!);
        for (let j = 32; j < children.length; j *= 2) children.copyWithin(j, 0, j);
      }
      for (let l = dense; l >= level; l--) {
        const shift = l - level, stride = 2 ** shift, read = this.source!.get(l);
        children = hashLevel(size * stride, children, read
          ? j => read(roots[j >>> shift]! * stride + (j & (stride - 1)))
          : undefined);
      }
      for (let i = 0; i < count; i++) witness.push(children!.slice(32 * i, 32 * (i + 1)));
    }
  }
}

// A shorter column can introduce new openings at an internal layer.
// Each child slot refers to a digest at the level below, or -1 for a
// missing sibling. Both sides visit those siblings in the same order.
function walk(
  log: number,
  positions: Positions,
  visit: (level: number, indices: number[], children?: Int32Array) => void,
) {
  let previous: number[] = [];
  for (let l = log; l >= 0; l--) {
    // Halving sorted indices preserves order. Only newly introduced
    // positions can require another sort.
    let indices: number[] = [];
    for (const index of previous) {
      const parent = index >>> 1;
      if (indices[indices.length - 1] !== parent) indices.push(parent);
    }
    const extra = positions.get(l);
    if (extra?.length) {
      check(extra.every(Number.isSafeInteger), 'invalid Merkle position');
      indices = [...new Set(indices.concat(extra))].sort((a, b) => a - b);
    }
    if (indices.length) {
      check(indices[0]! >= 0 && indices[indices.length - 1]! < 2 ** l, 'invalid Merkle position');
      if (l === log) visit(l, indices);
      else {
        const children = new Int32Array(2 * indices.length);
        let cursor = 0;
        for (let j = 0; j < indices.length; j++) {
          const left = 2 * indices[j]!;
          children[2 * j] = previous[cursor] === left ? cursor++ : -1;
          children[2 * j + 1] = previous[cursor] === left + 1 ? cursor++ : -1;
        }
        visit(l, indices, children);
      }
    }
    previous = indices;
  }
}

export function verifyTree(
  root: Hash,
  log: number,
  rows: Rows,
  positions: Positions,
  witness: Hash[],
  kind?: HashKind,
) {
  // A level is consumed once by its parents. Keep the packed digest
  // bytes for that level only, including any tail padding used by SIMD.
  let prior: Uint8Array = new Uint8Array();
  let consumed = 0;
  walk(log, positions, (l, indices, children) => {
    const read = rows.get(l);
    const count = kind !== 'poseidon252' && usingKernels() && indices.length >= 4
      ? Math.ceil(indices.length / 4) * 4 : indices.length;
    let pairs: Uint8Array | undefined;
    if (children) {
      pairs = new Uint8Array(count * 64);
      for (let j = 0; j < children.length; j++) {
        const from = children[j]!;
        if (from < 0) {
          const hash = witness[consumed++];
          check(hash?.length === 32, 'missing Merkle sibling');
          pairs.set(hash, j * 32);
        } else pairs.set(prior.subarray(32 * from, 32 * from + 32), j * 32);
      }
    }
    const level = kind === 'poseidon252' ? poseidonLevel : hashLevel;
    prior = level(count, pairs, read ? j => read(indices[j] ?? indices[0]!) : undefined);
  });
  check(consumed === witness.length && prior.length === 32 && sameHash(prior, root),
    'invalid Merkle opening ' + log);
}
