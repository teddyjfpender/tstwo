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
  // Keep only one digest per 16 leaves on dense SIMD levels. A caller
  // requesting stored levels or constructing a Tree directly owns its policy.
  static commit(log: number, rows: Rows, kind?: HashKind, dense = log, store?: LayerStore) {
    if (dense >= 17 && rows.columns && !store && kind !== 'poseidon252' && usingKernels()) {
      const keep = dense - 4;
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
    const missing: number[] = [];
    walk(this.log, positions, (l, i) => {
      if (this.levels[l] || !usingKernels()) witness.push(this.digest(l, i));
      else missing.push(i);
    }, l => {
      if (!missing.length) return;
      this.rebuild(l + 1, missing, witness);
      missing.length = 0;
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
// Visit missing children in Rust's bottom-up, left-to-right order.
function walk(
  log: number,
  positions: Positions,
  missing: (l: number, i: number) => void,
  visit?: (l: number, indices: number[]) => void,
) {
  let prev = new Set<number>();
  for (let l = log; l >= 0; l--) {
    const indices = new Set([...prev].map((i) => i >>> 1));
    for (const i of positions.get(l) ?? []) indices.add(i);
    const ordered = [...indices].sort((a, b) => a - b);
    for (const i of ordered) {
      if (l < log) {
        if (!prev.has(2 * i)) missing(l + 1, 2 * i);
        if (!prev.has(2 * i + 1)) missing(l + 1, 2 * i + 1);
      }
    }
    visit?.(l, ordered);
    prev = indices;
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
  const levels = Array.from({ length: log + 1 }, () => new Map<number, Hash>());
  let k = 0;
  walk(
    log,
    positions,
    (l, i) => {
      check(k < witness.length, 'missing Merkle sibling');
      levels[l]!.set(i, witness[k++]!);
    },
    (l, indices) => {
      const children = levels[l + 1],
        read = rows.get(l),
        level = levels[l]!;
      if (kind !== 'poseidon252' && usingKernels() && indices.length >= 4) {
        // Pack sparse siblings into independent SIMD lanes. Ignore the
        // padded tail and retain the original tree indices for the next level.
        const count = Math.ceil(indices.length / 4) * 4;
        const packed = children ? new Uint8Array(count * 64) : undefined;
        if (children && packed)
          for (let j = 0; j < indices.length; j++) {
            const i = 2 * indices[j]!;
            packed.set(children.get(i)!, 64 * j);
            packed.set(children.get(i + 1)!, 64 * j + 32);
          }
        const digests = hashLevel(
          count,
          packed,
          read ? (j) => read(indices[j] ?? indices[0]!) : undefined,
        );
        indices.forEach((i, j) => level.set(i, digests.subarray(j * 32, j * 32 + 32)));
        return;
      }
      for (const i of indices)
        level.set(
          i,
          (kind === 'poseidon252' ? poseidonNode : node)(
            children?.get(2 * i),
            children?.get(2 * i + 1),
            read?.(i),
          ),
        );
    },
  );
  const hash = levels[0]!.get(0);
  check(
    k === witness.length && hash && hash.every((v, i) => v === root[i]),
    'invalid Merkle opening ' + log,
  );
}
