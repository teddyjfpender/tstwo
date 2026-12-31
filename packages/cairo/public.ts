import { fillPedersen } from './pedersen';
import { Domain } from '../core/src/stark/math';
import { SIGMA } from '../core/src/vcs/blake2s_ref';
import { Tree, type Rows } from '../core/src/stark/merkle';
import keys from './protocol/keys.json';
export const ranges = [
  [6],
  [8],
  [11],
  [12],
  [18],
  [19],
  [4, 3],
  [4, 4],
  [5, 4],
  [9, 9],
  [7, 2, 5],
  [3, 6, 6, 3],
  [4, 4, 4, 4],
  [3, 3, 3, 3, 3],
];
export function publicColumns(pedersen = false, points?: Uint32Array[]) {
  const cols: { name: string; log: number; value: (i: number) => number }[] = [];
  for (let log = 4; log <= 24; log++) cols.push({ name: 'seq_' + log, log, value: (i) => i });
  for (const n of [4, 7, 8, 9, 10])
    for (let k = 0; k < 3; k++)
      cols.push({
        name: 'bitwise_xor_' + n + '_' + k,
        log: 2 * n,
        value: (i) => {
          const a = i >>> n,
            b = i & ((1 << n) - 1);
          return k === 0 ? a : k === 1 ? b : a ^ b;
        },
      });
  for (const r of ranges)
    if (r.length > 1)
      r.forEach((bits, k) => {
        const shift = r.slice(k + 1).reduce((a, b) => a + b, 0);
        cols.push({
          name: 'range_check_' + r.join('_') + '_column_' + k,
          log: r.reduce((a, b) => a + b),
          value: (i) => (i >>> shift) & ((1 << bits) - 1),
        });
      });
  for (let k = 0; k < 30; k++)
    cols.push({
      name: 'poseidon_round_keys_' + k,
      log: 6,
      value: (i) => keys[i < 35 ? i : 0]![k]!,
    });
  for (let k = 0; k < 16; k++)
    cols.push({ name: 'blake_sigma_' + k, log: 4, value: (i) => SIGMA[i < 10 ? i : 0]![k]! });
  if (pedersen)
    for (let k = 0; k < 56; k++)
      cols.push({ name: 'pedersen_points_' + k, log: 23, value: (i) => points![k]![i]! });
  return cols.sort((a, b) => b.log - a.log);
}
export function reader(cols: Uint32Array[]) {
  const r = new Uint32Array(cols.length);
  return (i: number) => {
    for (let j = 0; j < cols.length; j++) r[j] = cols[j]![i]!;
    return r;
  };
}
// Retain 64 MiB of digest levels instead of the full 2 GiB public tree.
export const keep = 20;
export function publicRows(ext: Uint32Array[], pedersen = false) {
  const info = publicColumns(pedersen, []), rows: Rows = new Map();
  for (const l of new Set(info.map(v => v.log)))
    rows.set(l + 1, reader(ext.filter((_, i) => info[i]!.log === l)));
  return rows;
}
export type PointColumns = { raw: Uint32Array[]; polys: Uint32Array[]; ext: Uint32Array[] };
// A level-17 digest covers 256, 128, 64 and 32 extended sequence
// values at heights 25 through 22 respectively.
export const frontierBytes = 32 << 17;
export const pageBytes = 4 * (256 + 128 + 64 + 32);
export type PublicReader = (offset: number, bytes: number) => Promise<Uint8Array>;
export interface Preparation {
  readPublic?: PublicReader;
  /** Optional level 17 of the public commitment. The prover checks the canonical root. */
  frontier?: Uint8Array;
  pointColumns?: PointColumns;
  pedersen?: boolean;
  store?: (name: string, data: Uint8Array) => Uint8Array;
}
export function preprocess({
  pedersen = false,
  readPublic,
  frontier,
  pointColumns,
  store = (_, v) => v,
}: Preparation = {}) {
  if (readPublic && frontier?.length !== frontierBytes) throw Error('invalid public index');
  const save = (name: string, v: Uint32Array) => {
    const b = store(name, new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    return new Uint32Array(b.buffer, b.byteOffset, v.length);
  };
  const points = pedersen
    ? (pointColumns?.raw ??
      Array.from({ length: 56 }, (_, i) => save('b' + i, new Uint32Array(2 ** 23))))
    : [];
  if (pedersen && !pointColumns) fillPedersen(points);
  const info = publicColumns(pedersen, points),
    polys: Uint32Array[] = [],
    ext: Uint32Array[] = [];
  let d: Domain | undefined, e: Domain | undefined;
  for (const [i, { name, log, value }] of info.entries()) {
    if (readPublic && log > 20) {
      polys.push(new Uint32Array());
      ext.push(new Uint32Array(2 ** (log + 1)));
      continue;
    }
    if (pointColumns && name.startsWith('pedersen_points_')) {
      const j = Number(name.slice(16));
      polys.push(pointColumns.polys[j]!);
      ext.push(pointColumns.ext[j]!);
      continue;
    }
    if (d?.log !== log) {
      e = d?.log === log + 1 ? d : new Domain(log + 1);
      d = new Domain(log);
    }
    const point = name.startsWith('pedersen_points_');
    const v = point ? points[Number(name.slice(16))]! : new Uint32Array(2 ** log);
    if (!point) for (let j = 0; j < v.length; j++) v[j] = value(j);
    const a = d.transform(v, true);
    polys.push(save('p' + i, a));
    ext.push(save('x' + i, e!.transform(a, false)));
  }
  const rows = publicRows(ext, pedersen);
  const depth = frontier ? 17 : keep;
  const roots = frontier ? Uint8Array.from(frontier) : new Uint8Array(32 * 2 ** depth);
  if (!frontier) Tree.fillFrontier(25, depth, rows, roots);
  const tree = Tree.fromFrontier(25, depth, rows, roots);
  return { tree, polys, ext, pedersen, points };
}

// Only the queried subtrees of unused large sequence columns are needed.
// Verify each subtree against the authenticated level before opening it.
export async function loadPages(p: Pick<Preprocessing, 'tree' | 'ext'>, read: PublicReader, qs: number[], max: number) {
  const pages = [...new Set(qs.map(q => q >>> (max - 17)))];
  const rows = publicRows(p.ext), roots = new Uint8Array(frontierBytes);
  // A default proof needs at most 18 pages. Bound larger query sets
  // and wait for all reads in a batch before mutating the shared columns.
  for (let i = 0; i < pages.length; i += 32) {
    const batch = pages.slice(i, i + 32);
    const data = await Promise.all(batch.map(index => read(frontierBytes + index * pageBytes, pageBytes)));
    for (const [j, index] of batch.entries()) {
      const bytes = data[j]!;
      if (bytes.byteLength !== pageBytes) throw Error('invalid public page length');
      const words = new Uint32Array(Uint8Array.from(bytes).buffer);
      let at = 0;
      for (const col of p.ext.slice(0, 4)) {
        const n = col.length >>> 17;
        col.set(words.subarray(at, at + n), index * n);
        at += n;
      }

      Tree.fillFrontier(25, 17, rows, roots, index, index + 1);
      if (!roots.subarray(index * 32, (index + 1) * 32).every((v, j) => v === p.tree.levels[17]![32 * index + j]))
        throw Error('incorrect public page');
    }
  }
}
export type Preprocessing = ReturnType<typeof preprocess>;
