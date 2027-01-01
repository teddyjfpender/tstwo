import { Blake2sChannel } from '../channel/blake2';
import { Poseidon252Channel } from '../channel/poseidon';
import { compile, type Air } from './air';
import type { Config } from './codec';
import { mix } from './transcript';
import { batches, interactionMasks, type PublicTerm } from './logup';
import { check, shiftedPoint, type Point } from './math';
import { emptyRoot, type Positions, type Rows } from './merkle';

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

export type Col = { log: number; mask: number[]; tree: number; idx: number };
export type Layout = ReturnType<typeof setup>;

// Derive the same ordered commitment trees, column groups and sampling
// masks on both sides of the generic STARK transcript.
export function setup(airs: readonly Air[], c: Options) {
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
  check(c.hash === undefined || c.hash === 'blake2s' || c.hash === 'poseidon252', 'unsupported channel');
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

export function select<T>(tree: T[][], col: Col) {
  return tree[col.tree]![col.idx]!;
}
export function positions(layout: Pick<Layout, 'sizes' | 'max'>, qs: number[]) {
  const pos: Positions = new Map();
  for (const l of layout.sizes) pos.set(l, [...new Set(qs.map((i) => i >>> (layout.max - l)))]);
  return pos;
}
export function points(cols: Col[], p: Point) {
  const map = new Map([[0, p]]);
  for (const col of cols) for (const m of col.mask) if (!map.has(m)) map.set(m, shiftedPoint(p, col.log, m));
  return map;
}

export const rowReader = (cols: Uint32Array[]) => {
  const row = new Uint32Array(cols.length);
  return (i: number) => {
    for (let j = 0; j < cols.length; j++) row[j] = cols[j]![i]!;
    return row;
  };
};

export function rowsBySize(cols: Col[], values: Uint32Array[], blowup: number) {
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
